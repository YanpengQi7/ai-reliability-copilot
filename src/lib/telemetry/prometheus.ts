import { createHash } from "node:crypto";
import { z } from "zod";
import { evidenceItem, type EvidenceItem } from "../agent/evidence";
import { forService, type TelemetryConfig, type TelemetrySource } from "./config";
import { getTelemetry, TelemetryReadError } from "./http";
import { redactTelemetry } from "./redact";

const MAX_SERIES_PER_METRIC = 5;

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

async function instant(source: TelemetrySource, query: string, atMs: number, signal?: AbortSignal): Promise<Series[]> {
  const parsed = InstantResponse.safeParse(await getTelemetry("Prometheus", source, "/api/v1/query", { query, time: String(atMs / 1000) }, signal));
  if (!parsed.success) throw new TelemetryReadError("Prometheus returned an unexpected response; queries must produce an instant vector or scalar");
  const { data } = parsed.data;
  if (data.resultType === "scalar") return [{ labels: "", value: parseValue(data.result[1]) }];
  return data.result.map(({ metric, value }) => ({
    labels: Object.entries(metric).filter(([key]) => key !== "__name__").sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => `${key}=${JSON.stringify(v)}`).join(","),
    value: parseValue(value[1]),
  }));
}

const show = (value: number) => Number.isFinite(value) ? String(value) : `${value} (not a usable number)`;

export async function readPrometheusMetrics(config: TelemetryConfig & { prometheus: TelemetrySource }, opts: { service: string; filter?: string; at: string; signal?: AbortSignal }): Promise<EvidenceItem[]> {
  const atMs = Date.parse(opts.at), baselineMs = atMs - config.baseline_minutes * 60_000;
  const observed = new Date(atMs).toISOString(), filter = opts.filter?.trim().toLowerCase();
  const metrics = config.metrics.filter(m => !filter || `${m.name} ${m.description ?? ""}`.toLowerCase().includes(filter));

  const item = (text: string, measurement?: EvidenceItem["measurement"]) => {
    const id = `prom-${createHash("sha256").update(JSON.stringify([opts.service, observed, text])).digest("hex").slice(0, 12)}`;
    return evidenceItem({ id, kind: "metric", source: "prometheus", service: opts.service, observed_at: observed, available_at: observed, text, measurement });
  };

  const results = await Promise.all(metrics.map(async metric => {
    const query = forService(metric.query, opts.service);
    const [current, baseline] = await Promise.allSettled([
      instant(config.prometheus, query, atMs, opts.signal),
      instant(config.prometheus, query, baselineMs, opts.signal),
    ]);
    opts.signal?.throwIfAborted();
    // One broken query must be visible instead of looking like a healthy metric.
    if (current.status === "rejected") return { error: current.reason as unknown, items: [item(`${metric.name}: query failed, so its value is unknown.`)] };
    if (!current.value.length) return { items: [], missing: item(`${metric.name}: no samples at this time. Absence is not evidence of health.`) };
    const items = current.value.slice(0, MAX_SERIES_PER_METRIC).map((series, index) => {
      const name = redactTelemetry(series.labels ? `${metric.name}{${series.labels}}` : metric.name);
      const before = baseline.status === "fulfilled" ? baseline.value.find(b => b.labels === series.labels) : undefined;
      const previous = baseline.status === "rejected" ? "baseline query failed" : before ? `${config.baseline_minutes}m earlier: ${show(before.value)}` : "no baseline sample";
      const omitted = index === 0 && current.value.length > MAX_SERIES_PER_METRIC ? ` Showing ${MAX_SERIES_PER_METRIC} of ${current.value.length} series.` : "";
      return item(`${name} = ${show(series.value)} ${metric.unit} (window ${metric.window}); ${previous}.${omitted}`,
        Number.isFinite(series.value) ? { metric: name, value: series.value, unit: metric.unit, window: metric.window } : undefined);
    });
    return { items };
  }));

  if (results.length && results.every(r => "error" in r)) throw results[0].error;
  const items = results.flatMap(r => r.items);
  // With nothing observed at all, report an empty read rather than a list of gaps.
  return items.length ? [...items, ...results.flatMap(r => r.missing ?? [])] : [];
}
