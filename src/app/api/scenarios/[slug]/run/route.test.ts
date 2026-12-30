import { afterEach, describe, expect, it, vi } from "vitest";

const generateAnalysis = vi.hoisted(() => vi.fn());
vi.mock("@/lib/generateAnalysis", () => ({ generateAnalysis }));

import { POST } from "./route";

afterEach(() => { vi.unstubAllEnvs(); generateAnalysis.mockReset(); });

describe("POST /api/scenarios/[slug]/run", () => {
  it("does not pay for a run whose result the caller may not open", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALLOW_PUBLIC_INCIDENT_DATA", "");
    vi.stubEnv("INCIDENT_ACCESS_TOKEN", "a-long-enough-token");
    vi.stubEnv("DEEPSEEK_API_KEY", "test");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://db.example.com");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test");
    const slug = "db-connection-pool-exhausted";
    const response = await POST(new Request(`https://example.com/api/scenarios/${slug}/run`, { method: "POST" }), { params: Promise.resolve({ slug }) });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "INCIDENT_DATA_PRIVATE" });
    expect(generateAnalysis).not.toHaveBeenCalled();
  });
});
