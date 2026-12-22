import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/rateLimit", () => ({ rateLimit: vi.fn(async () => ({ allowed: true })), clientKey: () => "test", withRateLimitHeaders: (response: Response) => response }));
import { splitUsageTrailer } from "@/lib/streamUsage";
import { POST } from "./route";

const request = () => new NextRequest("http://localhost/api/analyze", { method: "POST", body: JSON.stringify({ raw_context: "checkout returns 500s since 14:02 UTC" }) });
const sse = (...events: unknown[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const chunk = (content: string, finish_reason: string | null = null) => ({ id: "1", created: 1, model: "deepseek-flash", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason }] });

beforeEach(() => {
  vi.stubEnv("ANALYSIS_MODEL", "");
  vi.stubEnv("DEEPSEEK_API_KEY", "test-key");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("POST /api/analyze", () => {
  it("answers with a clear error instead of hanging when the account has no credit", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "Insufficient Balance" } }, { status: 402 })));
    const res = await POST(request());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "PROVIDER_BALANCE", message: expect.stringContaining("run out of credit") });
  });

  it("reports an Ollama server that is not running", async () => {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise(resolve => server.close(resolve));
    vi.stubEnv("ANALYSIS_MODEL", "ollama:qwen3:8b");
    vi.stubEnv("OLLAMA_BASE_URL", `http://127.0.0.1:${port}/v1`);
    const res = await POST(request());
    expect(await res.json()).toMatchObject({ error: "PROVIDER_UNREACHABLE" });
  }, 15_000);

  it("reports an empty answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse(chunk("", "stop"))));
    expect(await (await POST(request())).json()).toMatchObject({ error: "PROVIDER_BAD_OUTPUT" });
  });

  it("streams every chunk once and then the usage", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse(chunk('{"summary":"Pool'), chunk(' exhausted"'), chunk("}"),
      { ...chunk("", "stop"), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })));
    const res = await POST(request());
    expect(res.status).toBe(200);
    const { body, usage } = splitUsageTrailer(await res.text());
    expect(JSON.parse(body)).toEqual({ summary: "Pool exhausted" });
    expect(usage).toMatchObject({ tokens_in: 10, tokens_out: 5 });
  });
});
