import OpenAI from "openai";
import { safeErrorDetail } from "./observability";
import { createProviderDeadline } from "./providerDeadline";

const EMBEDDING_MODEL = "text-embedding-3-small"; // 1536 dims, $0.02 / 1M tokens
export const EMBEDDING_TIMEOUT_MS = 10_000;

let _openai: OpenAI | null = null;
function getOpenAI(): OpenAI | null {
  if (!process.env.OPENAI_API_KEY) return null;
  if (!_openai) _openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return _openai;
}

export function hasEmbeddingProvider(): boolean {
  return Boolean(process.env.OPENAI_API_KEY);
}

/** Keep the Supabase pgvector type workaround at one persistence boundary. */
export function embeddingForDatabase(embedding?: number[] | null): string | null {
  return embedding ? (embedding as unknown as string) : null;
}

const MAX_INPUT_CHARS = 8000; // 8000-char safety margin under 8191 token limit
// Well under the API's limits of 2048 inputs and 300K tokens per request.
export const EMBEDDING_BATCH_SIZE = 64;

async function requestEmbeddings(input: string | string[], requestSignal?: AbortSignal) {
  const client = getOpenAI();
  if (!client) return null;
  const deadline = createProviderDeadline(requestSignal, EMBEDDING_TIMEOUT_MS);
  try {
    const res = await client.embeddings.create(
      { model: EMBEDDING_MODEL, input },
      {
        signal: deadline.signal,
        timeout: EMBEDDING_TIMEOUT_MS,
        maxRetries: 1,
      },
    );
    return res.data;
  } catch (err) {
    if (!requestSignal?.aborted) {
      console.error("[embed] failed:", safeErrorDetail(err), {
        timed_out: deadline.timeoutSignal.aborted,
      });
    }
    return null;
  }
}

/**
 * Compute a 1536-dim embedding for the given text.
 * Returns null if no embedding provider is configured (caller should fall back
 * to trigram search). Returns null on transient error too — caller should
 * never crash on embedding failures, similar-incident search is best-effort.
 */
export async function embed(text: string, requestSignal?: AbortSignal): Promise<number[] | null> {
  const data = await requestEmbeddings(text.slice(0, MAX_INPUT_CHARS), requestSignal);
  return data?.[0]?.embedding ?? null;
}

/** Like embed(), for many texts in few requests. A failed batch leaves null at its positions. */
export async function embedMany(texts: string[], requestSignal?: AbortSignal): Promise<Array<number[] | null>> {
  const embeddings: Array<number[] | null> = texts.map(() => null);
  if (!hasEmbeddingProvider()) return embeddings;
  for (let start = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBEDDING_BATCH_SIZE).map((text) => text.slice(0, MAX_INPUT_CHARS));
    const data = await requestEmbeddings(batch, requestSignal);
    for (const item of data ?? []) embeddings[start + item.index] = item.embedding;
  }
  return embeddings;
}

/**
 * Build the text we embed + index for trigram search.
 * Includes service, symptoms, summary, severity — the high-signal fields.
 * Deliberately excludes raw_context (too noisy; logs/timestamps would dominate).
 */
export function buildSignature(input: {
  title?: string | null;
  service?: string | null;
  symptoms?: string | null;
  summary?: string | null;
  severity?: string | null;
}): string {
  return [input.title, input.service, input.symptoms, input.severity, input.summary]
    .filter(Boolean)
    .join(" · ");
}
