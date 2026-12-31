import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

/**
 * Service names are interpolated into queries, so only characters that mean nothing inside a quoted string are allowed.
 * "/" is needed: OpenTelemetry sets job="namespace/service", and vLLM model names look like "Qwen/Qwen3-8B".
 */
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const PLACEHOLDER = "$service";

/**
 * Every placeholder must be an exact label match. A regex matcher would let
 * "." in one service name match another service's telemetry.
 */
function scopedToService(query: string): boolean {
  const total = query.split(PLACEHOLDER).length - 1;
  const exact = query.match(/[A-Za-z_][A-Za-z0-9_]*\s*=\s*"\$service"/g)?.length ?? 0;
  return total > 0 && total === exact;
}
/** The labels that select the service. Evidence already names its service, so they are left out of names. */
export function scopeLabels(query: string): Set<string> {
  return new Set([...query.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"\$service"/g)].map(m => m[1]));
}
const ScopedQuery = z.string().min(1).max(2_000)
  .refine(scopedToService, 'must use $service, and only as an exact label match such as service="$service"');

export const TelemetryFileSchema = z.object({
  metrics: z.array(z.object({
    name: z.string().min(1).max(80),
    description: z.string().max(200).optional(),
    unit: z.string().min(1).max(30),
    window: z.string().min(1).max(30),
    query: ScopedQuery,
  }).strict()).max(12).default([]),
  baseline_minutes: z.number().int().min(1).max(20_160).default(60),
  logs: z.object({
    selector: ScopedQuery,
    lookback_minutes: z.number().int().min(1).max(1_440).default(30),
  }).strict().optional(),
  // One series for each version of the service, for example `count by (version) (...)`. Read from Prometheus.
  deploys: z.object({
    query: ScopedQuery,
    lookback_minutes: z.number().int().min(10).max(10_080).default(1_440),
  }).strict().optional(),
}).strict();
export type TelemetryFile = z.infer<typeof TelemetryFileSchema>;

export type TelemetrySource = { url: string; authorization?: string; orgId?: string };
export type TelemetryConfig = TelemetryFile & { prometheus?: TelemetrySource; loki?: TelemetrySource };

/** Messages are safe to show: they never include URLs, credentials or file contents. */
export class TelemetryConfigError extends Error {
  constructor(message: string) { super(message); this.name = "TelemetryConfigError"; }
}

function source(env: Record<string, string | undefined>, name: "PROMETHEUS" | "LOKI"): TelemetrySource | undefined {
  const raw = env[`${name}_URL`]?.trim();
  if (!raw) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { throw new TelemetryConfigError(`${name}_URL is not a valid URL.`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new TelemetryConfigError(`${name}_URL must use http or https.`);
  if (url.username || url.password) throw new TelemetryConfigError(`Put ${name} credentials in ${name}_AUTHORIZATION, not in the URL.`);
  return { url: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, authorization: env[`${name}_AUTHORIZATION`]?.trim() || undefined, orgId: env[`${name}_ORG_ID`]?.trim() || undefined };
}

/** Whether a live source is set. Reads no file and cannot throw, so it is safe for callers without access. */
export function telemetryConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.PROMETHEUS_URL?.trim() || env.LOKI_URL?.trim());
}

/** Returns null when no live source is configured, so existing deployments are unchanged. */
export function loadTelemetryConfig(env: Record<string, string | undefined> = process.env): TelemetryConfig | null {
  const prometheus = source(env, "PROMETHEUS"), loki = source(env, "LOKI");
  if (!prometheus && !loki) return null;
  const path = env.TELEMETRY_CONFIG?.trim();
  if (!path) throw new TelemetryConfigError("TELEMETRY_CONFIG must point to a telemetry query file.");
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(resolve(/* turbopackIgnore: true */ process.cwd(), path), "utf8")); }
  catch { throw new TelemetryConfigError("The TELEMETRY_CONFIG file could not be read as JSON."); }
  const parsed = TelemetryFileSchema.safeParse(raw);
  if (!parsed.success) throw new TelemetryConfigError(`Invalid telemetry query file: ${parsed.error.issues.map(i => `${i.path.join(".") || "file"}: ${i.message}`).join("; ")}`);
  if (prometheus && !parsed.data.metrics.length) throw new TelemetryConfigError("PROMETHEUS_URL is set but the query file lists no metrics.");
  if (loki && !parsed.data.logs) throw new TelemetryConfigError("LOKI_URL is set but the query file has no logs selector.");
  return { ...parsed.data, prometheus, loki };
}

export function forService(query: string, service: string): string {
  if (!SERVICE_NAME.test(service)) throw new Error("Service name contains characters that are not allowed in telemetry queries.");
  return query.replaceAll(PLACEHOLDER, () => service);
}
