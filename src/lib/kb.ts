import { createHash } from "node:crypto";
import { supabaseAdmin } from "./supabase";
import { hasSupabase } from "./db";
import { embed, embedMany, embeddingForDatabase, hasEmbeddingProvider } from "./embeddings";
import { databaseText } from "./incidentRecord";
import { scanForSecrets } from "./secretScan";

export type KbKind = "runbook" | "postmortem" | "service" | "architecture" | "other";

export type RetrievedChunk = {
  chunk_id: string;
  document_id: string;
  text: string;
  similarity: number;
  document_title: string | null;
  document_kind: KbKind | string;
  source_path: string;
};

export type RetrieveResult = {
  mode: "vector" | "trigram" | "none";
  chunks: RetrievedChunk[];
};

/**
 * Chunk markdown by paragraphs while staying under ~`maxChars`.
 * Splits on blank lines (preserving structure) and greedily packs into
 * chunks, with a small overlap (last N chars of previous chunk).
 *
 * Why not split on tokens? Char-based is simpler, deterministic across
 * runs, and we use a generous safety margin under the 8191-token limit.
 */
export function chunkMarkdown(text: string, opts: { maxChars?: number; overlapChars?: number } = {}): string[] {
  const maxChars = opts.maxChars ?? 1500;
  const overlapChars = opts.overlapChars ?? 150;
  const paragraphs = text.split(/\n\n+/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buf = "";
  for (const p of paragraphs) {
    if (buf.length + p.length + 2 <= maxChars) {
      buf = buf ? buf + "\n\n" + p : p;
      continue;
    }
    if (buf) chunks.push(buf);
    if (p.length > maxChars) {
      // Single paragraph too big — hard split
      for (let i = 0; i < p.length; i += maxChars - overlapChars) {
        chunks.push(p.slice(i, i + maxChars));
        // The next slice would only repeat the overlap at the end of this one.
        if (i + maxChars >= p.length) break;
      }
      buf = "";
    } else {
      // Start next buf with overlap tail from previous chunk
      const tail = buf.slice(-overlapChars);
      buf = (tail ? tail + "\n\n" : "") + p;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Idempotent upsert of a document + its chunks.
 * - If content_hash matches, no-op (skip re-embedding to save tokens), unless a
 *   provider is available and some chunks still have no embedding
 * - Otherwise delete old chunks, insert new ones with embeddings (when provider available)
 * - content_hash is written last, so an ingest that fails halfway is repeated next time
 */
export async function ingestDocument(input: {
  source_path: string;
  kind: KbKind;
  title?: string;
  raw_text: string;
  allowSecrets?: boolean;  // override the guard (use only if you know what you're doing)
}): Promise<{ document_id: string; chunks_written: number; chunks_without_embedding: number; skipped: boolean; secret_findings?: ReturnType<typeof scanForSecrets> }> {
  if (!hasSupabase()) throw new Error("Supabase not configured");

  // Refuse to ingest content that looks like it has secrets. Stops the most
  // common "engineer pasted a runbook with the prod DB password in it" failure mode.
  if (!input.allowSecrets) {
    const findings = scanForSecrets(input.raw_text);
    if (findings.length > 0) {
      const summary = findings.slice(0, 5).map((f) => `  - ${f.pattern} at line ${f.line ?? "?"} (${f.match})`).join("\n");
      throw new Error(`Refusing to ingest "${input.source_path}" — secret-like patterns found:\n${summary}\n\nRedact the file or pass allowSecrets=true if you're certain these are example tokens.`);
    }
  }

  const sb = supabaseAdmin();
  const hash = hashContent(input.raw_text);

  const { data: existing, error: lookupError } = await sb
    .from("kb_documents")
    .select("id, content_hash")
    .eq("source_path", input.source_path)
    .maybeSingle();
  if (lookupError) throw lookupError;

  if (existing && existing.content_hash === hash) {
    // Vector search cannot see chunks stored without an embedding, for example
    // when the document was ingested before OPENAI_API_KEY was set.
    let missingEmbedding = false;
    if (hasEmbeddingProvider()) {
      const { data: missing, error: missingError } = await sb
        .from("kb_chunks")
        .select("id")
        .eq("document_id", existing.id)
        .is("embedding", null)
        .limit(1);
      if (missingError) throw missingError;
      missingEmbedding = Boolean(missing?.length);
    }
    if (!missingEmbedding) return { document_id: existing.id, chunks_written: 0, chunks_without_embedding: 0, skipped: true };
  }

  // Embed before touching the stored document, so it stays searchable meanwhile.
  const chunks = chunkMarkdown(input.raw_text).map(databaseText);
  const embeddings = await embedMany(chunks);

  // Upsert document. The real hash follows once the chunks are stored.
  const { data: doc, error: e1 } = await sb
    .from("kb_documents")
    .upsert(
      {
        id: existing?.id,
        source_path: input.source_path,
        kind: input.kind,
        title: input.title ?? null,
        content_hash: `pending:${hash}`,
        raw_text: databaseText(input.raw_text),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "source_path" }
    )
    .select("id")
    .single();
  if (e1 || !doc) throw e1 ?? new Error("Knowledge document upsert returned no row.");

  // Delete old chunks (cascade off — explicit)
  const { error: deleteError } = await sb.from("kb_chunks").delete().eq("document_id", doc.id);
  if (deleteError) throw deleteError;

  if (chunks.length > 0) {
    const { error: e2 } = await sb.from("kb_chunks").insert(chunks.map((text, i) => ({
      document_id: doc.id,
      chunk_index: i,
      text,
      embedding: embeddingForDatabase(embeddings[i]),
      signature: text,
      token_count: Math.ceil(text.length / 4), // rough heuristic
    })));
    if (e2) throw e2;
  }
  const { error: hashError } = await sb.from("kb_documents").update({ content_hash: hash }).eq("id", doc.id);
  if (hashError) throw hashError;
  return {
    document_id: doc.id,
    chunks_written: chunks.length,
    chunks_without_embedding: embeddings.filter((embedding) => !embedding).length,
    skipped: false,
  };
}

/**
 * Retrieve top-k KB chunks similar to the query.
 * Same fallback chain as similar.ts: pgvector if embedding provider available,
 * pg_trgm otherwise.
 */
export async function retrieveContext(
  queryText: string,
  opts: { limit?: number; vectorThreshold?: number; trigramThreshold?: number; abortSignal?: AbortSignal } = {},
): Promise<RetrieveResult> {
  opts.abortSignal?.throwIfAborted();
  if (!hasSupabase()) return { mode: "none", chunks: [] };
  const sb = supabaseAdmin();
  const limit = opts.limit ?? 5;
  const vt = opts.vectorThreshold ?? 0.35;
  const tt = opts.trigramThreshold ?? 0.05; // chunks are longer than incident signatures → looser

  if (hasEmbeddingProvider()) {
    const vec = await embed(queryText, opts.abortSignal);
    opts.abortSignal?.throwIfAborted();
    if (vec) {
      const query = sb.rpc("match_kb_chunks_by_embedding", {
        query_embedding: vec,
        match_threshold: vt,
        match_count: limit,
      });
      if (opts.abortSignal) query.abortSignal(opts.abortSignal);
      const { data, error } = await query;
      opts.abortSignal?.throwIfAborted();
      if (!error && data) return { mode: "vector", chunks: data as RetrievedChunk[] };
    }
  }

  const query = sb.rpc("match_kb_chunks_by_signature", {
    query_text: queryText,
    match_threshold: tt,
    match_count: limit,
  });
  if (opts.abortSignal) query.abortSignal(opts.abortSignal);
  const { data, error } = await query;
  opts.abortSignal?.throwIfAborted();
  if (error || !data) return { mode: "trigram", chunks: [] };
  return { mode: "trigram", chunks: data as RetrievedChunk[] };
}

/**
 * Persist which chunks were used for an analysis (audit trail).
 */
export async function recordRetrievedChunks(
  analysisId: string,
  chunks: RetrievedChunk[],
  options: { abortSignal?: AbortSignal } = {},
) {
  if (!hasSupabase() || chunks.length === 0) return;
  options.abortSignal?.throwIfAborted();
  const sb = supabaseAdmin();
  const query = sb.from("analysis_kb_chunks").insert(
    chunks.map((c, i) => ({
      analysis_id: analysisId,
      chunk_id: c.chunk_id,
      similarity: c.similarity,
      rank: i,
    })),
  );
  if (options.abortSignal) query.abortSignal(options.abortSignal);
  const { error } = await query;
  options.abortSignal?.throwIfAborted();
  if (error) throw error;
}

/**
 * Format retrieved chunks as a markdown block to inject into the LLM prompt.
 */
export function formatChunksForPrompt(chunks: RetrievedChunk[]): string {
  if (chunks.length === 0) return "";
  const blocks = chunks.map((c, i) => {
    const header = c.document_title || c.source_path;
    return `[${i + 1}] ${header} (${c.document_kind})\n${c.text}`;
  });
  return `

# Internal context (retrieved from knowledge base)

Use these excerpts from internal runbooks / postmortems / service docs to ground your response in this organization's actual systems. Reference specific sources by their bracket number, e.g. "as documented in [2]". If the excerpts contradict generic advice, prefer them — they reflect company practice.

${blocks.join("\n\n---\n\n")}`;
}
