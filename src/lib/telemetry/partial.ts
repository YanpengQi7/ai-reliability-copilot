import { createHash } from "node:crypto";
import { evidenceItem, type EvidenceItem } from "../agent/evidence";

const PARTIAL_ID = "partial-";

/** Says that a read can be incomplete, in our words. It never repeats the backend, whose text is untrusted. */
export function partialNotice(kind: "metric" | "log" | "deploy", source: string, service: string, at: string, text: string): EvidenceItem {
  const id = `${PARTIAL_ID}${createHash("sha256").update(JSON.stringify([source, service, at, text])).digest("hex").slice(0, 12)}`;
  return evidenceItem({ id, kind, source, service, observed_at: at, available_at: at, text });
}

/** False for a read that found nothing, also when the only record is the notice that data can be missing. */
export function foundData(evidence: EvidenceItem[] | undefined): boolean {
  return Boolean(evidence?.some(item => !item.id.startsWith(PARTIAL_ID)));
}
