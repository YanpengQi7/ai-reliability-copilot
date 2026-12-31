import type { EvidenceItem } from "@/lib/agent/evidence";
import type { InvestigationResult, TraceStep } from "@/lib/agent/types";
import { formatCost } from "@/lib/cost";
import { safeErrorDetail } from "@/lib/observability";
import { TelemetryReadError } from "@/lib/telemetry/http";

/** Log lines and model text must not be able to send control sequences to the terminal. */
export function printable(text: string): string {
  return text.replace(/\t/g, " ").replace(/[^\P{Cc}\n]/gu, "");
}

export function describeRead(step: TraceStep): string {
  const asked = Object.entries(step.input).filter(([key, value]) => (key === "query" || key === "filter") && value).map(([key, value]) => `${key} ${JSON.stringify(value)}`).join(", ");
  const count = step.evidence?.length ?? 0;
  const outcome = step.status === "ok" ? `${count} record${count === 1 ? "" : "s"}` : `${step.status}. ${step.observation.split("\n")[0]}`;
  return printable(`${step.tool}${asked ? ` (${asked})` : ""}: ${outcome}`);
}

const MAX_WARNINGS = 5;

/** Collects what the backends said about the reads, for the operator. */
export function readNotes() {
  const failures: [reason: string, query: string][] = [], warnings: typeof failures = [];
  return {
    listeners: {
      onFailure: (query: string, error: unknown) => {
        const detail = error instanceof TelemetryReadError ? error.detail : undefined;
        failures.push([`${safeErrorDetail(error)}${detail ? `: ${detail}` : ""}`, query]);
      },
      onWarning: (query: string, texts: string[]) => { for (const text of texts) warnings.push([text, query]); },
    },
    /** Returns and forgets what was collected so far. */
    take() {
      const seen = byReason(warnings.splice(0)), more = seen.length - MAX_WARNINGS;
      return { failures: byReason(failures.splice(0)), warnings: more > 0 ? [...seen.slice(0, MAX_WARNINGS), `${more} more`] : seen };
    },
  };
}

/** One line for each reason, with the queries it is about. */
function byReason(notes: [reason: string, query: string][]): string[] {
  const queries = new Map<string, string[]>();
  for (const [reason, query] of notes) queries.set(reason, [...queries.get(reason) ?? [], query]);
  return [...queries].map(([reason, names]) => printable(`${names.join(", ")}: ${reason}`));
}

function evidenceLine(item: EvidenceItem): string {
  return `  [${item.id}] ${item.observed_at.replace(/\.\d+Z$/, "Z")} ${item.text.replace(/\s*\n\s*/g, " ")}`;
}

/** Every reference in the text appears in the evidence list below it. */
export function formatReport(result: InvestigationResult, at: string): string {
  const { diagnosis, usage } = result;
  const lines: string[] = [];
  const section = (title: string, body: string[]) => { if (body.length) lines.push("", title, ...body); };
  const cite = (ids: string[]) => ids.join(", ") || "none";

  lines.push(`[${diagnosis.severity ?? "severity unknown"}] ${diagnosis.conclusion_status.replace("_", " ")}`, result.analysis.summary, "", diagnosis.severity_reasoning);
  section("Possible causes", diagnosis.root_causes.flatMap((cause, i) => [
    `  ${i + 1}. ${cause.hypothesis}`,
    `     supported by: ${cite(cause.supporting_ids)}`,
    ...(cause.refuting_ids.length ? [`     contradicted by: ${cite(cause.refuting_ids)}`] : []),
    ...(cause.missing_evidence.length ? [`     not known: ${cause.missing_evidence.join("; ")}`] : []),
    ...(cause.next_check.trim() ? [`     next check: ${cause.next_check}`] : []),
  ]));
  section("Findings", diagnosis.claims.map(claim => `  - ${claim.text} (${claim.kind}) [${cite(claim.evidence_ids)}]`));
  section("Mitigation (not carried out)", diagnosis.mitigation_plan.flatMap((step, i) => [`  ${i + 1}. ${step.action}`, `     risk: ${step.risk}`, `     rollback: ${step.rollback}`]));
  section("Still unknown", diagnosis.missing_information.map(item => `  - ${item}`));
  section("Evidence", (result.evidence ?? []).map(evidenceLine));
  section("Reads", result.trace.map(step => `  ${describeRead(step)}`));
  lines.push("", `Evidence up to ${at}. ${usage.model_calls} model calls, ${usage.tokens_in} tokens in, ${usage.tokens_out} out, estimated cost ${formatCost(usage.cost_usd, "unknown")}.`);
  return `${printable(lines.join("\n"))}\n`;
}
