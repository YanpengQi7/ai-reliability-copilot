import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateObject } from "ai";
import { AnalysisSchema } from "./schema";
import { DiagnosisSchema } from "./agent/diagnosis";
import { analysisModel, analysisModelSpec, judgeModelSpec, modelConfigProblem, modelName } from "./ai";
import { calcCost, formatCost } from "./cost";

const KEYS = ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
beforeEach(() => { for (const key of [...KEYS, "ANALYSIS_MODEL", "OLLAMA_BASE_URL", "OLLAMA_API_KEY"]) vi.stubEnv(key, ""); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

/** Sends a real SDK request into a fake network and returns what would have gone out. */
async function captureRequest(spec: string, schema: typeof AnalysisSchema | typeof DiagnosisSchema = DiagnosisSchema) {
  const fetchMock = vi.fn(async () => Response.json({ error: { message: "stop here" } }, { status: 400 }));
  vi.stubGlobal("fetch", fetchMock);
  await generateObject({ model: analysisModel(spec), schema, prompt: "test", temperature: 0, maxOutputTokens: 3000, maxRetries: 0 }).catch(() => undefined);
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  return { url: String(url), body: JSON.parse(String(init.body)) };
}

describe("analysis model selection", () => {
  it("defaults to DeepSeek and reads the setting on each call", () => {
    expect(analysisModelSpec()).toBe("deepseek-flash");
    vi.stubEnv("ANALYSIS_MODEL", " ollama:qwen3:8b ");
    expect(analysisModelSpec()).toBe("ollama:qwen3:8b");
  });

  it.each([
    ["deepseek-flash", "DEEPSEEK_API_KEY"],
    ["openai:gpt-4.1-mini", "OPENAI_API_KEY"],
    ["anthropic:claude-sonnet-5-6", "ANTHROPIC_API_KEY"],
  ])("%s needs %s", (spec, key) => {
    expect(modelConfigProblem(spec)).toMatchObject({ code: "MISSING_API_KEY", message: expect.stringContaining(key) });
    vi.stubEnv(key, "test");
    expect(modelConfigProblem(spec)).toBeNull();
  });

  it("needs no key for Ollama and rejects malformed settings", () => {
    expect(modelConfigProblem("ollama:qwen3:8b")).toBeNull();
    for (const spec of ["qwen3:8b", "openai:", "constructor:x"]) expect(modelConfigProblem(spec)?.code).toBe("INVALID_MODEL_CONFIG");
  });

  it("scores with DeepSeek when its key exists and otherwise with the analysis model", () => {
    vi.stubEnv("ANALYSIS_MODEL", "openai:gpt-4.1-mini");
    expect(judgeModelSpec()).toBe("openai:gpt-4.1-mini");
    vi.stubEnv("DEEPSEEK_API_KEY", "test");
    expect(judgeModelSpec()).toBe("deepseek-flash");
  });

  it("prices known models and never shows an unknown price as zero", () => {
    expect(calcCost(modelName("deepseek:deepseek-flash"), 1_000_000, 0)).toBe(0.3);
    expect(calcCost(modelName("anthropic:claude-sonnet-5-6"), 1_000_000, 0)).toBe(2);
    expect(calcCost(modelName("ollama:gpt-4.1-mini"), 1_000_000, 0)).toBeNull();
    expect(formatCost(null, "unknown")).toBe("unknown");
    expect(formatCost(0.0123, "unknown")).toBe("$0.01230");
  });
});

describe("requests sent to each provider", () => {
  it.each([AnalysisSchema, DiagnosisSchema])("asks Claude for a JSON schema without temperature or a forced tool", async schema => {
    const { url, body } = await captureRequest("anthropic:claude-sonnet-5-6", schema);
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.max_tokens).toBe(16_000);
    for (const key of ["temperature", "tool_choice", "tools", "thinking"]) expect(body).not.toHaveProperty(key);
  });

  it("sends OpenAI a non-strict schema and temperature only where it is accepted", async () => {
    const older = await captureRequest("openai:gpt-4.1-mini");
    expect(older.url).toBe("https://api.openai.com/v1/responses");
    expect(older.body.text.format).toMatchObject({ type: "json_schema", strict: false });
    expect(older.body.temperature).toBe(0);
    expect((await captureRequest("openai:gpt-5-mini")).body).not.toHaveProperty("temperature");
  });

  it("uses the local Ollama address by default and keeps the model tag", async () => {
    const { url, body } = await captureRequest("ollama:qwen3:8b");
    expect(url).toBe("http://localhost:11434/v1/chat/completions");
    expect(body.model).toBe("qwen3:8b");
    expect(body.response_format.type).toBe("json_schema");
    vi.stubEnv("OLLAMA_BASE_URL", "http://gpu-box:11434/v1");
    expect((await captureRequest("ollama:qwen3:8b")).url).toBe("http://gpu-box:11434/v1/chat/completions");
  });

  it("leaves DeepSeek requests as they were", async () => {
    const { body } = await captureRequest("deepseek-flash");
    expect(body).toMatchObject({ temperature: 0, max_tokens: 3000, thinking: { type: "disabled" } });
  });
});
