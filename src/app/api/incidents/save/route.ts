import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AnalysisSchema } from "@/lib/schema";
import { supabaseAdmin } from "@/lib/supabase";
import { hasSupabase } from "@/lib/db";
import { analysisModelSpec, modelName } from "@/lib/ai";
import { DEFAULT_PROMPT_VERSION } from "@/lib/prompts";
import { embed, buildSignature } from "@/lib/embeddings";
import { retrieveContext, recordRetrievedChunks } from "@/lib/kb";
import { apiError } from "@/lib/http";
import { rateLimit, clientKey, withRateLimitHeaders } from "@/lib/rateLimit";
import { INPUT_LIMITS, readJsonBody, redactSensitiveValue } from "@/lib/requestSafety";
import { createRequestContext, safeErrorDetail } from "@/lib/observability";
import { requestHasIncidentDataAccess } from "@/lib/incidentAccess";
import { buildAnalysisRecord } from "@/lib/analysisRecord";
import { buildIncidentRecord } from "@/lib/incidentRecord";
import { classifyDatabaseDeadlineFailure, createDatabaseDeadline, DATABASE_QUERY_TIMEOUT_MS } from "@/lib/databaseDeadline";

export const runtime = "nodejs";

const Body = z.object({
  title: z.string().max(INPUT_LIMITS.shortText).optional(),
  service: z.string().max(INPUT_LIMITS.shortText).optional(),
  symptoms: z.string().max(INPUT_LIMITS.shortText).optional(),
  raw_context: z.string().min(20).max(INPUT_LIMITS.rawContext),
  analysis: AnalysisSchema,
  latency_ms: z.number().optional(),
  prompt_version: z.enum(["v1", "v2", "v3"]).optional(),
  output_language: z.enum(["en", "zh"]).optional(),
  // Token usage captured from the streaming /api/analyze response trailer.
  // Optional — older clients / the CLI/webhook paths may omit it.
  usage: z
    .object({
      tokens_in: z.number().int().nonnegative(),
      tokens_out: z.number().int().nonnegative(),
      cost_usd: z.number().nullable(),
    })
    .optional(),
});

export async function POST(req: NextRequest) {
  const ctx = createRequestContext(req, "save_incident");
  if (!requestHasIncidentDataAccess(req)) {
    return ctx.response(NextResponse.json({
      persisted: false,
      reason: "Incident persistence is disabled on this deployment to protect production data.",
    }));
  }
  if (!hasSupabase()) {
    return ctx.response(apiError(503, "DB_UNCONFIGURED", "Supabase env vars not set", { requestId: ctx.requestId }));
  }
  const rl = await rateLimit(clientKey(req), { max: 10, namespace: "save", abortSignal: req.signal });
  if (!rl.allowed) {
    return ctx.response(withRateLimitHeaders(apiError(429, "RATE_LIMITED", `Retry in ${rl.retryAfterSec}s.`, { requestId: ctx.requestId }), rl));
  }
  const bodyResult = await readJsonBody(req, INPUT_LIMITS.analysisSaveBytes);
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
  const input = redactSensitiveValue(parsed.data);
  const sb = supabaseAdmin();

  // Record which KB chunks the streaming /api/analyze pipeline retrieved.
  // We re-run retrieval with the same query so the junction is consistent
  // — slight cost (1 extra embed call), but the audit trail is now complete.
  // It runs alongside the writes below, so it adds no waiting of its own.
  const queryText = [input.title, input.service, input.symptoms, input.raw_context].filter(Boolean).join(" ").slice(0, 4000);
  const retrieval = retrieveContext(queryText, { limit: 5, abortSignal: createDatabaseDeadline(req.signal).signal })
    .then((result) => ({ chunks: result.chunks }), (error: unknown) => ({ error }));

  // Build similarity-search artifacts. Both are best-effort: a failure here
  // must not block the incident write (analysis succeeded, that's the contract).
  const signature = buildSignature({
    title: input.title,
    service: input.service,
    symptoms: input.symptoms,
    summary: input.analysis.summary,
    severity: input.analysis.severity,
  });
  const embedding = await embed(signature, req.signal); // null when no OPENAI_API_KEY or on failure

  const incidentDeadline = createDatabaseDeadline(req.signal);
  const { data: inc, error: e1 } = await sb
    .from("incidents")
    .insert(buildIncidentRecord({
      title: input.title,
      service: input.service,
      symptoms: input.symptoms,
      rawContext: input.raw_context,
      signature,
      embedding,
    }))
    .select("id")
    .abortSignal(incidentDeadline.signal)
    .single();
  if (e1 || !inc) {
    const failure = classifyDatabaseDeadlineFailure(req.signal, incidentDeadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "incident_write_aborted");
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Incident save was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "incident_insert_failed", {
      error: safeErrorDetail(e1 ?? new Error("Incident insert returned no row.")),
    });
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "DB_TIMEOUT", `Incident save timed out after ${DATABASE_QUERY_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(apiError(500, "DB_ERROR", "Could not save the incident.", { requestId: ctx.requestId }));
  }

  const analysisDeadline = createDatabaseDeadline(req.signal);
  const { data: ana, error: e2 } = await sb
    .from("analyses")
    .insert(buildAnalysisRecord({
      incidentId: inc.id,
      analysis: input.analysis,
      model: modelName(analysisModelSpec()),
      promptVersion: input.prompt_version ?? DEFAULT_PROMPT_VERSION,
      outputLanguage: input.output_language ?? "en",
      latencyMs: input.latency_ms,
      usage: input.usage,
    }))
    .select("id")
    .abortSignal(analysisDeadline.signal)
    .single();
  if (e2 || !ana) {
    // Compensating cleanup must still run after client cancellation, but must
    // not be allowed to hang the route indefinitely.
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
    };
    const failure = classifyDatabaseDeadlineFailure(req.signal, analysisDeadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "analysis_write_aborted", fields);
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Analysis save was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "analysis_insert_failed", fields);
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "DB_TIMEOUT", `Analysis save timed out after ${DATABASE_QUERY_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(apiError(500, "DB_ERROR", "Could not save the analysis.", { requestId: ctx.requestId }));
  }

  try {
    const retrieved = await retrieval;
    if ("error" in retrieved) throw retrieved.error;
    await recordRetrievedChunks(ana.id, retrieved.chunks, { abortSignal: createDatabaseDeadline(req.signal).signal });
  } catch (err) {
    if (!req.signal.aborted) {
      ctx.log("warn", "kb_audit_write_failed", {
        error: safeErrorDetail(err),
        analysis_id: ana.id,
      });
    }
  }

  return ctx.response(NextResponse.json({ persisted: true, incident_id: inc.id, analysis_id: ana.id }), {
    incident_id: inc.id,
    analysis_id: ana.id,
  });
}
