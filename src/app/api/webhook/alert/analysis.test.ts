import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const background = vi.hoisted(() => ({ tasks: [] as Array<() => Promise<unknown>> }));
vi.mock("next/server", async (original) => ({
  ...await original<typeof import("next/server")>(),
  after: (task: () => Promise<unknown>) => { background.tasks.push(task); },
}));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: vi.fn(async () => ({ allowed: true })), clientKey: () => "test", withRateLimitHeaders: (response: Response) => response }));

import { INPUT_LIMITS } from "@/lib/requestSafety";
import { POST } from "./route";

// The real route, Supabase client and AI SDK run here; only the network is replaced.
const items = <T,>(count: number, item: T) => Array.from({ length: count }, () => item);
const analysis = {
  summary: "Pool exhausted", severity: "SEV2", severity_reasoning: "8% errors",
  root_causes: items(3, { hypothesis: "h", evidence: "e", likelihood: "high" }),
  investigation_checklist: items(3, { step: "s", command: "c", expected: "e" }),
  mitigation_plan: items(2, { action: "a", risk: "r", rollback: "b" }),
  customer_impact: "Checkout fails", postmortem_draft: "## Summary",
  follow_ups: items(3, { item: "i", owner_role: "SRE", priority: "P1" }),
};
const answer = (content: unknown) => Response.json({
  id: "1", created: 1, model: "deepseek-flash",
  choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(content) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
});

type Write = { method: string; table: string; body: Record<string, unknown> };
let writes: Write[], modelCalls: number;

function network(answers: Array<() => Response>) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "db.example.co") return answers[modelCalls++]();
    if (url.pathname.includes("/rpc/")) return Response.json([]);
    const table = url.pathname.split("/").at(-1)!;
    writes.push({ method: init?.method ?? "GET", table, body: JSON.parse(String(init?.body ?? "null")) });
    return init?.method === "PATCH" ? new Response(null, { status: 204 }) : Response.json({ id: `${table}-1` }, { status: 201 });
  }));
}
const send = (payload: unknown, headers: Record<string, string> = {}) => POST(new Request("https://app.example.com/api/webhook/alert", {
  method: "POST", headers, body: typeof payload === "string" ? payload : JSON.stringify(payload),
}));
const runBackground = async () => { for (const task of background.tasks) await task(); };
const alert = { alert_id: "1", alert_title: "Errors on checkout", alert_transition: "Triggered", tags: "service:checkout" };

beforeEach(() => {
  writes = [];
  modelCalls = 0;
  background.tasks = [];
  for (const key of ["WEBHOOK_SECRET", "ANALYSIS_MODEL", "OPENAI_API_KEY"]) vi.stubEnv(key, "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://db.example.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-key");
  vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("webhook analysis", () => {
  it("stores the incident first, then the analysis, then the search data", async () => {
    network([() => answer(analysis)]);
    const response = await send(alert);

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ status: "accepted", incident_id: "incidents-1", url: "https://app.example.com/incidents/incidents-1" });
    expect(modelCalls).toBe(0);
    await runBackground();
    expect(writes.map((w) => `${w.method} ${w.table}`)).toEqual(["POST incidents", "POST analyses", "PATCH incidents"]);
    expect(writes[0].body).toMatchObject({ title: "[datadog] Errors on checkout", service: "checkout" });
    expect(writes[1].body).toMatchObject({ incident_id: "incidents-1", severity: "SEV2", tokens_in: 100, tokens_out: 10 });
    expect(writes[2].body.signature).toContain("Pool exhausted");
  });

  it("asks once more when the answer has the wrong format, and counts both calls", async () => {
    network([() => answer({ ...analysis, root_causes: [] }), () => answer(analysis)]);
    await send(alert);
    await runBackground();

    expect(modelCalls).toBe(2);
    expect(writes[1].body).toMatchObject({ summary: "Pool exhausted", tokens_in: 200, tokens_out: 20 });
  });

  it("records a failure with unknown severity after two unusable answers", async () => {
    network([() => answer({}), () => answer({}), () => answer(analysis)]);
    await send(alert);
    await runBackground();

    expect(modelCalls).toBe(2);
    expect(writes[1]).toMatchObject({ table: "analyses", body: { severity: null, summary: expect.stringContaining("Background analysis failed") } });
  });

  it("does not repeat a call that the provider rejected", async () => {
    network(items(3, () => Response.json({ error: { message: "Insufficient Balance" } }, { status: 402 })));
    await send(alert);
    await runBackground();

    expect(modelCalls).toBe(1);
    expect(writes[1].body.summary).toContain("run out of credit");
  });

  it("ignores a recovery unless it is forced", async () => {
    network([]);
    const recovery = { ...alert, alert_transition: "Recovered" };
    const response = await send(recovery);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: "ignored", source: "datadog", event: "Recovered" });
    expect(writes).toEqual([]);
    expect(background.tasks).toEqual([]);
    expect((await send(recovery, { "x-copilot-force": "true" })).status).toBe(202);
  });

  it("accepts a large provider payload and says when it cut the text", async () => {
    network([]);
    const frames = items(2_000, { filename: "app.ts", function: "handler", lineno: 1, in_app: true, vars: { a: "x".repeat(60) } });
    expect((await send({ action: "triggered", data: { event: { title: "TypeError", exception: { values: [{ stacktrace: { frames } }] } } } })).status).toBe(202);
    expect(writes[0].body.raw_context).toContain("at handler (app.ts:1)");

    await send("log line\n".repeat(20_000));
    const stored = String(writes[1].body.raw_context);
    expect(stored).toHaveLength(INPUT_LIMITS.rawContext);
    expect(stored).toContain("[cut:");
    expect((await send("x".repeat(INPUT_LIMITS.webhookBytes + 1))).status).toBe(413);
  });
});
