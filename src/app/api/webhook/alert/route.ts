// Webhook receiver: Datadog / PagerDuty / Sentry → automatic incident + analysis.
//
// Set up in the alerter:
//   Datadog:    integrations → webhooks → URL: https://<your-app>/api/webhook/alert
//               Custom payload: ship raw alert JSON (any fields they support)
//   PagerDuty:  extensions → webhook v3 → URL above
//   Sentry:     integrations → webhooks → URL above (issue alerts)
//
// Auth (optional, env-gated):
//   WEBHOOK_SECRET set → require Authorization: Bearer <token> or
//                        X-Webhook-Secret. Query tokens require an explicit
//                        legacy opt-in because URLs are commonly logged.
//   unset → public (don't do this on prod)
//
// Response pattern (fast ACK):
//   We persist the incident row + parsed context immediately (~50ms),
//   respond 202 with the incident URL, then run the LLM analysis in the
//   background via `after()`. The alerter sees a quick green check; the
//   analysis appears at the URL within ~15s.
//
// Follow-ups (recoveries, acknowledgements, repeats) of an alert that was
// already sent are answered with 200 { status: "ignored" }: they would open a
// second incident and pay for an analysis of a problem that is known or over.
// Send X-Copilot-Force: true to analyze one anyway, as the CLI does.

import { NextResponse, after } from "next/server";
import { generateAnalysis } from "@/lib/generateAnalysis";
import { analysisModelSpec, modelConfigProblem, modelName } from "@/lib/ai";
import { getSystemPrompt, buildUserPrompt, DEFAULT_PROMPT_VERSION } from "@/lib/prompts";
import { supabaseAdmin } from "@/lib/supabase";
import { hasSupabase } from "@/lib/db";
import { tryParseAlert, type ParsedAlert } from "@/lib/alertParsers";
import { embed, embeddingForDatabase, buildSignature } from "@/lib/embeddings";
import { retrieveContext, formatChunksForPrompt, recordRetrievedChunks } from "@/lib/kb";
import { rateLimit, clientKey, withRateLimitHeaders } from "@/lib/rateLimit";
import { apiError } from "@/lib/http";
import { INPUT_LIMITS, machineEndpointNeedsSecret, readTextBody, redactSensitiveValue } from "@/lib/requestSafety";
import { createRequestContext, safeErrorDetail } from "@/lib/observability";
import { bearerToken, secureTokenEqual } from "@/lib/serverAuth";
import { classifyProviderFailure } from "@/lib/providerError";
import { createProviderDeadline, PROVIDER_TIMEOUT_MS } from "@/lib/providerDeadline";
import { buildAnalysisRecord } from "@/lib/analysisRecord";
import { buildIncidentRecord } from "@/lib/incidentRecord";
import { resolveAppBaseUrl } from "@/lib/appUrl";
import { classifyDatabaseDeadlineFailure, createDatabaseDeadline, DATABASE_QUERY_TIMEOUT_MS } from "@/lib/databaseDeadline";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const RATE_LIMIT = 60;

function checkAuth(req: Request): boolean {
  const required = process.env.WEBHOOK_SECRET;
  if (!required) return true;
  const fromHeader = bearerToken(req) ?? req.headers.get("x-webhook-secret");
  if (secureTokenEqual(fromHeader, required)) return true;
  if (process.env.ALLOW_LEGACY_QUERY_SECRET !== "true") return false;
  return secureTokenEqual(new URL(req.url).searchParams.get("secret"), required);
}

const CUT_NOTICE = "\n… [cut: the payload was longer than an analysis can use]";

/** Redact before cutting: half a credential no longer matches its pattern. */
function limitAlert(alert: ParsedAlert): ParsedAlert {
  const safe = redactSensitiveValue(alert);
  const short = (value: unknown) => typeof value === "string" ? value.slice(0, INPUT_LIMITS.shortText) : undefined;
  const raw_context = safe.raw_context.length <= INPUT_LIMITS.rawContext ? safe.raw_context
    : safe.raw_context.slice(0, INPUT_LIMITS.rawContext - CUT_NOTICE.length) + CUT_NOTICE;
  return { ...safe, title: short(safe.title), service: short(safe.service), symptoms: short(safe.symptoms), raw_context };
}

export async function POST(req: Request) {
  const ctx = createRequestContext(req, "webhook_alert");
  if (machineEndpointNeedsSecret(process.env.WEBHOOK_SECRET)) {
    return ctx.response(apiError(503, "AUTH_NOT_CONFIGURED", "WEBHOOK_SECRET is required in production.", { requestId: ctx.requestId }));
  }
  if (!checkAuth(req)) {
    return ctx.response(apiError(401, "UNAUTHORIZED", "Missing or wrong secret", { requestId: ctx.requestId }));
  }
  const rl = await rateLimit(clientKey(req), { max: RATE_LIMIT, namespace: "webhook", abortSignal: req.signal });
  if (!rl.allowed) {
    return ctx.response(withRateLimitHeaders(apiError(429, "RATE_LIMITED", `Retry in ${rl.retryAfterSec}s`, { requestId: ctx.requestId }), rl));
  }
  if (!hasSupabase()) {
    return ctx.response(apiError(503, "DB_UNCONFIGURED", "Supabase env missing", { requestId: ctx.requestId }));
  }
  const spec = analysisModelSpec();
  const configProblem = modelConfigProblem(spec);
  if (configProblem) {
    return ctx.response(apiError(503, configProblem.code, configProblem.message, { requestId: ctx.requestId }));
  }
  const bodyResult = await readTextBody(req, INPUT_LIMITS.webhookBytes);
  if (!bodyResult.ok) {
    return ctx.response(apiError(413, "PAYLOAD_TOO_LARGE", "Webhook payload is too large.", { requestId: ctx.requestId }));
  }
  const bodyText = bodyResult.value;
  if (bodyText.length < 5) {
    return ctx.response(apiError(400, "EMPTY_BODY", "Webhook body empty", { requestId: ctx.requestId }));
  }

  const parsed = limitAlert(tryParseAlert(bodyText) ?? { source: "raw", raw_context: bodyText });
  if (parsed.follow_up && req.headers.get("x-copilot-force") !== "true") {
    return ctx.response(NextResponse.json({
      status: "ignored",
      source: parsed.source,
      event: parsed.follow_up,
      message: "This reports progress on an alert that was already sent, so no new analysis was started.",
    }), { source: parsed.source, follow_up: parsed.follow_up });
  }

  const sb = supabaseAdmin();

  // 1. Insert the incident IMMEDIATELY so the webhook caller gets a fast ACK
  const incidentDeadline = createDatabaseDeadline(req.signal);
  const { data: inc, error: e1 } = await sb
    .from("incidents")
    .insert(buildIncidentRecord({
      title: parsed.title ? `[${parsed.source}] ${parsed.title}` : `[${parsed.source}] webhook`,
      service: parsed.service,
      symptoms: parsed.symptoms,
      rawContext: parsed.raw_context,
    }))
    .select("id")
    .abortSignal(incidentDeadline.signal)
    .single();
  if (e1 || !inc) {
    const failure = classifyDatabaseDeadlineFailure(req.signal, incidentDeadline);
    if (failure === "request_aborted") {
      ctx.log("warn", "webhook_incident_write_aborted");
      return ctx.response(apiError(499, "REQUEST_ABORTED", "Webhook persistence was cancelled.", { requestId: ctx.requestId }));
    }
    ctx.log("error", "webhook_incident_insert_failed", {
      error: safeErrorDetail(e1 ?? new Error("Incident insert returned no row.")),
    });
    if (failure === "timed_out") {
      return ctx.response(apiError(504, "DB_TIMEOUT", `Webhook persistence timed out after ${DATABASE_QUERY_TIMEOUT_MS / 1000}s.`, { requestId: ctx.requestId }));
    }
    return ctx.response(apiError(500, "DB_ERROR", "Could not record the incident.", { requestId: ctx.requestId }));
  }

  const base = resolveAppBaseUrl(req.url);
  const url = `${base}/incidents/${inc.id}`;

  // 2. Schedule analysis to run AFTER the response is sent
  after(async () => {
    const deadline = createProviderDeadline();
    try {
      const queryText = [parsed.title, parsed.service, parsed.symptoms, parsed.raw_context]
        .filter(Boolean).join(" ").slice(0, 4000);
      const retrieved = await retrieveContext(queryText, { limit: 5, abortSignal: deadline.signal });
      const internal_context = formatChunksForPrompt(retrieved.chunks);

      const started = Date.now();
      const { analysis, attempts, usage } = await generateAnalysis({
        spec,
        system: getSystemPrompt(DEFAULT_PROMPT_VERSION),
        prompt: buildUserPrompt({
          service: parsed.service,
          symptoms: parsed.symptoms,
          raw_context: parsed.raw_context,
          language: "en",
          internal_context,
        }),
        abortSignal: deadline.signal,
      });
      const latency_ms = Date.now() - started;

      const analysisDeadline = createDatabaseDeadline();
      const { data: anaRow, error: e2 } = await sb.from("analyses").insert(
        buildAnalysisRecord({
          incidentId: inc.id,
          analysis,
          model: modelName(spec),
          promptVersion: DEFAULT_PROMPT_VERSION,
          outputLanguage: "en",
          latencyMs: latency_ms,
          usage,
        }),
      ).select("id").abortSignal(analysisDeadline.signal).single();
      if (e2 || !anaRow) {
        const analysisError = e2 ?? new Error("Analysis insert returned no row.");
        ctx.log("error", "webhook_analysis_insert_failed", {
          incident_id: inc.id,
          error: safeErrorDetail(analysisError),
        });
        throw analysisError;
      }
      // The analysis is readable from here on. Search data and the audit trail
      // are best-effort, and must not delay it or turn it into a failure.
      const recordAudit = async () => {
        const auditDeadline = createDatabaseDeadline();
        await recordRetrievedChunks(anaRow.id, retrieved.chunks, { abortSignal: auditDeadline.signal });
      };
      const recordSignature = async () => {
        const signature = buildSignature({
          title: parsed.title,
          service: parsed.service,
          symptoms: parsed.symptoms,
          summary: analysis.summary,
          severity: analysis.severity,
        });
        const embedding = await embed(signature, deadline.signal);
        const signatureDeadline = createDatabaseDeadline();
        const { error: signatureError } = await sb.from("incidents").update({
          signature,
          embedding: embeddingForDatabase(embedding),
        }).eq("id", inc.id).abortSignal(signatureDeadline.signal);
        if (signatureError) throw signatureError;
      };
      await Promise.all([
        recordAudit().catch((auditError) => ctx.log("warn", "webhook_kb_audit_write_failed", {
          error: safeErrorDetail(auditError),
          analysis_id: anaRow.id,
          incident_id: inc.id,
        })),
        recordSignature().catch((signatureError) => ctx.log("warn", "webhook_signature_update_failed", {
          error: safeErrorDetail(signatureError),
          incident_id: inc.id,
        })),
      ]);
      ctx.log("info", "webhook_analysis_completed", {
        incident_id: inc.id,
        analysis_id: anaRow.id,
        latency_ms,
        attempts,
        tokens_in: usage.tokens_in,
        tokens_out: usage.tokens_out,
      });
    } catch (err) {
      ctx.log("error", "webhook_background_failed", {
        incident_id: inc.id,
        error: safeErrorDetail(err),
        timed_out: deadline.timeoutSignal.aborted,
        ...(deadline.timeoutSignal.aborted ? { timeout_ms: PROVIDER_TIMEOUT_MS } : {}),
      });
      // Don't lose the failure — log it on the incident itself so /incidents/[id] shows it
      try {
        const failureWriteDeadline = createDatabaseDeadline();
        const { error: failureWriteError } = await sb.from("analyses").insert({
          incident_id: inc.id,
          model: modelName(spec),
          prompt_version: DEFAULT_PROMPT_VERSION,
          output_language: "en",
          summary: `Background analysis failed. ${classifyProviderFailure(err)?.message ?? ""} Request ID: ${ctx.requestId}`.replace("  ", " "),
          severity: null, // unknown: a failed analysis must not look like a minor incident
          root_causes: [],
          investigation_checklist: [],
          mitigation_plan: [],
          customer_impact: "n/a",
          postmortem_draft: "n/a",
          follow_ups: [],
        }).abortSignal(failureWriteDeadline.signal);
        if (failureWriteError) throw failureWriteError;
      } catch (failureWriteError) {
        ctx.log("error", "webhook_failure_record_failed", {
          error: safeErrorDetail(failureWriteError),
          incident_id: inc.id,
        });
      }
    }
  });

  return ctx.response(
    NextResponse.json({
      status: "accepted",
      source: parsed.source,
      incident_id: inc.id,
      url,
      message: "Incident recorded. Analysis will appear at url within ~15s.",
    }, { status: 202 }),
    { source: parsed.source, incident_id: inc.id },
  );
}
