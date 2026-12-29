// Shared types for the agentic investigator.
//
// The investigator is a hand-written tool-use loop (see runtime.ts). These
// types describe the inputs it takes, the trace it emits, and the final result.

import type { InvestigationAnalysis } from "./presentation";
import type { Diagnosis, Decision, DroppedCitation } from "./diagnosis";
import type { OutputLanguage } from "@/lib/prompts";
import type { EvidenceItem } from "./evidence";

// What the agent investigates. Either a curated scenario (tools read its typed
// signals) or a free-form incident (tools fall back to the raw_context only —
// metrics/logs/deploys tools have nothing structured to return, which is itself
// honest signal to the model).
export type InvestigationInput = {
  title?: string;
  service?: string;
  symptoms?: string;
  raw_context: string;
  // When present, tools serve this scenario's structured signals.
  scenarioSlug?: string;
};

// One observation the agent made: the tool it called, what it asked for, and
// what came back (or why it was refused). This is the artifact the trace UI
// renders and the evidence-grounding judge reads.
export type TraceStep = {
  index: number; // 1-based step number in the loop
  tool: string;
  input: Record<string, unknown>;
  // 'ok' = executed; 'refused' = blocked by the control gate;
  // 'error' = handler threw; 'empty' = executed but returned no data.
  status: "ok" | "refused" | "error" | "empty";
  observation: string; // the text the model saw (already budget-trimmed)
  reason?: string; // for refused/error: why
  latency_ms: number;
  evidence?: EvidenceItem[];
};

export type UsageTotals = {
  model_calls: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number | null; // null = no list price for this model
};

export type InvestigationResult = {
  analysis: InvestigationAnalysis;
  diagnosis: Diagnosis;
  decisions: Decision[];
  // Planner citations removed because no such evidence had been read. Absent in runs recorded before v4.
  dropped_citations?: DroppedCitation[];
  engine_version: string;
  trace: TraceStep[];
  usage: UsageTotals;
  steps: number; // model-loop iterations actually run
  // passed = first diagnosis passed the evidence checks; corrected = passed after one correction;
  // withheld = could not be corrected, so diagnosis is a placeholder and only the evidence is returned.
  validation: "passed" | "corrected" | "withheld";
  completed: boolean; // false = hit step cap / budget cap before the model was done
  stop_reason: "single_pass" | "model_done" | "step_cap" | "no_progress" | "budget_cap";
  language: OutputLanguage;
  evidence?: EvidenceItem[];
  // Set by /api/investigate when the server has live telemetry but this run did not read it.
  telemetry_skipped?: TelemetrySkipReason;
};

export const TELEMETRY_SKIP_REASONS = ["access_required", "service_required"] as const;
export type TelemetrySkipReason = (typeof TELEMETRY_SKIP_REASONS)[number];
