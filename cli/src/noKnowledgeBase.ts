import type { RetrieveResult } from "@/lib/kb";

/**
 * Stands in for src/lib/kb.ts in the npm package (see cli/build.mjs), so that
 * the package has no database client. It answers as kb.ts does without a database.
 */
export async function retrieveContext(): Promise<RetrieveResult> {
  return { mode: "none", chunks: [] };
}
