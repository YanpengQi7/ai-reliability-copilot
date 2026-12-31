import type { TelemetrySource } from "./config";
import { redactTelemetry } from "./redact";

const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 4_000_000;
const MAX_DETAIL_CHARS = 300;
// The time that redaction needs can grow with the square of the length: 4 MB kept a process busy for more than a minute.
const MAX_REDACTED_CHARS = 5_000;

/** GET-only client. Error messages name the backend, never its URL, credentials or response body. */
export async function getTelemetry(name: string, source: TelemetrySource, path: string, params: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let body: string;
  try {
    const response = await fetch(`${source.url}${path}?${new URLSearchParams(params)}`, {
      method: "GET",
      // A redirect could forward the query to a host the operator did not configure.
      redirect: "error",
      cache: "no-store",
      headers: { accept: "application/json", ...(source.authorization ? { authorization: source.authorization } : {}), ...(source.orgId ? { "x-scope-orgid": source.orgId } : {}) },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const answer = await readLimited(name, response).catch(() => "");
      throw new TelemetryReadError(`${name} returned HTTP ${response.status}`, backendReason(answer, source));
    }
    body = await readLimited(name, response);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TelemetryReadError) throw error;
    throw timeout.aborted ? new TelemetryReadError(`${name} timed out`) : new TelemetryReadError(`${name} could not be reached`, connectionReason(error));
  }
  try { return JSON.parse(body) as unknown; }
  catch { throw new TelemetryReadError(`${name} returned invalid JSON`); }
}

/** `detail` is what the backend or the network said. It is for the operator's terminal, and must not reach evidence, a model or a web page. */
export class TelemetryReadError extends Error {
  constructor(message: string, readonly detail?: string) { super(message); this.name = "TelemetryReadError"; }
}

/** Called once for each configured query that could not be read. */
export type ReadFailureListener = (query: string, error: unknown) => void;

/** Called when a backend answered a query but warned about the answer. The texts are for the operator only, like TelemetryReadError.detail. */
export type ReadWarningListener = (query: string, warnings: string[]) => void;

/**
 * Warnings of a successful answer: the data can be incomplete or wrong, for example because a Thanos store did not answer.
 * Info annotations are routine hints such as "metric might not be a counter", so they do not count. Prometheus has
 * had a separate list for them since 2.55; Thanos and older versions put them among the warnings.
 */
export function backendWarnings(body: unknown, source: TelemetrySource): string[] {
  const list = (body as { warnings?: unknown } | null)?.warnings;
  if (!Array.isArray(list)) return [];
  return list.filter(w => typeof w !== "string" || !w.startsWith("PromQL info:"))
    .map(w => (typeof w === "string" && operatorText(w, source)) || "warning without a text");
}

/** Prometheus explains an error in JSON, Loki in plain text. A web page explains nothing. */
function backendReason(body: string, source: TelemetrySource): string | undefined {
  let reason = body.trim();
  try { const { error } = JSON.parse(reason) as { error?: unknown }; if (typeof error === "string") reason = error; } catch { /* plain text */ }
  if (!reason || reason.startsWith("<")) return undefined;
  return operatorText(reason, source);
}

function operatorText(text: string, source: TelemetrySource): string {
  let reason = text;
  if (source.authorization) reason = reason.replaceAll(source.authorization.split(/\s+/).at(-1)!, "[REDACTED]");
  reason = redactTelemetry(reason.slice(0, MAX_REDACTED_CHARS)).replace(/\s+/g, " ");
  return reason.length > MAX_DETAIL_CHARS ? `${reason.slice(0, MAX_DETAIL_CHARS)}…` : reason;
}

function connectionReason(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause as { code?: unknown; message?: unknown } | undefined : undefined;
  if (cause?.message === "unexpected redirect") return "it redirects to another address, which is refused. Set the final address, and check whether it needs a login";
  return typeof cause?.code === "string" ? cause.code : undefined;
}

async function readLimited(name: string, response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let size = 0, text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new TelemetryReadError(`${name} response was too large; narrow the query`);
    }
    text += decoder.decode(value, { stream: true });
  }
}
