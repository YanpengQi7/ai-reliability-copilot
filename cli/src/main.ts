// The `investigate` and `mcp` commands. Built into dist/agent.mjs by build.mjs.
import { fstatSync, readFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { analysisModelSpec } from "@/lib/ai";
import { safeErrorDetail } from "@/lib/observability";
import { buildTelemetryMcpServer } from "./mcp";
import { describeRead, formatReport, printable } from "./report";
import { checkService, evidenceTime, investigateService, loadTelemetry, modelProblem, RunError, UsageError } from "./telemetry";

const EXIT = { ok: 0, usage: 1, failed: 2, timeout: 3, noDiagnosis: 4 };

const COMMON_HELP = `  --config <file>     telemetry config (default: TELEMETRY_CONFIG)
  --env-file <file>   read settings from this file; existing variables win`;
const SOURCES_HELP = `  PROMETHEUS_URL, LOKI_URL                        one of them is required
  PROMETHEUS_AUTHORIZATION, LOKI_AUTHORIZATION    full header value, if needed`;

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
  const result = await investigateService(telemetry, { service, symptoms: options.symptoms, context, at, language, model, onRead: step => console.error(`  ${describeRead(step)}`) });
  process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatReport(result, at));
  if (!result.trace.some(step => step.status === "ok")) {
    const alertOnly = "This result rests on the alert text alone.";
    if (!result.trace.some(step => step.status === "empty")) throw new RunError(`No metrics or logs could be read. ${alertOnly}`);
    console.error(`note: no metrics or logs were found for ${service}. ${alertOnly} Check the service name and the telemetry config.`);
  }
  return result.validation === "withheld" || result.diagnosis.conclusion_status === "insufficient_evidence" ? EXIT.noDiagnosis : EXIT.ok;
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
export async function run(command: "investigate" | "mcp", args: string[]): Promise<number> {
  (globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
  try {
    return await (command === "mcp" ? mcp(args) : investigate(args));
  } catch (error) {
    console.error(`error: ${printable(safeErrorDetail(error))}`);
    if (error instanceof UsageError) {
      console.error(`       Run \`sre ${command} --help\` for usage.`);
      return EXIT.usage;
    }
    return error instanceof RunError && error.timedOut ? EXIT.timeout : EXIT.failed;
  }
}
