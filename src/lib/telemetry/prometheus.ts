import { createHash } from "node:crypto";
import { z } from "zod";
import { evidenceItem, formatEvidence, type EvidenceItem } from "../agent/evidence";
import { EVIDENCE_BUDGET_CHARS } from "../agent/tools";
import { forService, type TelemetryConfig, type TelemetrySource } from "./config";
import { getTelemetry, TelemetryReadError, type ReadFailureListener } from "./http";
import { redactTelemetry } from "./redact";

const MAX_SERIES_PER_METRIC = 5;
// An unfiltered read above this size would exceed the investigator's observation
// budget, which silently hides whichever metrics happen to be listed last.
const MAX_DETAILED_ITEMS = 5;
const STEADY_CHANGE = 0.2;

const Sample = z.tuple([z.number(), z.string()]);
const InstantResponse = z.object({
  status: z.literal("success"),
  data: z.discriminatedUnion("resultType", [
    z.object({ resultType: z.literal("vector"), result: z.array(z.object({ metric: z.record(z.string(), z.string()), value: Sample })) }),
    z.object({ resultType: z.literal("scalar"), result: Sample }),
  ]),
});
type Series = { labels: string; value: number };

function parseValue(raw: string): number {
  if (raw === "+Inf") return Infinity;
  if (raw === "-Inf") return -Infinity;
  // Float noise such as 9.999999999999998 is hard for a model to cite exactly.
  return Number(Number(raw).toPrecision(6));
}

async function instant(source: TelemetrySource, query: string, atMs: number, scope: Set<string>, signal?: AbortSignal): Promise<Series[]> {
  const parsed = InstantResponse.safeParse(await getTelemetry("Prometheus", source, "/api/v1/query", { query, time: String(atMs / 1000) }, signal));
  if (!parsed.success) throw new TelemetryReadError("Prometheus returned an unexpected response; queries must produce an instant vector or scalar");
  const { data } = parsed.data;
  if (data.resultType === "scalar") return [{ labels: "", value: parseValue(data.result[1]) }];
  return data.result.map(({ metric, value }) => ({
    labels: Object.entries(metric).filter(([key]) => key !== "__name__" && !scope.has(key)).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => `${key}=${JSON.stringify(v)}`).join(","),
    value: parseValue(value[1]),
  }));
}

const show = (value: number) => Number.isFinite(value) ? String(value) : `${value} (not a usable number)`;

export async function readPrometheusMetrics(config: TelemetryConfig & { prometheus: TelemetrySource }, opts: { service: string; filter?: string; at: string; signal?: AbortSignal; onFailure?: ReadFailureListener }): Promise<EvidenceItem[]> {
  const atMs = Date.parse(opts.at), baselineMs = atMs - config.baseline_minutes * 60_000;
  const observed = new Date(atMs).toISOString(), filter = opts.filter?.trim().toLowerCase();
  const metrics = config.metrics.filter(m => !filter || `${m.name} ${m.description ?? ""}`.toLowerCase().includes(filter));

  const item = (text: string, measurement?: EvidenceItem["measurement"]) => {
    const id = `prom-${createHash("sha256").update(JSON.stringify([opts.service, observed, text])).digest("hex").slice(0, 12)}`;
    return evidenceItem({ id, kind: "metric", source: "prometheus", service: opts.service, observed_at: observed, available_at: observed, text, measurement });
  };

  const results = await Promise.all(metrics.map(async metric => {
    const query = forService(metric.query, opts.service);
    // The evidence already names its service. Repeating the scoping label in the
    // metric name made correct claims fail the exact measurement check.
    const scope = new Set([...metric.query.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"\$service"/g)].map(m => m[1]));
    const [current, baseline] = await Promise.allSettled([
      instant(config.prometheus, query, atMs, scope, opts.signal),
      instant(config.prometheus, query, baselineMs, scope, opts.signal),
    ]);
    opts.signal?.throwIfAborted();
    if (current.status === "rejected") opts.onFailure?.(metric.name, current.reason);
    else if (baseline.status === "rejected") opts.onFailure?.(`${metric.name} (${config.baseline_minutes}m earlier)`, baseline.reason);
    // One broken query must be visible instead of looking like a healthy metric.
    if (current.status === "rejected") return { error: current.reason as unknown, readings: [], gap: `${metric.name}: query failed, so its value is unknown.` };
    if (!current.value.length) return { readings: [], gap: `${metric.name}: no samples at this time. Absence is not evidence of health.` };
    const readings = current.value.slice(0, MAX_SERIES_PER_METRIC).map((series, index) => {
      const name = redactTelemetry(series.labels ? `${metric.name}{${series.labels}}` : metric.name);
      const before = baseline.status === "fulfilled" ? baseline.value.find(b => b.labels === series.labels) : undefined;
      const previous = baseline.status === "rejected" ? "baseline query failed" : before ? `${config.baseline_minutes}m earlier: ${show(before.value)}` : "no baseline sample";
      const omitted = index === 0 && current.value.length > MAX_SERIES_PER_METRIC ? ` Showing ${MAX_SERIES_PER_METRIC} of ${current.value.length} series.` : "";
      const scale = before ? Math.max(Math.abs(series.value), Math.abs(before.value)) : NaN;
      // Unknown or non-finite comparisons count as changed, so they are never summarized away.
      const change = !before ? Number.MAX_VALUE : scale === 0 ? 0 : Math.abs(series.value - before.value) / scale;
      return { change: Number.isNaN(change) ? Number.MAX_VALUE : change, brief: `${name} ${show(series.value)} ${metric.unit} (was ${before ? show(before.value) : "unknown"})`, evidence: item(`${name} = ${show(series.value)} ${metric.unit} (window ${metric.window}); ${previous}.${omitted}`,
        Number.isFinite(series.value) ? { metric: name, value: series.value, unit: metric.unit, window: metric.window } : undefined) };
    });
    return { readings };
  }));

  if (results.length && results.every(r => "error" in r)) throw results[0].error;
  const readings = results.flatMap(r => r.readings), gaps = results.flatMap(r => r.gap ?? []);
  // With nothing observed at all, report an empty read rather than a list of gaps.
  if (!readings.length && !results.some(r => "error" in r)) return [];
  const detailAll = Boolean(filter) || readings.length + gaps.length <= MAX_DETAILED_ITEMS;
  const steady = detailAll ? [] : readings.filter(r => r.change < STEADY_CHANGE);
  const changed = detailAll ? readings : readings.filter(r => r.change >= STEADY_CHANGE).sort((a, b) => b.change - a.change);
  const head = [
    ...(detailAll ? gaps.map(text => item(text)) : gaps.length ? [item(gaps.join(" "))] : []),
    ...(steady.length ? [item(`Changed less than ${STEADY_CHANGE * 100}% from ${config.baseline_minutes}m earlier: ${steady.map(r => r.brief).join("; ")}. Filter by name for details.`)] : []),
  ];
  const withDetails = (count: number) => [
    ...head,
    ...(count < changed.length ? [item(`Also changed, or without a baseline: ${changed.slice(count).map(r => r.brief).join("; ")}. Filter by name for details.`)] : []),
    ...changed.slice(0, count).map(r => r.evidence),
  ];
  // Records over the budget are dropped from the end. Shorten them instead: a
  // service with no history has no steady metrics, and a failing check was lost.
  let count = changed.length;
  while (count > 0 && formatEvidence(withDetails(count)).length > EVIDENCE_BUDGET_CHARS) count--;
  return withDetails(count);
}
