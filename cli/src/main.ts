// The `investigate`, `check` and `mcp` commands. Built into dist/agent.mjs by build.mjs.
import { fstatSync, readFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { analysisModelSpec } from "@/lib/ai";
import type { TraceStep } from "@/lib/agent/types";
import { safeErrorDetail } from "@/lib/observability";
import { foundData } from "@/lib/telemetry/partial";
import { buildTelemetryMcpServer } from "./mcp";
import { describeRead, formatReport, printable, readNotes } from "./report";
import { checkService, evidenceTime, investigateService, loadTelemetry, modelProblem, readTelemetry, RunError, UsageError, type LiveTool } from "./telemetry";

const EXIT = { ok: 0, usage: 1, failed: 2, timeout: 3, noDiagnosis: 4 };

const COMMON_HELP = `  --config <file>     telemetry config (default: TELEMETRY_CONFIG)
  --env-file <file>   read settings from this file; existing variables win`;
const SOURCES_HELP = `  PROMETHEUS_URL, LOKI_URL                        one of them is required
  PROMETHEUS_AUTHORIZATION, LOKI_AUTHORIZATION    full header value, if needed
  PROMETHEUS_ORG_ID, LOKI_ORG_ID                  tenant (X-Scope-OrgID), if needed`;

const HELP = {
  investigate: `sre investigate: diagnose one service from live metrics and logs

Usage:
  sre investigate --service checkout --symptoms "p99 is 8s since 14:02 UTC"
  pbpaste | sre investigate --service checkout --context -

Options:
  --service <name>    service to look at (required)
  --symptoms <text>   what was noticed
  --context <file>    alert text or notes; "-" reads standard input
  --at <time>         look at this ISO 8601 time instead of now
  --lang en|zh        language of the diagnosis (default: en)
  --model <spec>      provider:model (default: ANALYSIS_MODEL)
  --json              print the full result as JSON
${COMMON_HELP}

Environment:
${SOURCES_HELP}
  ANALYSIS_MODEL                                  for example anthropic:claude-sonnet-5-6
  ANTHROPIC_API_KEY, OPENAI_API_KEY or DEEPSEEK_API_KEY, to match the model

Exit codes:
  0  a diagnosis was printed; read its status, it can be tentative
  1  wrong arguments or missing settings
  2  the run failed, or no metrics or logs could be read
  3  timed out
  4  no diagnosis: not enough evidence, or it failed the evidence checks
`,
  check: `sre check: show what your Prometheus and Loki return for one service, without a model

Usage:
  sre check --service checkout

It makes the same first reads as sre investigate and prints what the model
would see, including the deploy history if the config has a deploys query. Use it to test a telemetry config. No model key is needed.

Options:
  --service <name>    service to look at (required)
  --query <text>      only metrics and log lines with this text
  --at <time>         look at this ISO 8601 time instead of now
${COMMON_HELP}

Environment:
${SOURCES_HELP}

Exit codes:
  0  every query worked, and every source returned something; a source can
     still warn that its answer is incomplete, which is shown as a warning
  1  wrong arguments or missing settings
  2  a query failed or a source could not be read; the reason is shown
  4  a source returned nothing for this service
`,
  mcp: `sre mcp: MCP server on standard input and output, with read-only metrics and logs

Usage:
  claude mcp add sre-copilot -- sre mcp --env-file /path/to/.env

Options:
${COMMON_HELP}

Environment:
${SOURCES_HELP}
  ANALYSIS_MODEL and its key                      optional; adds an investigate tool
`,
};

const COMMON_OPTIONS = { config: { type: "string" }, "env-file": { type: "string" }, help: { type: "boolean", short: "h" } } as const;
const INVESTIGATE_OPTIONS = {
  ...COMMON_OPTIONS,
  service: { type: "string" }, symptoms: { type: "string" }, context: { type: "string" }, at: { type: "string" },
  lang: { type: "string" }, model: { type: "string" }, json: { type: "boolean" },
} as const;

const CHECK_OPTIONS = { ...COMMON_OPTIONS, service: { type: "string" }, query: { type: "string" }, at: { type: "string" } } as const;

function parse<T extends NonNullable<ParseArgsConfig["options"]>>(args: string[], options: T) {
  try { return parseArgs({ args, options, strict: true, allowPositionals: false }).values; }
  catch (error) { throw new UsageError((error as Error).message); }
}

function readEnvFile(path: string | undefined) {
  if (!path) return;
  try { process.loadEnvFile(path); }
  catch { throw new UsageError(`Could not read the env file ${path}.`); }
}

async function readContext(source: string | undefined): Promise<string | undefined> {
  if (source === undefined) {
    // `analyze` reads piped text, so silently ignoring it here would mislead.
    if (fstatSync(0).isFIFO()) console.error("note: standard input is not read. Add --context - to include it.");
    return undefined;
  }
  let context: string;
  try { context = source === "-" ? await text(process.stdin) : readFileSync(source, "utf8"); }
  catch { throw new UsageError(`Could not read the context file ${source}.`); }
  if (!context.trim()) throw new UsageError("The context is empty.");
  return context;
}

async function investigate(args: string[]): Promise<number> {
  const options = parse(args, INVESTIGATE_OPTIONS);
  if (options.help) { process.stdout.write(HELP.investigate); return EXIT.ok; }
  const service = checkService(options.service), at = evidenceTime(options.at), language = options.lang ?? "en";
  if (language !== "en" && language !== "zh") throw new UsageError("--lang must be en or zh.");
  readEnvFile(options["env-file"]);
  const telemetry = loadTelemetry(options.config);
  const model = options.model ?? analysisModelSpec(), problem = modelProblem(model);
  if (problem) throw new UsageError(`${problem} The model is "${model}". Choose one with ANALYSIS_MODEL or --model and set its key, for example ANTHROPIC_API_KEY for anthropic:claude-sonnet-5-6. \`sre mcp\` needs no key.`);
  const context = await readContext(options.context);

  console.error(`investigating ${service} at ${at} with ${model}`);
  const notes = readNotes();
  const onRead = (step: TraceStep) => {
    console.error(`  ${describeRead(step)}`);
    const { failures, warnings } = notes.take();
    for (const line of failures) console.error(`    could not read ${line}`);
    for (const line of warnings) console.error(`    warning for ${line}`);
  };
  const result = await investigateService(telemetry, { service, symptoms: options.symptoms, context, at, language, model, onRead, listeners: notes.listeners });
  process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatReport(result, at));
  if (!result.trace.some(step => foundData(step.evidence))) {
    const alertOnly = "This result rests on the alert text alone.";
    if (!result.trace.some(step => step.status === "empty" || step.status === "ok")) throw new RunError(`No metrics or logs could be read. ${alertOnly}`);
    console.error(`note: no metrics or logs were found for ${service}. ${alertOnly} Check the service name and the telemetry config.`);
  }
  return result.validation === "withheld" || result.diagnosis.conclusion_status === "insufficient_evidence" ? EXIT.noDiagnosis : EXIT.ok;
}

async function check(args: string[]): Promise<number> {
  const options = parse(args, CHECK_OPTIONS);
  if (options.help) { process.stdout.write(HELP.check); return EXIT.ok; }
  const service = checkService(options.service), at = evidenceTime(options.at);
  readEnvFile(options["env-file"]);
  const telemetry = loadTelemetry(options.config), statuses: string[] = [], notes = readNotes();
  const read = async (tool: LiveTool, input: Record<string, unknown>) => {
    const step = await readTelemetry(telemetry, tool, { ...input, service }, at, undefined, notes.listeners);
    statuses.push(step.status === "ok" && !foundData(step.evidence) ? "empty" : step.status);
    process.stdout.write(printable([describeRead(step), ...(step.evidence ?? []).map(item => `  - ${item.text}`), ""].join("\n")));
    if (step.reason === "observation_budget") console.error("note: some records did not fit, so the model would not see them. Use fewer metrics or series.");
  };
  if (telemetry.prometheus) await read("get_metrics", { filter: options.query });
  if (telemetry.loki) await read("get_logs", { query: options.query });
  if (telemetry.prometheus && telemetry.deploys) await read("get_deploy_history", {});
  const { failures, warnings } = notes.take();
  for (const line of failures) console.error(`error: ${line}`);
  for (const line of warnings) console.error(`warning: ${line}`);
  if (failures.length || statuses.some(status => status !== "ok" && status !== "empty")) return EXIT.failed;
  if (!statuses.includes("empty")) return EXIT.ok;
  console.error(`note: a source has nothing for "${service}" at this time. Check the service name, and the label that your queries match it with.`);
  return EXIT.noDiagnosis;
}

async function mcp(args: string[]): Promise<number> {
  const options = parse(args, COMMON_OPTIONS);
  if (options.help) { process.stdout.write(HELP.mcp); return EXIT.ok; }
  // Standard output carries the protocol; anything else there breaks the client.
  console.log = console.info = console.debug = console.error;
  readEnvFile(options["env-file"]);
  await buildTelemetryMcpServer(loadTelemetry(options.config)).connect(new StdioServerTransport());
  return EXIT.ok; // The process stays alive until the client closes standard input.
}

/** Returns the exit code. */
export async function run(command: "investigate" | "check" | "mcp", args: string[]): Promise<number> {
  (globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
  try {
    return await { investigate, check, mcp }[command](args);
  } catch (error) {
    console.error(`error: ${printable(safeErrorDetail(error))}`);
    if (error instanceof UsageError) {
      console.error(`       Run \`sre ${command} --help\` for usage.`);
      return EXIT.usage;
    }
    return error instanceof RunError && error.timedOut ? EXIT.timeout : EXIT.failed;
  }
}
