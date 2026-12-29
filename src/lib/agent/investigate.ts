import { generateText, NoObjectGeneratedError, NoOutputGeneratedError, Output, type LanguageModelUsage } from "ai";
import { z } from "zod";
import { analysisModel, analysisModelSpec, modelName } from "@/lib/ai";
import { getScenario } from "@/lib/scenarios";
import type { OutputLanguage } from "@/lib/prompts";
import { normalizeUsage, calcCost } from "@/lib/cost";
import type { TelemetryAdapter } from "./tools";
import { alertEvidence, conclusionEvidence } from "./evidence";
import { runInvestigation, INVESTIGATION_ENGINE_VERSION, type InvestigationModel, type InvestigationState } from "./runtime";
import { AnswerFormatError, DiagnosisValidationError } from "./diagnosisValidation";
import { presentDiagnosis, withheldDiagnosis } from "./presentation";
import type { InvestigationInput, InvestigationResult, TraceStep, UsageTotals } from "./types";

export type InvestigateOptions = {
  input: InvestigationInput;
  language?: OutputLanguage;
  model?: string;
  maxSteps?: number;
  abortSignal?: AbortSignal;
  adapter?: TelemetryAdapter;
  allowInternalKb?: boolean;
  // Injection points for deterministic production replays; never exposed as HTTP inputs.
  modelClient?: InvestigationModel;
  alertAt?: string;
  onCheckpoint?: (state: InvestigationState) => void;
};

export function evidenceTranscript(trace: TraceStep[]): string {
  const ok = trace.filter(s => s.status === "ok" || s.status === "empty");
  return ok.length ? ok.map(s => `## [step ${s.index}] ${s.tool}(${JSON.stringify(s.input)})\n${s.observation}`).join("\n\n") : "(no tool evidence was gathered)";
}

/** Keeps what the model wrote and why it was refused, so the run can ask for one correction. */
function answerFormatError(error: NoObjectGeneratedError | NoOutputGeneratedError): AnswerFormatError {
  let answer: unknown = null;
  try { answer = JSON.parse((NoObjectGeneratedError.isInstance(error) && error.text) || ""); } catch { /* cut off or not JSON */ }
  let cause: unknown = error.cause;
  while (cause instanceof Error && !(cause instanceof z.ZodError)) cause = cause.cause;
  const issues = cause instanceof z.ZodError
    ? cause.issues.map(issue => ({ path: issue.path.join("."), reason: issue.message }))
    : [{ path: "", reason: "answer was not complete JSON" }];
  return new AnswerFormatError(answer, issues, { cause: error });
}

export async function investigate(opts: InvestigateOptions): Promise<InvestigationResult> {
  const scenario = opts.input.scenarioSlug ? getScenario(opts.input.scenarioSlug) : undefined;
  if (opts.input.scenarioSlug && !scenario) throw new Error("Unknown investigation scenario");
  const input = { ...opts.input, service: scenario?.service ?? opts.input.service, symptoms: opts.input.symptoms || scenario?.symptoms };
  const language = opts.language ?? "en", model = opts.model ?? analysisModelSpec();
  const at = opts.alertAt ?? new Date().toISOString();
  const alert = {
    service: input.service || "unknown",
    symptoms: [input.title ? `Incident: ${input.title}` : "", input.symptoms || "No symptoms provided"].filter(Boolean).join("\n"),
    at,
  };
  const usage: UsageTotals = { model_calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0 };
  const client: InvestigationModel = opts.modelClient ?? {
    async call<T>(schema: z.ZodType<T>, system: string, prompt: string): Promise<T> {
      opts.abortSignal?.throwIfAborted();
      const count = (used: LanguageModelUsage | undefined) => {
        const tokens = normalizeUsage(used);
        usage.model_calls++;
        usage.tokens_in += tokens.tokens_in; usage.tokens_out += tokens.tokens_out;
        const cost = calcCost(modelName(model), tokens.tokens_in, tokens.tokens_out);
        usage.cost_usd = usage.cost_usd === null || cost === null ? null : usage.cost_usd + cost;
      };
      try {
        const result = await generateText({ model: analysisModel(model), output: Output.object({ schema }), system, prompt,
          temperature: 0, maxRetries: 0, maxOutputTokens: 3000, abortSignal: opts.abortSignal,
          providerOptions: { deepseek: { thinking: { type: "disabled" } } } });
        count(result.totalUsage);
        return schema.parse(result.output);
      } catch (error) {
        if (NoObjectGeneratedError.isInstance(error)) count(error.usage); // refused answers are billed too
        else if (!NoOutputGeneratedError.isInstance(error)) throw error;
        throw answerFormatError(error);
      }
    },
  };
  let state: InvestigationState | undefined;
  const result = await runInvestigation({ input, alert, model: client, language,
    initialEvidence: [alertEvidence(alert), ...conclusionEvidence(input, [], at)],
    adapter: opts.adapter, allowInternalKb: opts.allowInternalKb, abortSignal: opts.abortSignal,
    maxSteps: opts.maxSteps, repairInvalid: true,
    onCheckpoint: snapshot => { state = structuredClone(snapshot); opts.onCheckpoint?.(snapshot); } })
    .then(r => ({ ...r, validation: r.corrected ? "corrected" as const : "passed" as const }))
    .catch(error => {
      if (!(error instanceof DiagnosisValidationError) || !state) throw error;
      // Never return the rejected text; the evidence already collected is still useful.
      return { ...state, diagnosis: withheldDiagnosis(language), validation: "withheld" as const };
    });
  return { analysis: presentDiagnosis(result.diagnosis, result.stop_reason), diagnosis: result.diagnosis,
    engine_version: INVESTIGATION_ENGINE_VERSION, trace: result.trace, evidence: result.evidence,
    decisions: result.decisions, dropped_citations: result.dropped_citations, usage, steps: result.steps, completed: ["model_done", "single_pass"].includes(result.stop_reason) && result.validation !== "withheld",
    validation: result.validation,
    stop_reason: result.stop_reason, language };
}
