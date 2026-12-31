// Read live telemetry exactly as the investigator would, without calling a model.
//
//   npm run telemetry:check -- --service checkout [--query error] [--at 2026-12-01T12:00:00Z]

import { config } from "dotenv";
config({ path: ".env.local" });

import { dispatchTool, type DispatchContext } from "../src/lib/agent/tools";
import { loadTelemetryConfig } from "../src/lib/telemetry/config";
import { TelemetryReadError } from "../src/lib/telemetry/http";
import { LiveTelemetryAdapter } from "../src/lib/telemetry/liveAdapter";

async function main() {
  const args = process.argv.slice(2);
  const option = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const service = option("service"), query = option("query"), atInput = option("at");
  if (!service) throw new Error("Usage: npm run telemetry:check -- --service <name> [--query <text>] [--at <ISO time>]");
  const when = atInput ? new Date(atInput) : new Date();
  if (Number.isNaN(when.getTime())) throw new Error("--at must be an ISO timestamp");
  const telemetry = loadTelemetryConfig();
  if (!telemetry) throw new Error("No live source configured. Set PROMETHEUS_URL or LOKI_URL in .env.local.");

  const at = when.toISOString();
  let failed = false;
  const onFailure = (query: string, error: unknown) => {
    failed = true;
    const detail = error instanceof TelemetryReadError && error.detail ? `: ${error.detail}` : "";
    console.error(`error: ${query}: ${error instanceof Error ? error.message : error}${detail}`);
  };
  const onWarning = (query: string, warnings: string[]) => { for (const text of warnings) console.error(`warning: ${query}: ${text}`); };
  const context: DispatchContext = { ctx: { raw_context: "" }, callCounts: {}, evidenceAt: at, adapter: new LiveTelemetryAdapter(telemetry, { at, allowInternalKb: false, onFailure, onWarning }) };
  const reads: [string, Record<string, unknown>][] = [];
  if (telemetry.prometheus) reads.push(["get_metrics", { service, filter: query }]);
  if (telemetry.loki) reads.push(["get_logs", { service, query }]);
  if (telemetry.prometheus && telemetry.deploys) reads.push(["get_deploy_history", { service }]);
  for (const [index, [tool, input]] of reads.entries()) {
    const step = await dispatchTool(index + 1, tool, input, context);
    console.log(`\n${tool}: ${step.status} (${step.latency_ms}ms)\n${step.evidence?.length ? step.evidence.map(e => `- ${e.text}`).join("\n") : step.observation}`);
    if (step.reason === "observation_budget") console.log("Some records did not fit and are hidden from the model. Use fewer metrics or series.");
    if (step.status === "error") failed = true;
  }
  if (failed) process.exitCode = 1;
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
