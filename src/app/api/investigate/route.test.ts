import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
vi.mock("@/lib/agent/investigate", () => ({ investigate: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: vi.fn(async () => ({ allowed: true })), clientKey: () => "test", withRateLimitHeaders: (response: Response) => response }));
import { investigate } from "@/lib/agent/investigate";
import { POST } from "./route";

const request = (body: Record<string, unknown> = { scenario_slug: "pool-exhaustion" }) => new NextRequest("http://localhost/api/investigate", { method: "POST", headers: { "content-type": "application/json", "x-request-id": "validation-test" }, body: JSON.stringify(body) });

describe("investigation response validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("returns a withheld diagnosis as a normal result so its evidence can be reviewed", async () => {
    const result = { validation: "withheld", completed: false, steps: 1, usage: { model_calls: 3 }, evidence: [{ id: "tool-1" }] };
    vi.mocked(investigate).mockResolvedValue(result as never);
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
  });
  it("continues to distinguish provider failures from rejected diagnoses", async () => {
    vi.mocked(investigate).mockRejectedValue(new Error("provider unavailable"));
    const response = await POST(request());
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: "INVESTIGATION_FAILED" });
  });
});

describe("live telemetry access", () => {
  const custom = { service: "checkout", raw_context: "Checkout errors started ten minutes ago." };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
    vi.stubEnv("PROMETHEUS_URL", "http://localhost:9090");
    vi.stubEnv("LOKI_URL", "");
    vi.stubEnv("TELEMETRY_CONFIG", "telemetry.config.example.json");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(investigate).mockRejectedValue(new Error("stop after capturing options"));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const adapter = () => vi.mocked(investigate).mock.calls[0][0].adapter;

  it("connects live telemetry for a named service", async () => {
    await POST(request(custom));
    expect(adapter()).toBeDefined();
  });
  it("keeps scenarios on fixtures", async () => {
    await POST(request());
    expect(adapter()).toBeUndefined();
  });
  it("does not expose live telemetry to unauthorized callers on a hosted deployment", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("ALLOW_PUBLIC_INCIDENT_DATA", "false");
    vi.stubEnv("INCIDENT_ACCESS_TOKEN", "required-token");
    await POST(request(custom));
    expect(adapter()).toBeUndefined();
  });
  it("reports misconfiguration without calling the model", async () => {
    vi.stubEnv("TELEMETRY_CONFIG", "");
    const response = await POST(request(custom));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "TELEMETRY_MISCONFIGURED" });
    expect(investigate).not.toHaveBeenCalled();
  });
});
