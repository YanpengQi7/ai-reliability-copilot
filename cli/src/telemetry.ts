// What the `investigate` command and the MCP tools share: checked input, the
// existing agent and the existing read-only tool gate.
import { analysisModelSpec, modelConfigProblem } from "@/lib/ai";
import { investigate } from "@/lib/agent/investigate";
import { dispatchTool } from "@/lib/agent/tools";
import type { InvestigationResult, TraceStep } from "@/lib/agent/types";
import { safeErrorDetail } from "@/lib/observability";
import type { OutputLanguage } from "@/lib/prompts";
import { classifyProviderDeadlineFailure, createProviderDeadline } from "@/lib/providerDeadline";
import { classifyProviderFailure } from "@/lib/providerError";
import { INPUT_LIMITS } from "@/lib/requestSafety";
import { forService, loadTelemetryConfig, TelemetryConfigError, type TelemetryConfig } from "@/lib/telemetry/config";
import { LiveTelemetryAdapter } from "@/lib/telemetry/liveAdapter";
import type { ReadFailureListener, ReadWarningListener } from "@/lib/telemetry/http";
import { redactTelemetry } from "@/lib/telemetry/redact";

const INVESTIGATION_TIMEOUT_MS = 240_000;

/** The caller can fix this: wrong arguments or missing settings. */
export class UsageError extends Error {}
/** The run itself failed. */
export class RunError extends Error {
  constructor(message: string, readonly timedOut = false) { super(message); }
}

export function loadTelemetry(configPath?: string): TelemetryConfig {
  const env = configPath ? { ...process.env, TELEMETRY_CONFIG: configPath } : process.env;
  try {
    const telemetry = loadTelemetryConfig(env);
    if (telemetry) return telemetry;
  } catch (error) {
    if (!(error instanceof TelemetryConfigError)) throw error;
    throw new UsageError(env.TELEMETRY_CONFIG?.trim() ? error.message : `${error.message} Pass --config <file> or set TELEMETRY_CONFIG.`);
  }
  throw new UsageError("No metric or log source is configured. Set PROMETHEUS_URL, LOKI_URL or both.");
}

/** Null when the model can be called. */
export function modelProblem(spec = analysisModelSpec()): string | null {
  // The shared text is written for the web app.
  return modelConfigProblem(spec)?.message.replace(" on the server", "") ?? null;
}

export function checkService(service: string | undefined): string {
  const name = service?.trim();
  if (!name) throw new UsageError("Name the service to look at, for example --service checkout.");
  // Checked before every query anyway; checking here avoids paying for a run that cannot read anything.
  try { forService("", name); } catch (error) { throw new UsageError((error as Error).message); }
  return name;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

/** One fixed time for all reads, so a past incident can be looked at later. */
export function evidenceTime(at: string | undefined): string {
  const now = new Date();
  // new Date("5") is a day in 2001, so a slip would read an empty past without a word.
  const time = at === undefined ? now : new Date(ISO_TIME.test(at.trim()) ? at.trim() : NaN);
  if (Number.isNaN(time.getTime())) throw new UsageError("The time must be ISO 8601, for example 2026-12-01T12:00:00Z.");
  if (time > now) throw new UsageError("The time must not be in the future.");
  return time.toISOString();
}

/** What the operator should see, but not the model: the texts come from the backends. */
export type ReadListeners = { onFailure?: ReadFailureListener; onWarning?: ReadWarningListener };

function liveAdapter(telemetry: TelemetryConfig, at: string, { onFailure, onWarning }: ReadListeners = {}) {
  return new LiveTelemetryAdapter(telemetry, { at, allowInternalKb: false, onFailure, onWarning });
}

export type LiveTool = "get_metrics" | "get_logs" | "get_deploy_history";

/** One read through the same gate, limits and redaction as the agent's own reads. */
export function readTelemetry(telemetry: TelemetryConfig, tool: LiveTool, input: { service: string } & Record<string, unknown>, at: string, abortSignal?: AbortSignal, listeners?: ReadListeners): Promise<TraceStep> {
  return dispatchTool(1, tool, input, { ctx: { raw_context: "" }, callCounts: {}, adapter: liveAdapter(telemetry, at, listeners), allowInternalKb: false, evidenceAt: at, abortSignal });
}

export type InvestigationRequest = {
  service: string;
  symptoms?: string;
  context?: string;
  at: string;
  language?: OutputLanguage;
  model?: string;
  signal?: AbortSignal;
  onRead?: (step: TraceStep) => void;
  listeners?: ReadListeners;
};

export async function investigateService(telemetry: TelemetryConfig, request: InvestigationRequest): Promise<InvestigationResult> {
  const { service, symptoms = "", context = "", at } = request;
  if (symptoms.length > INPUT_LIMITS.shortText) throw new UsageError(`The symptoms are longer than ${INPUT_LIMITS.shortText} characters. Put long text in the context.`);
  if (context.length > INPUT_LIMITS.rawContext) throw new UsageError(`The context is longer than ${INPUT_LIMITS.rawContext} characters.`);
  const deadline = createProviderDeadline(request.signal, INVESTIGATION_TIMEOUT_MS);
  let reported = 0;
  try {
    return await investigate({
      input: { service, symptoms: redactTelemetry(symptoms), raw_context: redactTelemetry(context) },
      alertAt: at,
      adapter: liveAdapter(telemetry, at, request.listeners),
      allowInternalKb: false,
      language: request.language,
      model: request.model,
      abortSignal: deadline.signal,
      onCheckpoint: state => { for (const step of state.trace.slice(reported)) request.onRead?.(step); reported = state.trace.length; },
    });
  } catch (error) {
    if (classifyProviderDeadlineFailure(request.signal, deadline) === "timed_out") throw new RunError(`No diagnosis within ${INVESTIGATION_TIMEOUT_MS / 60_000} minutes.`, true);
    const failure = classifyProviderFailure(error), detail = safeErrorDetail(error, 300);
    throw new RunError(failure ? `${PROVIDER_MESSAGES[failure.code] ?? failure.message} (${detail})` : `Investigation failed: ${detail}`);
  }
}

// The shared messages address visitors of a website, not the owner of the key.
const PROVIDER_MESSAGES: Record<string, string> = {
  PROVIDER_BALANCE: "The model provider says this account has no credit left.",
  PROVIDER_AUTH: "The model provider rejected the API key.",
  PROVIDER_MODEL_NOT_FOUND: "The model provider does not have this model. Check ANALYSIS_MODEL or --model.",
  PROVIDER_RATE_LIMITED: "The model provider is limiting requests. Wait a minute and try again.",
  PROVIDER_REJECTED: "The model provider rejected the request. This model may not support structured answers.",
  PROVIDER_UNAVAILABLE: "The model provider is having problems. Try again in a few minutes.",
  PROVIDER_UNREACHABLE: "The model provider could not be reached. For Ollama, check that it is running and that OLLAMA_BASE_URL is correct.",
};
