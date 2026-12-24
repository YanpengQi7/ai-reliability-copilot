import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
vi.mock("@/lib/agent/investigate", () => ({ investigate: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: vi.fn(async () => ({ allowed: true })), clientKey: () => "test", withRateLimitHeaders: (response: Response) => response }));
import { investigate } from "@/lib/agent/investigate";
import { incidentAccessHeaders } from "@/lib/incidentAccessHeader";
import { POST } from "./route";

const request = (body: Record<string, unknown> = { scenario_slug: "pool-exhaustion" }, headers: Record<string, string> = {}) => new NextRequest("http://localhost/api/investigate", { method: "POST", headers: { "content-type": "application/json", "x-request-id": "validation-test", ...headers }, body: JSON.stringify(body) });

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

  describe("on a production server", () => {
    const TOKEN = "required-token";
    const result = { completed: true, validation: "passed", steps: 1, usage: { model_calls: 1 } };
    let log: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("ALLOW_PUBLIC_INCIDENT_DATA", "false");
      vi.stubEnv("INCIDENT_ACCESS_TOKEN", TOKEN);
      vi.stubEnv("PROMETHEUS_URL", "http://prometheus.internal:9090");
      log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(investigate).mockResolvedValue(result as never);
    });

    it("reads telemetry when the page sends the access token, and logs no token", async () => {
      const response = await POST(request(custom, incidentAccessHeaders(` ${TOKEN} `)));
      expect(adapter()).toBeDefined();
      expect(await response.json()).toEqual(result);
      expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
    });
    it.each([["no token", {}], ["a wrong token", incidentAccessHeaders("wrong-token")]])("says telemetry was not read with %s, and nothing more about it", async (_name, headers) => {
      const response = await POST(request(custom, headers));
      const body = await response.text();
      expect(adapter()).toBeUndefined();
      expect(JSON.parse(body)).toEqual({ ...result, telemetry_skipped: "access_required" });
      expect(body).not.toContain("prometheus");
      expect(JSON.stringify(log.mock.calls)).not.toContain("wrong-token");
    });
    it("does not reveal a broken telemetry setup to callers without access", async () => {
      vi.stubEnv("TELEMETRY_CONFIG", "");
      const response = await POST(request(custom));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ telemetry_skipped: "access_required" });
    });
    it("says when a missing service name is the reason", async () => {
      const response = await POST(request({ raw_context: custom.raw_context }, incidentAccessHeaders(TOKEN)));
      expect(await response.json()).toMatchObject({ telemetry_skipped: "service_required" });
    });
    it("leaves scenarios and servers without telemetry unchanged", async () => {
      expect(await (await POST(request())).json()).toEqual(result);
      vi.stubEnv("PROMETHEUS_URL", "");
      expect(await (await POST(request(custom))).json()).toEqual(result);
    });
  });
});
