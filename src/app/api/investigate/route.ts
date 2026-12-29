import { NextRequest } from "next/server";
import { z } from "zod";
import { modelConfigProblem } from "@/lib/ai";
import { investigate } from "@/lib/agent/investigate";
import type { TelemetrySkipReason } from "@/lib/agent/types";
import { rateLimit, clientKey, withRateLimitHeaders } from "@/lib/rateLimit";
import { requestHasIncidentDataAccess } from "@/lib/incidentAccess";
import { loadTelemetryConfig, telemetryConfigured, TelemetryConfigError } from "@/lib/telemetry/config";
import { LiveTelemetryAdapter } from "@/lib/telemetry/liveAdapter";
import { apiError } from "@/lib/http";
import { INPUT_LIMITS, readJsonBody, redactSensitiveValue } from "@/lib/requestSafety";
import { createRequestContext, safeErrorDetail } from "@/lib/observability";
import { providerErrorResponse } from "@/lib/providerError";
import { classifyProviderDeadlineFailure, createProviderDeadline } from "@/lib/providerDeadline";

export const runtime = "nodejs";
export const maxDuration = 300;

const INVESTIGATION_TIMEOUT_MS = 240_000;

// Agentic investigation endpoint. Unlike /api/analyze (single streamed call),
// this runs the hand-written tool-use loop and returns the full result —
// analysis + the investigation trace + usage — as one JSON payload. No DB
// writes (pure inference, same separation-of-concerns as /api/analyze).
const InputSchema = z.object({
  title: z.string().max(INPUT_LIMITS.shortText).optional(),
  service: z.string().max(INPUT_LIMITS.shortText).optional(),
  symptoms: z.string().max(INPUT_LIMITS.shortText).optional(),
  raw_context: z.string().min(20, "raw_context too short — paste real incident details").max(INPUT_LIMITS.rawContext).optional(),
  scenario_slug: z.string().max(INPUT_LIMITS.shortText).optional(),
  output_language: z.enum(["en", "zh"]).optional(),
  max_steps: z.number().int().min(1).max(12).optional(),
}).refine((d) => d.raw_context || d.scenario_slug, {
  message: "Provide either raw_context or scenario_slug",
});

export async function POST(req: NextRequest) {
  const ctx = createRequestContext(req, "investigate");
  const configProblem = modelConfigProblem();
  if (configProblem) {
    return ctx.response(apiError(503, configProblem.code, configProblem.message, { requestId: ctx.requestId }));
  }
  // Agentic runs make several model calls — keep the demo limit tight.
  const rl = await rateLimit(clientKey(req), { max: 3, windowMs: 60_000, namespace: "investigate", abortSignal: req.signal });
  if (!rl.allowed) {
    return ctx.response(withRateLimitHeaders(apiError(429, "RATE_LIMITED", `Demo limit: 3 investigations/min. Retry in ${rl.retryAfterSec}s.`, { requestId: ctx.requestId }), rl));
  }
  const bodyResult = await readJsonBody(req, INPUT_LIMITS.analysisRequestBytes);
  if (!bodyResult.ok && bodyResult.error === "payload_too_large") {
    return ctx.response(apiError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.", { requestId: ctx.requestId }));
  }
  if (!bodyResult.ok) {
    return ctx.response(apiError(400, "INVALID_JSON", "Body must be JSON", { requestId: ctx.requestId }));
  }
  const parsed = InputSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    const message = parsed.error.issues.map((issue) => issue.message).join("; ");
    return ctx.response(apiError(400, "VALIDATION_ERROR", message, { requestId: ctx.requestId }));
  }
  const input = redactSensitiveValue(parsed.data);
  const deadline = createProviderDeadline(req.signal, INVESTIGATION_TIMEOUT_MS);

  try {
    const allowInternalKb = requestHasIncidentDataAccess(req);
    // Live telemetry is private data: only authorized callers investigating a
    // named service may read it. Sample scenarios always use their fixtures.
    // The result says why a configured source was not read, and nothing more about it.
    const live = !input.scenario_slug && telemetryConfigured();
    const skipped: TelemetrySkipReason | undefined = !live ? undefined
      : !allowInternalKb ? "access_required" : !input.service?.trim() ? "service_required" : undefined;
    const telemetry = live && !skipped ? loadTelemetryConfig() : null;
    const alertAt = new Date().toISOString();
    const result = await investigate({
      alertAt,
      adapter: telemetry ? new LiveTelemetryAdapter(telemetry, { at: alertAt, allowInternalKb }) : undefined,
      input: {
        title: input.title,
        service: input.service?.trim(),
        symptoms: input.symptoms,
        raw_context: input.raw_context ?? "",
        scenarioSlug: input.scenario_slug,
      },
      language: input.output_language ?? "en",
      maxSteps: input.max_steps,
      abortSignal: deadline.signal,
      allowInternalKb,
    });
    return ctx.response(Response.json(skipped ? { ...result, telemetry_skipped: skipped } : result), {
      ...(skipped ? { telemetry_skipped: skipped } : {}),
      steps: result.steps,
      completed: result.completed,
      validation: result.validation,
      dropped_citations: result.dropped_citations?.length ?? 0,
      model_calls: result.usage.model_calls,
    });
  } catch (err) {
    const detail = safeErrorDetail(err);
    const failure = classifyProviderDeadlineFailure(req.signal, deadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "investigation_request_aborted", { error: detail });
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Investigation was cancelled.", { requestId: ctx.requestId }));
    }
    if (failure === "timed_out") {
      ctx.log("error", "investigation_request_timed_out", {
        timeout_ms: INVESTIGATION_TIMEOUT_MS,
        error: detail,
      });
      return ctx.response(apiError(504, "INVESTIGATION_TIMEOUT", "Investigation timed out. Try fewer steps.", { requestId: ctx.requestId }));
    }
    if (err instanceof TelemetryConfigError) {
      ctx.log("error", "telemetry_misconfigured", { error: detail });
      return ctx.response(apiError(503, "TELEMETRY_MISCONFIGURED", "Live telemetry is misconfigured on the server. Check the server logs.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "investigation_failed", { error: detail });
    return ctx.response(providerErrorResponse(err, { status: 502, code: "INVESTIGATION_FAILED", message: "Investigation failed. Please try again." }, ctx.requestId));
  }
}
