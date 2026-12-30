import { NextResponse } from "next/server";
import { generateAnalysis, type GeneratedAnalysis } from "@/lib/generateAnalysis";
import { analysisModelSpec, modelConfigProblem, modelName } from "@/lib/ai";
import { getSystemPrompt, buildUserPrompt } from "@/lib/prompts";
import { SCENARIOS } from "@/lib/scenarios";
import { supabaseAdmin } from "@/lib/supabase";
import { hasSupabase } from "@/lib/db";
import { rateLimit, clientKey, withRateLimitHeaders } from "@/lib/rateLimit";
import { embed, buildSignature } from "@/lib/embeddings";
import { retrieveContext, formatChunksForPrompt, recordRetrievedChunks } from "@/lib/kb";
import { apiError } from "@/lib/http";
import { createRequestContext, safeErrorDetail } from "@/lib/observability";
import { requestHasIncidentDataAccess } from "@/lib/incidentAccess";
import { providerErrorResponse } from "@/lib/providerError";
import { classifyProviderDeadlineFailure, createProviderDeadline, PROVIDER_TIMEOUT_MS } from "@/lib/providerDeadline";
import { buildAnalysisRecord } from "@/lib/analysisRecord";
import { buildIncidentRecord } from "@/lib/incidentRecord";
import { parseAnalysisOptions } from "@/lib/analysisOptions";
import { classifyDatabaseDeadlineFailure, createDatabaseDeadline, DATABASE_QUERY_TIMEOUT_MS } from "@/lib/databaseDeadline";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const ctx = createRequestContext(req, "run_scenario");
  const { slug } = await params;
  // The result can only be read as a saved incident, so do not pay for one the caller may not open.
  if (!requestHasIncidentDataAccess(req)) {
    return ctx.response(apiError(403, "INCIDENT_DATA_PRIVATE", "Scenario runs are saved as incidents, which are private on this deployment. Use /investigate instead.", { requestId: ctx.requestId }));
  }
  const url = new URL(req.url);
  const options = parseAnalysisOptions(url.searchParams);
  if (!options.ok) {
    return ctx.response(apiError(400, "VALIDATION_ERROR", options.message, { requestId: ctx.requestId }));
  }
  const { version, language } = options;
  const spec = analysisModelSpec();
  const configProblem = modelConfigProblem(spec);
  if (configProblem) {
    return ctx.response(apiError(503, configProblem.code, configProblem.message, { requestId: ctx.requestId }));
  }
  if (!hasSupabase()) {
    return ctx.response(apiError(503, "DB_UNCONFIGURED", "Supabase not configured", { requestId: ctx.requestId }));
  }
  const rl = await rateLimit(clientKey(req), { abortSignal: req.signal });
  if (!rl.allowed) {
    return ctx.response(withRateLimitHeaders(apiError(429, "RATE_LIMITED", `Retry in ${rl.retryAfterSec}s`, { requestId: ctx.requestId }), rl));
  }
  const scenario = SCENARIOS.find((s) => s.slug === slug);
  if (!scenario) {
    return ctx.response(apiError(404, "NOT_FOUND", "scenario not found", { requestId: ctx.requestId }));
  }

  const started = Date.now();
  const deadline = createProviderDeadline(req.signal);
  const queryText = [scenario.title, scenario.service, scenario.symptoms, scenario.context].filter(Boolean).join(" ").slice(0, 4000);
  let retrieved: Awaited<ReturnType<typeof retrieveContext>>;
  let generated: GeneratedAnalysis;
  try {
    retrieved = await retrieveContext(queryText, { limit: 5, abortSignal: deadline.signal });
    const internal_context = formatChunksForPrompt(retrieved.chunks);
    generated = await generateAnalysis({
      spec,
      system: getSystemPrompt(version),
      prompt: buildUserPrompt({
        service: scenario.service,
        symptoms: scenario.symptoms,
        raw_context: scenario.context,
        language,
        internal_context,
      }),
      abortSignal: deadline.signal,
    });
  } catch (err) {
    const failure = classifyProviderDeadlineFailure(req.signal, deadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "scenario_request_aborted", { scenario_slug: slug });
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Scenario analysis was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "scenario_provider_failed", { error: safeErrorDetail(err), scenario_slug: slug });
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "ANALYSIS_TIMEOUT", `Analysis timed out after ${PROVIDER_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(providerErrorResponse(err, { status: 502, code: "LLM_ERROR", message: "Analysis provider failed. Please try again." }, ctx.requestId));
  }
  const latency = Date.now() - started;

  const sb = supabaseAdmin();
  const signature = buildSignature({
    title: scenario.title,
    service: scenario.service,
    symptoms: scenario.symptoms,
    summary: generated.analysis.summary,
    severity: generated.analysis.severity,
  });
  const embedding = await embed(signature, deadline.signal);
  const incidentDeadline = createDatabaseDeadline(req.signal);
  const { data: inc, error: e1 } = await sb
    .from("incidents")
    .insert(buildIncidentRecord({
      title: `[Scenario] ${scenario.title}`,
      service: scenario.service,
      symptoms: scenario.symptoms,
      rawContext: scenario.context,
      signature,
      embedding,
    }))
    .select("id")
    .abortSignal(incidentDeadline.signal)
    .single();
  if (e1 || !inc) {
    const failure = classifyDatabaseDeadlineFailure(req.signal, incidentDeadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "scenario_incident_write_aborted", { scenario_slug: slug });
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Scenario save was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "scenario_incident_insert_failed", {
      error: safeErrorDetail(e1 ?? new Error("Incident insert returned no row.")),
      scenario_slug: slug,
    });
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "DB_TIMEOUT", `Scenario save timed out after ${DATABASE_QUERY_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(apiError(500, "DB_ERROR", "Could not save the scenario run.", { requestId: ctx.requestId }));
  }

  const analysisDeadline = createDatabaseDeadline(req.signal);
  const { data: anaRow, error: e2 } = await sb.from("analyses").insert(
    buildAnalysisRecord({
      incidentId: inc.id,
      analysis: generated.analysis,
      model: modelName(spec),
      promptVersion: version,
      outputLanguage: language,
      latencyMs: latency,
      usage: generated.usage,
    }),
  ).select("id").abortSignal(analysisDeadline.signal).single();
  if (e2 || !anaRow) {
    const cleanupDeadline = createDatabaseDeadline();
    const { error: cleanupError } = await sb
      .from("incidents")
      .delete()
      .eq("id", inc.id)
      .abortSignal(cleanupDeadline.signal);
    const fields = {
      error: safeErrorDetail(e2 ?? new Error("Analysis insert returned no row.")),
      cleanup_error: cleanupError ? safeErrorDetail(cleanupError) : undefined,
      incident_id: inc.id,
      scenario_slug: slug,
    };
    const failure = classifyDatabaseDeadlineFailure(req.signal, analysisDeadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "scenario_analysis_write_aborted", fields);
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Scenario analysis save was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "scenario_analysis_insert_failed", fields);
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "DB_TIMEOUT", `Scenario analysis save timed out after ${DATABASE_QUERY_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(apiError(500, "DB_ERROR", "Could not save the scenario analysis.", { requestId: ctx.requestId }));
  }
  try {
    const auditDeadline = createDatabaseDeadline(req.signal);
    await recordRetrievedChunks(anaRow.id, retrieved.chunks, { abortSignal: auditDeadline.signal });
  } catch (error) {
    if (!req.signal.aborted) {
      ctx.log("warn", "scenario_kb_audit_write_failed", {
        error: safeErrorDetail(error),
        analysis_id: anaRow.id,
        incident_id: inc.id,
        scenario_slug: slug,
      });
    }
  }

  return ctx.response(NextResponse.json({ incident_id: inc.id, latency_ms: latency }), {
    incident_id: inc.id,
    scenario_slug: slug,
    prompt_version: version,
    output_language: language,
  });
}
