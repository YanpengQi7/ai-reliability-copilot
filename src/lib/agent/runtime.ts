import { z } from "zod";
import { DecisionSchema, DiagnosisSchema, type Decision, type Diagnosis, type DroppedCitation } from "./diagnosis";
import { DIAGNOSIS_PROMPT, PLANNER_PROMPT, REPAIR_PROMPT, UNAVAILABLE_PROMPT } from "./diagnosisPrompt";
import { assertEvidenceAt, conclusionEvidence, formatEvidence, mergeEvidence, type EvidenceItem } from "./evidence";
import { dispatchTool, type DispatchContext, type TelemetryAdapter } from "./tools";
import { Scratchpad } from "./state";
import { AnswerFormatError, checkDiagnosis, DiagnosisValidationError } from "./diagnosisValidation";
import type { InvestigationInput, TraceStep } from "./types";

export const INVESTIGATION_ENGINE_VERSION = "shared-investigator-v4";
export interface InvestigationModel {
  call<T>(schema: z.ZodType<T>, system: string, prompt: string, purpose: "generation"): Promise<T>;
}
export type InvestigationState = {
  evidence: EvidenceItem[]; trace: TraceStep[]; decisions: Decision[]; dropped_citations: DroppedCitation[]; steps: number;
  stop_reason: "single_pass" | "model_done" | "step_cap" | "no_progress";
};
export type RuntimeOptions = {
  input: InvestigationInput;
  alert: { service: string; symptoms: string; at: string };
  model: InvestigationModel;
  language?: "en" | "zh";
  mode?: "alert" | "full" | "workflow" | "agentic";
  initialEvidence: EvidenceItem[];
  fullEvidence?: EvidenceItem[];
  adapter?: TelemetryAdapter;
  allowInternalKb?: boolean;
  abortSignal?: AbortSignal;
  maxSteps?: number;
  useState?: boolean;
  /** Allow one correction of a diagnosis that fails validation. Evals leave this off to measure first answers. */
  repairInvalid?: boolean;
  onCheckpoint?: (state: InvestigationState) => void;
};

const READ_TOOLS = ["get_metrics", "get_logs", "get_deploy_history", "search_runbooks"] as const;

function toolInput(tool: string, query: string, service: string): Record<string, unknown> {
  if (tool === "search_runbooks") return { query: query || service, limit: 4 };
  if (tool === "get_metrics") return { service, filter: query };
  if (tool === "get_logs") return { service, query, limit: 12 };
  return { service };
}

function readableSources(opts: RuntimeOptions): { overview: string[]; unavailable: Record<string, string> } {
  if (opts.adapter) return opts.adapter.sources?.() ?? { overview: [], unavailable: {} };
  const unavailable: Record<string, string> = {};
  // A pasted incident without live telemetry has nothing behind these tools.
  if (!opts.input.scenarioSlug) for (const tool of READ_TOOLS.slice(0, 3)) unavailable[tool] = "No live source is connected; use the supplied context";
  if (opts.allowInternalKb === false) unavailable.search_runbooks = "Private knowledge retrieval is unavailable for this caller";
  return { overview: [], unavailable };
}

/** Removes citations to evidence that was never read, so they cannot pass as support later in the run. */
export function dropUnseenCitations(plan: Decision, evidence: EvidenceItem[]): { plan: Decision; dropped: string[] } {
  const seen = new Set(evidence.map(e => e.id)), dropped = new Set<string>();
  const keep = (ids: string[]) => ids.filter(id => seen.has(id) || !dropped.add(id));
  const hypotheses = plan.hypotheses.map(h => ({ ...h, supporting_ids: keep(h.supporting_ids), refuting_ids: keep(h.refuting_ids) }));
  return { plan: { ...plan, hypotheses }, dropped: [...dropped] };
}

/** Production and replay use exactly this planner, read policy and diagnosis call. */
export async function runInvestigation(opts: RuntimeOptions): Promise<InvestigationState & { diagnosis: Diagnosis; corrected: boolean }> {
  const maxSteps = opts.maxSteps ?? 8;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 12) throw new Error("maxSteps must be an integer from 1 to 12");
  const mode = opts.mode ?? "agentic", language = opts.language ?? "en";
  const state: InvestigationState = { evidence: mergeEvidence(opts.initialEvidence), trace: [], decisions: [], dropped_citations: [], steps: 0, stop_reason: "single_pass" };
  assertEvidenceAt(state.evidence, opts.alert.at);
  const context: DispatchContext = { ctx: opts.input, callCounts: {}, adapter: opts.adapter, allowInternalKb: opts.allowInternalKb, abortSignal: opts.abortSignal, evidenceAt: opts.alert.at, evidenceRegistry: state.evidence };
  const scratch = new Scratchpad();
  const checkpoint = () => opts.onCheckpoint?.(structuredClone(state));
  // Timing belongs in telemetry, not model context: replays must use stable inputs.
  const promptTrace = (trace: TraceStep[]) => trace.map(s => ({ index: s.index, tool: s.tool, input: s.input, status: s.status, observation: s.observation, reason: s.reason, evidence_ids: s.evidence?.map(e => e.id) ?? [] }));
  const read = async (tool: string, input: Record<string, unknown>) => {
    opts.abortSignal?.throwIfAborted();
    const step: TraceStep = scratch.isDuplicate(tool, input)
      ? { index: state.trace.length + 1, tool, input, status: "empty", reason: "duplicate", observation: "Duplicate call refused; reuse prior evidence or change the query.", latency_ms: 0 }
      : await dispatchTool(state.trace.length + 1, tool, input, context);
    scratch.record(step);
    const before = new Set(state.evidence.map(e => e.content_hash));
    state.trace.push(step);
    // Scenario handlers have text observations; freeze those with stable IDs and time.
    state.evidence = mergeEvidence(opts.initialEvidence, conclusionEvidence({ ...opts.input, raw_context: "" }, state.trace, opts.alert.at));
    checkpoint();
    return state.evidence.filter(e => !before.has(e.content_hash)).length;
  };
  opts.abortSignal?.throwIfAborted();
  if (mode === "full") {
    state.evidence = mergeEvidence(state.evidence, opts.fullEvidence ?? []);
    assertEvidenceAt(state.evidence, opts.alert.at);
  }
  if (mode === "workflow") {
    for (const tool of ["get_metrics", "get_logs", "get_deploy_history", "search_runbooks"]) await read(tool, tool === "search_runbooks" ? { query: opts.alert.service, limit: 4 } : { service: opts.alert.service });
  }
  const sources = mode === "agentic" ? readableSources(opts) : { overview: [], unavailable: {} };
  const unavailable = Object.entries(sources.unavailable).map(([tool, reason]) => ({ tool, reason }));
  const notConnected = unavailable.length ? { unavailable_tools: unavailable } : {};
  if (mode === "agentic") for (const tool of sources.overview) await read(tool, toolInput(tool, "", opts.alert.service));
  // The general metric read already accounts for every configured metric, and the
  // deploy history takes no query, so planning only helps when another source, or a
  // retry, could add something.
  const readInFull = (tool: string) => (tool === "get_metrics" || tool === "get_deploy_history") && state.trace.some(s => s.tool === tool && s.status === "ok" && !s.reason);
  const worthPlanning = READ_TOOLS.some(tool => !(tool in sources.unavailable) && !readInFull(tool));
  if (mode === "agentic" && worthPlanning) {
    state.stop_reason = "step_cap";
    let stalled = 0;
    for (let step = 0; step < maxSteps; step++) {
      opts.abortSignal?.throwIfAborted();
      state.steps++;
      const answer = DecisionSchema.parse(await opts.model.call(DecisionSchema,
        unavailable.length ? `${PLANNER_PROMPT}\n${UNAVAILABLE_PROMPT}` : PLANNER_PROMPT,
        JSON.stringify({ alert: opts.alert, language, evidence: state.evidence, history: promptTrace(state.trace), ...notConnected, ...(opts.useState !== false ? { hypotheses: state.decisions.at(-1)?.hypotheses ?? [] } : {}) }), "generation"));
      opts.abortSignal?.throwIfAborted();
      // One bad planner citation does not end the run. The final diagnosis is still checked in full below.
      const { plan, dropped } = dropUnseenCitations(answer, state.evidence);
      state.decisions.push(plan);
      if (dropped.length) state.dropped_citations.push({ decision: state.decisions.length, evidence_ids: dropped });
      checkpoint();
      if (plan.done) { state.stop_reason = "model_done"; break; }
      const found = await read(plan.tool, toolInput(plan.tool, plan.query, opts.alert.service));
      stalled = found ? 0 : stalled + 1;
      if (stalled >= 2) { state.stop_reason = "no_progress"; break; }
    }
  }
  checkpoint();
  opts.abortSignal?.throwIfAborted();
  const limitations = state.trace.filter(s => s.status !== "ok" || s.reason === "observation_budget");
  const conclusionInput = { alert: opts.alert, evidence: formatEvidence(state.evidence), language, stop_reason: state.stop_reason,
    limitations: promptTrace(limitations), ...notConnected, ...(opts.useState !== false ? { hypotheses: state.decisions.at(-1)?.hypotheses } : {}) };
  let rejection: DiagnosisValidationError, rejected: unknown;
  try {
    const diagnosis = DiagnosisSchema.parse(await opts.model.call(DiagnosisSchema, DIAGNOSIS_PROMPT, JSON.stringify(conclusionInput), "generation"));
    opts.abortSignal?.throwIfAborted();
    const issues = checkDiagnosis(diagnosis, state.evidence);
    if (!issues.length) return { ...state, diagnosis, corrected: false };
    rejection = new DiagnosisValidationError(diagnosis, issues);
    rejected = diagnosis;
  } catch (error) {
    if (!(error instanceof AnswerFormatError) || !opts.repairInvalid) throw error;
    rejection = new DiagnosisValidationError(null, error.issues.map(issue => ({ ...issue, category: "invalid_format" })));
    rejected = error.answer;
  }
  if (!opts.repairInvalid) throw rejection;
  let repaired: Diagnosis;
  try {
    repaired = DiagnosisSchema.parse(await opts.model.call(DiagnosisSchema, REPAIR_PROMPT,
      JSON.stringify({ ...conclusionInput, rejected_diagnosis: rejected, validation_errors: rejection.issues }), "generation"));
  } catch {
    opts.abortSignal?.throwIfAborted();
    throw rejection;
  }
  opts.abortSignal?.throwIfAborted();
  // The correction must pass the same checks; they are never loosened.
  const remaining = checkDiagnosis(repaired, state.evidence);
  if (remaining.length) throw new DiagnosisValidationError(repaired, remaining);
  return { ...state, diagnosis: repaired, corrected: true };
}
