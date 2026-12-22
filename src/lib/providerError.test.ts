import { APICallError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import { classifyProviderFailure, providerErrorResponse } from "./providerError";

const call = (statusCode: number | undefined, responseBody = "", message = "failed") =>
  new APICallError({ message, url: "https://provider.example", requestBodyValues: {}, statusCode, responseBody });

describe("classifyProviderFailure", () => {
  it.each([
    [402, "Insufficient Balance", "PROVIDER_BALANCE"],
    [429, '{"error":{"code":"insufficient_quota"}}', "PROVIDER_BALANCE"],
    [400, "Your credit balance is too low to access the Anthropic API.", "PROVIDER_BALANCE"],
    [401, "", "PROVIDER_AUTH"],
    [403, "", "PROVIDER_AUTH"],
    [404, "", "PROVIDER_MODEL_NOT_FOUND"],
    [429, "slow down", "PROVIDER_RATE_LIMITED"],
    [400, "bad schema", "PROVIDER_REJECTED"],
    [529, "overloaded", "PROVIDER_UNAVAILABLE"],
    [undefined, "", "PROVIDER_UNREACHABLE"],
  ])("maps %s %s to %s", (status, body, code) => {
    expect(classifyProviderFailure(call(status, body))?.code).toBe(code);
  });

  it("looks inside retry errors and ignores errors from elsewhere", () => {
    const last = call(429);
    expect(classifyProviderFailure(new RetryError({ message: "gave up", reason: "maxRetriesExceeded", errors: [last] }))?.code).toBe("PROVIDER_RATE_LIMITED");
    expect(classifyProviderFailure(new Error("database"))).toBeNull();
  });

  it("never repeats the provider's own text to the client", async () => {
    const res = providerErrorResponse(call(401, "key sk-secret belongs to acct_1", "key sk-secret"), { status: 502, code: "X", message: "x" }, "req-1");
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/sk-secret|acct_1/);
  });
});
