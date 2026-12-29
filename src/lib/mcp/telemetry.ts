// Lightweight audit log for MCP tool calls. Best-effort fire-and-forget — must
// never block the user's response or throw.
//
// What we record:
//   - tool name + ok flag + latency
//   - error message (truncated) on failure
//   - first 200 chars of the input as a redacted preview
//   - result size in bytes (so we can spot abuse / runaway responses)
//
// What we do NOT record:
//   - full input or full output (privacy + storage cost)
//   - bearer tokens or headers
//   - raw client IPs (only a stable keyed digest)

import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { supabaseAdmin } from "../supabase";
import { hasSupabase } from "../db";
import { safeErrorDetail } from "../observability";
import { createDatabaseQuerySignal } from "../databaseDeadline";

export const TELEMETRY_WRITE_TIMEOUT_MS = 3_000;

type LogPayload = {
  tool_name: string;
  ok: boolean;
  latency_ms: number;
  error?: string;
  client_ip?: string;
  input_summary?: string;
  result_size_bytes?: number;
};

const requestStorage = new AsyncLocalStorage<{ ip: string | null; writes: Promise<void>[] }>();

/** Log writes started inside `fn` are added to `writes`, so the route can keep the process alive until they finish. */
export function withClientIp<T>(ip: string | null, fn: () => Promise<T>, writes: Promise<void>[] = []): Promise<T> {
  return requestStorage.run({ ip, writes }, fn);
}

export function getTelemetryClientIp(): string | null {
  return requestStorage.getStore()?.ip ?? null;
}

/** Never delays the tool result. A serverless host freezes the process after the response, which used to lose these rows. */
function logInBackground(payload: LogPayload): void {
  if (!hasSupabase()) return;
  const write = logToolCall(payload);
  requestStorage.getStore()?.writes.push(write);
}

export function telemetryClientKey(clientIp: string | null | undefined): string | null {
  if (!clientIp) return null;
  const key = process.env.MCP_TELEMETRY_SALT
    || process.env.SUPABASE_SERVICE_ROLE_KEY
    || "local-development-only";
  const digest = createHmac("sha256", key).update(clientIp).digest("hex").slice(0, 24);
  return `client_${digest}`;
}

export async function logToolCall(payload: LogPayload): Promise<void> {
  if (!hasSupabase()) return;
  try {
    const sb = supabaseAdmin();
    const query = sb.from("mcp_tool_calls").insert({
      tool_name: payload.tool_name,
      ok: payload.ok,
      latency_ms: payload.latency_ms,
      error: payload.error ? safeErrorDetail(payload.error, 500) : null,
      client_ip: telemetryClientKey(payload.client_ip ?? getTelemetryClientIp()),
      input_summary: payload.input_summary ? safeErrorDetail(payload.input_summary, 200) : null,
      result_size_bytes: payload.result_size_bytes ?? null,
    });
    query.abortSignal(createDatabaseQuerySignal(TELEMETRY_WRITE_TIMEOUT_MS));
    const { error } = await query;
    if (error) throw error;
  } catch (e) {
    console.error("[mcp telemetry] failed:", safeErrorDetail(e));
  }
}

/**
 * Wrap a tool handler so every call is timed + logged.
 * The `summarize` function pulls a 1-line preview from the args (must not throw).
 *
 * Note on typing: `summarize` accepts a partial view of args (any subset of
 * the handler's args), so we type its parameter as `Record<string, unknown>`
 * and cast at the call site. Otherwise TS picks the narrower type for both
 * signatures and the handler loses its declared shape.
 */
export function withTelemetry<TArgs extends object, TResult extends { content: Array<unknown>; isError?: boolean }>(
  toolName: string,
  summarize: (args: Record<string, unknown>) => string,
  handler: (args: TArgs) => Promise<TResult>,
): (args: TArgs) => Promise<TResult> {
  return async (args: TArgs) => {
    const started = Date.now();
    let result: TResult;
    let err: string | undefined;
    try {
      result = await handler(args);
    } catch (e) {
      err = safeErrorDetail(e);
      // Re-throw so the SDK surfaces a proper JSON-RPC error to the caller
      logInBackground({
        tool_name: toolName,
        ok: false,
        latency_ms: Date.now() - started,
        error: err,
        input_summary: safeSummarize(summarize, args),
      });
      throw e;
    }
    const ok = !result.isError;
    const resultSize = estimateSize(result);
    logInBackground({
      tool_name: toolName,
      ok,
      latency_ms: Date.now() - started,
      error: ok ? undefined : firstTextContent(result),
      input_summary: safeSummarize(summarize, args),
      result_size_bytes: resultSize,
    });
    return result;
  };
}

function safeSummarize(fn: (a: Record<string, unknown>) => string, args: object): string {
  try { return fn(args as Record<string, unknown>); } catch { return ""; }
}

function firstTextContent(result: { content: Array<unknown> }): string | undefined {
  const first = result.content[0] as { type?: string; text?: string } | undefined;
  return first?.text;
}

function estimateSize(result: { content: Array<unknown> }): number {
  try { return new TextEncoder().encode(JSON.stringify(result)).byteLength; } catch { return 0; }
}
