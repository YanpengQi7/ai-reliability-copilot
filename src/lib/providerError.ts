// Turns AI provider failures into errors the user can act on.
//
// Provider messages can contain account details, so the client only gets the
// fixed text below. The original error still goes to the server log.
import { APICallError, NoObjectGeneratedError, NoOutputGeneratedError, RetryError } from "ai";
import { AnswerFormatError } from "./agent/diagnosisValidation";
import { apiError } from "./http";

export type ProviderFailure = { status: number; code: string; message: string };

const FAILURES = {
  balance: { status: 503, code: "PROVIDER_BALANCE", message: "The AI provider account for this site has run out of credit. The site owner needs to top it up; retrying will not help." },
  auth: { status: 503, code: "PROVIDER_AUTH", message: "The AI provider rejected this site's API key. The site owner needs to check the key and its permissions." },
  model: { status: 503, code: "PROVIDER_MODEL_NOT_FOUND", message: "The AI provider does not have the configured model. The site owner needs to check ANALYSIS_MODEL." },
  rate: { status: 503, code: "PROVIDER_RATE_LIMITED", message: "The AI provider is limiting requests from this site. Wait a minute and try again." },
  rejected: { status: 502, code: "PROVIDER_REJECTED", message: "The AI provider rejected the request. The configured model may not support what this app needs; the server log has the details." },
  unavailable: { status: 503, code: "PROVIDER_UNAVAILABLE", message: "The AI provider is having problems. Try again in a few minutes." },
  unreachable: { status: 503, code: "PROVIDER_UNREACHABLE", message: "The server could not reach the AI provider. For Ollama, check that it is running and that OLLAMA_BASE_URL is correct." },
  output: { status: 502, code: "PROVIDER_BAD_OUTPUT", message: "The model's answer was incomplete or not in the required format. Try again; if it keeps happening, use a stronger model." },
} satisfies Record<string, ProviderFailure>;

const BALANCE = /insufficient[ _]balance|insufficient_quota|credit balance is too low|billing_error/i;

/** Returns null when the error did not come from the model call. */
export function classifyProviderFailure(error: unknown): ProviderFailure | null {
  if (RetryError.isInstance(error)) return classifyProviderFailure(error.lastError);
  if (error instanceof AnswerFormatError || NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)) return FAILURES.output;
  if (!APICallError.isInstance(error)) return null;
  const status = error.statusCode;
  if (status === undefined) return FAILURES.unreachable;
  // OpenAI reports an empty account as 429 and Anthropic as 400, so read the body first.
  if (status === 402 || BALANCE.test(`${error.message} ${error.responseBody ?? ""}`)) return FAILURES.balance;
  if (status === 401 || status === 403) return FAILURES.auth;
  if (status === 404) return FAILURES.model;
  if (status === 429) return FAILURES.rate;
  if (status >= 500) return FAILURES.unavailable;
  return status >= 400 ? FAILURES.rejected : FAILURES.output;
}

export function providerErrorResponse(error: unknown, fallback: ProviderFailure, requestId: string): Response {
  const failure = classifyProviderFailure(error) ?? fallback;
  return apiError(failure.status, failure.code, failure.message, { requestId });
}
