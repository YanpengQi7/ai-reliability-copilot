import { createHash } from "node:crypto";
import { z } from "zod";
import { evidenceItem, formatEvidence, type EvidenceItem } from "../agent/evidence";
import { EVIDENCE_BUDGET_CHARS } from "../agent/tools";
import { forService, type TelemetryConfig, type TelemetrySource } from "./config";
import { backendWarnings, getTelemetry, TelemetryReadError, type ReadFailureListener, type ReadWarningListener } from "./http";
import { partialNotice } from "./partial";
import { redactTelemetry } from "./redact";

const MAX_SERIES_PER_METRIC = 5;
// An unfiltered read above this size would exceed the investigator's observation
// budget, which silently hides whichever metrics happen to be listed last.
const MAX_DETAILED_ITEMS = 5;
const STEADY_CHANGE = 0.2;
const MIN_FALL_POINTS = 5;
const MAX_WARNED_NAMES_CHARS = 300;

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

async function instant(source: TelemetrySource, query: string, atMs: number, scope: Set<string>, signal?: AbortSignal): Promise<{ series: Series[]; warnings: string[] }> {
  const body = await getTelemetry("Prometheus", source, "/api/v1/query", { query, time: String(atMs / 1000) }, signal);
  const parsed = InstantResponse.safeParse(body), warnings = backendWarnings(body, source);
  if (!parsed.success) throw new TelemetryReadError("Prometheus returned an unexpected response; queries must produce an instant vector or scalar");
  const { data } = parsed.data;
  if (data.resultType === "scalar") return { series: [{ labels: "", value: parseValue(data.result[1]) }], warnings };
  const series = data.result.map(({ metric, value }) => ({
    labels: Object.entries(metric).filter(([key]) => key !== "__name__" && !scope.has(key)).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => `${key}=${JSON.stringify(v)}`).join(","),
    value: parseValue(value[1]),
  }));
  return { series, warnings };
}

/**
 * How much a value moved, from 0 to 1. A hit ratio or success rate that falls from
 * near 100% looks small next to its own size, although misses or failures grew many
 * times, so a clear fall of a percentage also counts by what is missing to 100.
 */
function relativeChange(value: number, before: number, unit: string): number {
  const scale = Math.max(Math.abs(value), Math.abs(before));
  const change = scale === 0 ? 0 : Math.abs(value - before) / scale;
  const fell = unit === "%" && value >= 0 && before <= 100 && before - value >= MIN_FALL_POINTS;
  return fell ? Math.max(change, (before - value) / (100 - value)) : change;
}

const show = (value: number) => Number.isFinite(value) ? String(value) : `${value} (not a usable number)`;

export async function readPrometheusMetrics(config: TelemetryConfig & { prometheus: TelemetrySource }, opts: { service: string; filter?: string; at: string; signal?: AbortSignal; onFailure?: ReadFailureListener; onWarning?: ReadWarningListener }): Promise<EvidenceItem[]> {
  const atMs = Date.parse(opts.at), baselineMs = atMs - config.baseline_minutes * 60_000;
  const observed = new Date(atMs).toISOString(), filter = opts.filter?.trim().toLowerCase();
  const metrics = config.metrics.filter(m => !filter || `${m.name} ${m.description ?? ""}`.toLowerCase().includes(filter));

  const item = (text: string, measurement?: EvidenceItem["measurement"]) => {
    const id = `prom-${createHash("sha256").update(JSON.stringify([opts.service, observed, text])).digest("hex").slice(0, 12)}`;
    return evidenceItem({ id, kind: "metric", source: "prometheus", service: opts.service, observed_at: observed, available_at: observed, text, measurement });
  };

  const warned = new Set<string>();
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
    const warnings = [...new Set([current, baseline].flatMap(read => read.status === "fulfilled" ? read.value.warnings : []))];
    if (warnings.length) { warned.add(metric.name); opts.onWarning?.(metric.name, warnings); }
    // One broken query must be visible instead of looking like a healthy metric.
    if (current.status === "rejected") return { error: current.reason as unknown, readings: [], gap: `${metric.name}: query failed, so its value is unknown.` };
    if (!current.value.series.length) return { readings: [], gap: `${metric.name}: no samples at this time. Absence is not evidence of health.` };
    const readings = current.value.series.slice(0, MAX_SERIES_PER_METRIC).map((series, index) => {
      const name = redactTelemetry(series.labels ? `${metric.name}{${series.labels}}` : metric.name);
      const before = baseline.status === "fulfilled" ? baseline.value.series.find(b => b.labels === series.labels) : undefined;
      const previous = baseline.status === "rejected" ? "baseline query failed" : before ? `${config.baseline_minutes}m earlier: ${show(before.value)}` : "no baseline sample";
      const omitted = index === 0 && current.value.series.length > MAX_SERIES_PER_METRIC ? ` Showing ${MAX_SERIES_PER_METRIC} of ${current.value.series.length} series.` : "";
      // Unknown or non-finite comparisons count as changed, so they are never summarized away.
      const change = before ? relativeChange(series.value, before.value, metric.unit) : Number.MAX_VALUE;
      return { change: Number.isNaN(change) ? Number.MAX_VALUE : change, brief: `${name} ${show(series.value)} ${metric.unit} (was ${before ? show(before.value) : "unknown"})${omitted.replace(/^ (.*)\.$/, " [$1]")}`, evidence: item(`${name} = ${show(series.value)} ${metric.unit} (window ${metric.window}); ${previous}.${omitted}`,
        Number.isFinite(series.value) ? { metric: name, value: series.value, unit: metric.unit, window: metric.window } : undefined) };
    });
    return { readings };
  }));

  if (results.length && results.every(r => "error" in r)) throw results[0].error;
  const readings = results.flatMap(r => r.readings), gaps = results.flatMap(r => r.gap ?? []);
  const names = warned.size === metrics.length ? "every metric of this read" : metrics.filter(m => warned.has(m.name)).map(m => m.name).join(", ");
  const about = names.length > MAX_WARNED_NAMES_CHARS ? `${warned.size} of ${metrics.length} metrics` : names;
  const partial = warned.size ? [partialNotice("metric", "prometheus", opts.service, observed, readings.length
    ? `Prometheus answered with a warning for ${about}. Current or earlier values can be incomplete or wrong, and series can be missing.`
    : `No samples at this time, but Prometheus answered with a warning for ${about}, so samples can be missing. Absence is not evidence of health.`)] : [];
  // With nothing observed at all, report an empty read rather than a list of gaps.
  if (!readings.length && !results.some(r => "error" in r)) return partial;
  const detailAll = Boolean(filter) || readings.length + gaps.length <= MAX_DETAILED_ITEMS;
  const steady = detailAll ? [] : readings.filter(r => r.change < STEADY_CHANGE);
  const changed = detailAll ? readings : readings.filter(r => r.change >= STEADY_CHANGE).sort((a, b) => b.change - a.change);
  const head = [
    ...partial,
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
