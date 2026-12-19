import type { TelemetrySource } from "./config";

const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 4_000_000;

/** GET-only client. Errors name the backend, never its URL, credentials or response body. */
export async function getTelemetry(name: string, source: TelemetrySource, path: string, params: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let body: string;
  try {
    const response = await fetch(`${source.url}${path}?${new URLSearchParams(params)}`, {
      method: "GET",
      // A redirect could forward the query to a host the operator did not configure.
      redirect: "error",
      cache: "no-store",
      headers: { accept: "application/json", ...(source.authorization ? { authorization: source.authorization } : {}) },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new TelemetryReadError(`${name} returned HTTP ${response.status}`);
    }
    body = await readLimited(name, response);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TelemetryReadError) throw error;
    throw new TelemetryReadError(timeout.aborted ? `${name} timed out` : `${name} could not be reached`);
  }
  try { return JSON.parse(body) as unknown; }
  catch { throw new TelemetryReadError(`${name} returned invalid JSON`); }
}

export class TelemetryReadError extends Error {
  constructor(message: string) { super(message); this.name = "TelemetryReadError"; }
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
