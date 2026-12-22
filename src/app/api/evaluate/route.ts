import { NextResponse } from "next/server";
import { z } from "zod";
import { judge } from "@/lib/eval/judge";
import { RUBRIC_VERSION, overallScore } from "@/lib/eval/rubric";
import { supabaseAdmin } from "@/lib/supabase";
import { getAnalysis, hasSupabase } from "@/lib/db";
import { analysisModel, judgeModelSpec, modelConfigProblem, modelName } from "@/lib/ai";
import { SCENARIOS } from "@/lib/scenarios";
import { apiError } from "@/lib/http";
import { rateLimit, clientKey, withRateLimitHeaders } from "@/lib/rateLimit";
import { createRequestContext, safeErrorDetail } from "@/lib/observability";
import { requestHasIncidentDataAccess } from "@/lib/incidentAccess";
import { INPUT_LIMITS, readJsonBody } from "@/lib/requestSafety";
import { providerErrorResponse } from "@/lib/providerError";
import { classifyProviderDeadlineFailure, createProviderDeadline, PROVIDER_TIMEOUT_MS } from "@/lib/providerDeadline";
import { classifyDatabaseDeadlineFailure, createDatabaseDeadline, DATABASE_QUERY_TIMEOUT_MS } from "@/lib/databaseDeadline";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.object({
  analysis_id: z.string().uuid(),
  scenario_slug: z.string().optional(),
});

export async function POST(req: Request) {
  const ctx = createRequestContext(req, "evaluate_analysis");
  if (!requestHasIncidentDataAccess(req)) {
    return ctx.response(apiError(403, "INCIDENT_DATA_PRIVATE", "Persisted incident data is private on this deployment.", { requestId: ctx.requestId }));
  }
  const judgeSpec = judgeModelSpec();
  const configProblem = modelConfigProblem(judgeSpec);
  if (configProblem) {
    return ctx.response(apiError(503, configProblem.code, configProblem.message, { requestId: ctx.requestId }));
  }
  if (!hasSupabase()) {
    return ctx.response(apiError(503, "DB_UNCONFIGURED", "Supabase not configured", { requestId: ctx.requestId }));
  }
  const rl = await rateLimit(clientKey(req), { max: 3, namespace: "evaluate", abortSignal: req.signal });
  if (!rl.allowed) {
    return ctx.response(withRateLimitHeaders(apiError(429, "RATE_LIMITED", `Retry in ${rl.retryAfterSec}s.`, { requestId: ctx.requestId }), rl));
  }
  const bodyResult = await readJsonBody(req, INPUT_LIMITS.smallJson);
  if (!bodyResult.ok && bodyResult.error === "payload_too_large") {
    return ctx.response(apiError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.", { requestId: ctx.requestId }));
  }
  if (!bodyResult.ok) {
    return ctx.response(apiError(400, "INVALID_JSON", "Body must be JSON", { requestId: ctx.requestId }));
  }
  const parsed = Body.safeParse(bodyResult.value);
  if (!parsed.success) {
    const message = parsed.error.issues.map((issue) => issue.message).join("; ");
    return ctx.response(apiError(400, "VALIDATION_ERROR", message, { requestId: ctx.requestId }));
  }
  const { analysis_id, scenario_slug } = parsed.data;
  const sb = supabaseAdmin();
  const readDeadline = createDatabaseDeadline(req.signal);
  let a: Awaited<ReturnType<typeof getAnalysis>>;
  try {
    a = await getAnalysis(analysis_id, { abortSignal: readDeadline.signal });
  } catch (error) {
    const failure = classifyDatabaseDeadlineFailure(req.signal, readDeadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "evaluation_analysis_query_aborted", { analysis_id });
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Analysis query was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "evaluation_analysis_query_failed", { error: safeErrorDetail(error), analysis_id });
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "DB_TIMEOUT", `Analysis query timed out after ${DATABASE_QUERY_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(apiError(500, "DB_ERROR", "Could not load the analysis.", { requestId: ctx.requestId }));
  }
  if (!a) {
    return ctx.response(apiError(404, "NOT_FOUND", "analysis not found", { requestId: ctx.requestId }));
  }

  const scenario = scenario_slug ? SCENARIOS.find((s) => s.slug === scenario_slug) : undefined;
  const deadline = createProviderDeadline(req.signal);

  let scores: Awaited<ReturnType<typeof judge>>;
  try {
    scores = await judge({
      analysis: {
        summary: a.summary ?? "",
        severity: (a.severity ?? "SEV3") as "SEV1" | "SEV2" | "SEV3",
        severity_reasoning: a.severity_reasoning ?? "",
        root_causes: (a.root_causes as never) ?? [],
        investigation_checklist: (a.investigation_checklist as never) ?? [],
        mitigation_plan: (a.mitigation_plan as never) ?? [],
        customer_impact: a.customer_impact ?? "",
        postmortem_draft: a.postmortem_draft ?? "",
        follow_ups: (a.follow_ups as never) ?? [],
      },
      scenario,
    }, analysisModel(judgeSpec), { abortSignal: deadline.signal });
  } catch (err) {
    const failure = classifyProviderDeadlineFailure(req.signal, deadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "evaluation_request_aborted", { analysis_id });
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Evaluation was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "evaluation_provider_failed", { error: safeErrorDetail(err), analysis_id });
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "EVALUATION_TIMEOUT", `Evaluation timed out after ${PROVIDER_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(providerErrorResponse(err, { status: 502, code: "JUDGE_ERROR", message: "Evaluation provider failed. Please try again." }, ctx.requestId));
  }

  const overall = overallScore(scores);
  const writeDeadline = createDatabaseDeadline(req.signal);
  const { data: row, error: e1 } = await sb
    .from("evaluations")
    .insert({
      analysis_id,
      rubric_version: RUBRIC_VERSION,
      scores,
      overall,
      judge_model: modelName(judgeSpec),
      judge_notes: scores.overall_notes,
    })
    .select("id")
    .abortSignal(writeDeadline.signal)
    .single();
  if (e1 || !row) {
    const failure = classifyDatabaseDeadlineFailure(req.signal, writeDeadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "evaluation_write_aborted", { analysis_id });
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Evaluation save was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "evaluation_insert_failed", {
      error: safeErrorDetail(e1 ?? new Error("Evaluation insert returned no row.")),
      analysis_id,
    });
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "DB_TIMEOUT", `Evaluation save timed out after ${DATABASE_QUERY_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(apiError(500, "DB_ERROR", "Could not save the evaluation.", { requestId: ctx.requestId }));
  }
  return ctx.response(NextResponse.json({ evaluation_id: row.id, overall, scores }), {
    analysis_id,
    evaluation_id: row.id,
    overall,
  });
}
