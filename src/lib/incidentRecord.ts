import { embeddingForDatabase } from "./embeddings";

export type IncidentRecordInput = {
  title?: string | null;
  service?: string | null;
  symptoms?: string | null;
  rawContext: string;
  signature?: string | null;
  embedding?: number[] | null;
};

/**
 * Postgres text cannot hold NUL, and half of a surrogate pair is not valid JSON
 * there. Both occur in pasted logs and cut-off text, and one would reject the whole row.
 */
export function databaseText(value: string): string {
  return value.replaceAll("\0", "").toWellFormed();
}

/** Normalize incident writes and contain the pgvector client type boundary. */
export function buildIncidentRecord(input: IncidentRecordInput) {
  return {
    title: input.title != null ? databaseText(input.title) : null,
    service: input.service != null ? databaseText(input.service) : null,
    symptoms: input.symptoms != null ? databaseText(input.symptoms) : null,
    raw_context: databaseText(input.rawContext),
    signature: input.signature != null ? databaseText(input.signature) : null,
    embedding: embeddingForDatabase(input.embedding),
  };
}
