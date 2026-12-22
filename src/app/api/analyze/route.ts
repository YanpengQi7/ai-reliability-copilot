import { NextRequest } from "next/server";
import { streamObject } from "ai";
import { z } from "zod";
import { AnalysisSchema } from "@/lib/schema";
import { analysisModel, analysisModelSpec, modelConfigProblem, modelName } from "@/lib/ai";
import { getSystemPrompt, buildUserPrompt, DEFAULT_PROMPT_VERSION, type PromptVersion } from "@/lib/prompts";
import { rateLimit, clientKey, withRateLimitHeaders } from "@/lib/rateLimit";
import { retrieveContext, formatChunksForPrompt } from "@/lib/kb";
import { normalizeUsage, calcCost } from "@/lib/cost";
import { usageTrailer } from "@/lib/streamUsage";
import { requestHasIncidentDataAccess } from "@/lib/incidentAccess";
import { apiError } from "@/lib/http";
import { INPUT_LIMITS, readJsonBody, redactSensitiveValue } from "@/lib/requestSafety";
import { createRequestContext, safeErrorDetail } from "@/lib/observability";
import { providerErrorResponse } from "@/lib/providerError";
import { classifyProviderDeadlineFailure, createProviderDeadline, PROVIDER_TIMEOUT_MS } from "@/lib/providerDeadline";

export const runtime = "nodejs";
export const maxDuration = 300;

const InputSchema = z.object({
  title: z.string().max(INPUT_LIMITS.shortText).optional(),
  service: z.string().max(INPUT_LIMITS.shortText).optional(),
  symptoms: z.string().max(INPUT_LIMITS.shortText).optional(),
  raw_context: z.string().min(20, "raw_context too short — paste real incident details").max(INPUT_LIMITS.rawContext),
  prompt_version: z.enum(["v1", "v2", "v3"]).optional(),
  output_language: z.enum(["en", "zh"]).optional(),
});

export async function POST(req: NextRequest) {
  const ctx = createRequestContext(req, "analyze");
  const spec = analysisModelSpec();
  const configProblem = modelConfigProblem(spec);
  if (configProblem) {
    return ctx.response(apiError(503, configProblem.code, configProblem.message, { requestId: ctx.requestId }));
  }
  const rl = await rateLimit(clientKey(req), { abortSignal: req.signal });
  if (!rl.allowed) {
    return ctx.response(withRateLimitHeaders(apiError(429, "RATE_LIMITED", `Demo limit: 5 requests/min. Retry in ${rl.retryAfterSec}s.`, { requestId: ctx.requestId }), rl));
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

  const version: PromptVersion = input.prompt_version ?? DEFAULT_PROMPT_VERSION;

  // RAG: retrieve relevant internal docs based on what the user typed.
  // Best-effort — if KB is empty or retrieval fails, we still produce a response.
  const deadline = createProviderDeadline(req.signal);
  const queryText = [input.title, input.service, input.symptoms, input.raw_context].filter(Boolean).join(" ").slice(0, 4000);
  let internal_context = "";
  try {
    const retrieved = requestHasIncidentDataAccess(req)
      ? await retrieveContext(queryText, { limit: 5, abortSignal: deadline.signal })
      : { chunks: [] };
    internal_context = formatChunksForPrompt(retrieved.chunks);
  } catch (err) {
    const failure = classifyProviderDeadlineFailure(req.signal, deadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "analysis_retrieval_aborted");
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Analysis was cancelled.", { requestId: ctx.requestId }));
    }
    if (failure === "timed_out") {
      ctx.log("error", "analysis_retrieval_timed_out", { timeout_ms: PROVIDER_TIMEOUT_MS });
      return ctx.response(apiError(504, "ANALYSIS_TIMEOUT", `Analysis timed out after ${PROVIDER_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    ctx.log("warn", "analysis_retrieval_failed", { error: safeErrorDetail(err) });
  }

  const result = streamObject({
    model: analysisModel(spec),
    schema: AnalysisSchema,
    system: getSystemPrompt(version),
    prompt: buildUserPrompt({ ...input, language: input.output_language ?? "en", internal_context }),
    temperature: 0.2,
    abortSignal: deadline.signal,
    onError: ({ error }) => ctx.log("error", "analysis_provider_failed", { error: safeErrorDetail(error) }),
  });

  // The SDK's textStream drops provider errors and leaves `usage` pending, so
  // read fullStream. Wait for the first text before answering: until then a
  // failure can still be returned as a normal error response.
  const parts = result.fullStream[Symbol.asyncIterator]();
  async function nextText(): Promise<string | null> {
    for (;;) {
      const { done, value } = await parts.next();
      if (done) return null;
      if (value.type === "error") throw value.error;
      if (value.type === "text-delta") return value.textDelta;
    }
  }
  let first: string | null;
  try {
    first = await nextText();
    if (first === null) await result.object; // rejects with the reason there is no answer
  } catch (err) {
    const failure = classifyProviderDeadlineFailure(req.signal, deadline);
    if (failure === "request_aborted") {
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Analysis was cancelled.", { requestId: ctx.requestId }));
    }
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "ANALYSIS_TIMEOUT", `Analysis timed out after ${PROVIDER_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(providerErrorResponse(err, { status: 502, code: "LLM_ERROR", message: "Analysis provider failed. Please try again." }, ctx.requestId));
  }

  // Stream the object JSON, then append a usage TRAILER once the stream ends
  // (usage is only known at that point — too late for a response header). The
  // client's usage-capturing fetch strips the trailer before useObject parses
  // the JSON, then forwards the captured usage to /api/incidents/save. See
  // src/lib/streamUsage.ts for the wire format.
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (let text = first; text !== null; text = await nextText()) {
          controller.enqueue(encoder.encode(text));
        }
        const usage = await result.usage;
        const { tokens_in, tokens_out } = normalizeUsage(usage);
        const cost_usd = calcCost(modelName(spec), tokens_in, tokens_out);
        controller.enqueue(encoder.encode(usageTrailer({ tokens_in, tokens_out, cost_usd })));
        controller.close();
      } catch (err) {
        const failure = classifyProviderDeadlineFailure(req.signal, deadline);
        if (failure === "request_aborted") {
          ctx.log("warn", "analysis_request_aborted");
        } else if (failure === "timed_out") {
          ctx.log("error", "analysis_provider_timed_out", { timeout_ms: PROVIDER_TIMEOUT_MS });
        }
        controller.error(err);
      }
    },
  });

  return ctx.response(new Response(stream, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  }), { prompt_version: version, output_language: input.output_language ?? "en" });
}
