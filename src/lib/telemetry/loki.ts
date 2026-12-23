import { createHash } from "node:crypto";
import { z } from "zod";
import { evidenceItem, formatEvidence, type EvidenceItem } from "../agent/evidence";
import { EVIDENCE_BUDGET_CHARS } from "../agent/tools";
import { forService, type TelemetryConfig, type TelemetrySource } from "./config";
import { getTelemetry, TelemetryReadError } from "./http";
import { redactTelemetry } from "./redact";

const FETCH_LINES = 500;
const MAX_LINE_CHARS = 300, MAX_BRIEF_CHARS = 110;

const RangeResponse = z.object({
  status: z.literal("success"),
  data: z.object({
    resultType: z.literal("streams"),
    // Newer Loki versions may append structured metadata after the line.
    result: z.array(z.object({ values: z.array(z.tuple([z.string().regex(/^\d+$/), z.string()]).rest(z.unknown())) })),
  }),
});

/** Loki timestamps are nanoseconds; keep the precision the evidence cutoff relies on. */
function isoNanos(ns: bigint): string {
  const second = BigInt(1_000_000_000);
  return `${new Date(Number(ns / second) * 1000).toISOString().slice(0, 19)}.${String(ns % second).padStart(9, "0")}Z`;
}

/** Lines differing only in IDs, numbers or timestamps share one pattern. */
function pattern(line: string): string {
  return line.toLowerCase().replace(/\b(?=[0-9a-f-]*\d)[0-9a-f-]{8,}\b/g, "#").replace(/\d+/g, "#");
}
const SEVERE_WORDS = "\\b(fatal|panic|critical|error|exception|oomkilled)\\b";
const SEVERE = new RegExp(SEVERE_WORDS, "i");

export async function readLokiLogs(config: TelemetryConfig & { loki: TelemetrySource }, opts: { service: string; query?: string; limit: number; at: string; signal?: AbortSignal }): Promise<EvidenceItem[]> {
  if (!config.logs) throw new TelemetryReadError("No Loki selector is configured");
  const end = BigInt(Date.parse(opts.at)) * BigInt(1_000_000);
  const start = end - BigInt(config.logs.lookback_minutes) * BigInt(60_000_000_000);
  const literal = opts.query?.trim().replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const matching = (regex: string) => ` |~ ${JSON.stringify(`(?i)${regex}`)}`;
  const selector = forService(config.logs.selector, opts.service) + (literal ? matching(literal) : "");
  const fetchLines = async (query: string) => {
    const parsed = RangeResponse.safeParse(await getTelemetry("Loki", config.loki, "/loki/api/v1/query_range",
      { query, start: String(start), end: String(end), limit: String(FETCH_LINES), direction: "backward" }, opts.signal));
    if (!parsed.success) throw new TelemetryReadError("Loki returned an unexpected response; the selector must produce log streams");
    return parsed.data.data.result.flatMap(s => s.values.map(([ts, text]) => ({ ts: BigInt(ts), text: text.trim() }))).filter(l => l.text && l.ts <= end);
  };
  const newest = await fetchLines(selector);
  const newestFull = newest.length >= FETCH_LINES;
  // On a busy service the newest lines can span seconds, so an earlier error
  // needs its own read. If that read fails, the newest lines are still useful.
  const severe = newestFull ? await fetchLines(selector + matching(SEVERE_WORDS)).catch(() => { opts.signal?.throwIfAborted(); return null; }) : null;
  const severeFull = severe ? severe.length >= FETCH_LINES : newestFull;
  const lines = (severe ? [...newest.filter(l => !SEVERE.test(l.text)), ...severe] : newest).sort((a, b) => (a.ts === b.ts ? 0 : a.ts > b.ts ? -1 : 1));
  const groups = new Map<string, { count: number; latest: bigint; earliest: bigint; text: string }>();
  for (const line of lines) {
    const key = pattern(line.text), group = groups.get(key);
    if (group) { group.count++; group.earliest = line.ts; }
    else groups.set(key, { count: 1, latest: line.ts, earliest: line.ts, text: line.text });
  }
  // Rare errors must not be buried under frequent routine lines.
  const ranked = [...groups.values()].sort((a, b) => Number(SEVERE.test(b.text)) - Number(SEVERE.test(a.text)) || b.count - a.count);
  const cover = (text: string) => SEVERE.test(text)
    ? severeFull ? `; counts cover only the newest ${FETCH_LINES} ${severe ? "error " : ""}lines` : ""
    : newestFull ? `; counts cover only the newest ${FETCH_LINES} lines` : "";
  const shown = ranked.slice(0, opts.limit);
  const items = shown.map(group => {
    // Redact before truncating so a cut-off credential still matches its pattern.
    const clean = redactTelemetry(group.text);
    const line = clean.length > MAX_LINE_CHARS ? `${clean.slice(0, MAX_LINE_CHARS)}… [truncated]` : clean;
    const text = group.count > 1 ? `${line} [${group.count} similar lines since ${isoNanos(group.earliest)}${cover(group.text)}]` : line;
    const observed = isoNanos(group.latest);
    const id = `loki-${createHash("sha256").update(JSON.stringify([opts.service, observed, text])).digest("hex").slice(0, 12)}`;
    return evidenceItem({ id, kind: "log", source: "loki", service: opts.service, observed_at: observed, available_at: observed, text });
  });
  // Shorten what does not fit instead of losing it, as for metrics.
  const withDetails = (count: number) => {
    if (count >= items.length) return items;
    const rest = shown.slice(count), observed = isoNanos(rest.reduce((max, g) => (g.latest > max ? g.latest : max), rest[0].latest));
    const text = `Other log patterns: ${rest.map(g => { const clean = redactTelemetry(g.text); return `${clean.length > MAX_BRIEF_CHARS ? `${clean.slice(0, MAX_BRIEF_CHARS)}…` : clean} [${g.count}x]`; }).join("; ")}. Search for a word to see one in full.`;
    const id = `loki-${createHash("sha256").update(JSON.stringify([opts.service, observed, text])).digest("hex").slice(0, 12)}`;
    return [...items.slice(0, count), evidenceItem({ id, kind: "log", source: "loki", service: opts.service, observed_at: observed, available_at: observed, text })];
  };
  let count = items.length;
  while (count > 0 && formatEvidence(withDetails(count)).length > EVIDENCE_BUDGET_CHARS) count--;
  return withDetails(count);
}
