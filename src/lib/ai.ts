import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { createDeepSeek, type DeepSeekProvider } from "@ai-sdk/deepseek";
import { createOpenAI, type OpenAIProvider } from "@ai-sdk/openai";
import { createAnthropic, type AnthropicProvider } from "@ai-sdk/anthropic";

// Deferred init — do NOT capture process.env at module load.
// In Next.js routes, env vars are loaded before route execution.
// In tsx scripts, dotenv runs AFTER ES-module imports are hoisted, so we
// must read process.env lazily inside the provider factory.
let _deepseek: DeepSeekProvider | null = null;
function getProvider(): DeepSeekProvider {
  if (_deepseek) return _deepseek;
  const apiKey = process.env.DEEPSEEK_API_KEY;
  _deepseek = createDeepSeek({ apiKey: apiKey ?? "" });
  return _deepseek;
}

// Plain function wrapper. ES-module callers do `deepseek(modelId)` — this
// resolves the provider on first call.
export function deepseek(modelId: string) {
  const model = getProvider()(modelId);
  // Flash defaults to thinking at the provider. Keep bounded chat/structured
  // responses non-thinking unless a caller explicitly overrides this setting.
  return modelId === "deepseek-flash" ? wrapLanguageModel({ model, middleware: defaultSettingsMiddleware({ settings: { providerOptions: { deepseek: { thinking: { type: "disabled" } } } } }) }) : model;
}

// Second provider, used for the cross-model judge (see scripts/run-evals-crossjudge.ts).
// Same lazy-init contract as the DeepSeek provider above.
let _openai: OpenAIProvider | null = null;
function getOpenAI(): OpenAIProvider {
  if (_openai) return _openai;
  const apiKey = process.env.OPENAI_API_KEY;
  _openai = createOpenAI({ apiKey: apiKey ?? "" });
  return _openai;
}

export function openai(modelId: string) {
  return getOpenAI()(modelId);
}

// Third provider, also usable as the cross-model judge (Claude is a strong,
// genuinely independent judge). Same lazy-init contract.
let _anthropic: AnthropicProvider | null = null;
function getAnthropic(): AnthropicProvider {
  if (_anthropic) return _anthropic;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  // Pin the baseURL — this provider version otherwise resolves to
  // api.anthropic.com/messages (missing the /v1 prefix → 404).
  _anthropic = createAnthropic({ apiKey: apiKey ?? "", baseURL: "https://api.anthropic.com/v1" });
  return _anthropic;
}

export function anthropic(modelId: string) {
  return getAnthropic()(modelId);
}

// Any server with an OpenAI-compatible API works here, not only Ollama.
export function ollama(modelId: string) {
  return createOpenAI({
    name: "ollama",
    baseURL: process.env.OLLAMA_BASE_URL?.trim() || "http://localhost:11434/v1",
    apiKey: process.env.OLLAMA_API_KEY || "ollama",
  }).chat(modelId);
}

// Resolve a "provider:model" spec to an AI SDK model.
// A bare id (no ":") defaults to DeepSeek — back-compat with the historical
// single-provider config (JUDGE_MODEL = "deepseek-chat" still works unchanged).
//   resolveModel("deepseek-chat")              → DeepSeek deepseek-chat
//   resolveModel("openai:gpt-4o-mini")         → OpenAI gpt-4o-mini
//   resolveModel("anthropic:claude-sonnet-4-6")→ Anthropic Claude Sonnet 4.6
function parseModelSpec(spec: string): { provider: string; modelId: string } {
  const idx = spec.indexOf(":");
  return idx === -1
    ? { provider: "deepseek", modelId: spec }
    : { provider: spec.slice(0, idx), modelId: spec.slice(idx + 1) };
}

export function resolveModel(spec: string) {
  const { provider, modelId } = parseModelSpec(spec);
  switch (provider) {
    case "deepseek":
      return deepseek(modelId);
    case "openai":
      return openai(modelId);
    case "anthropic":
      return anthropic(modelId);
    case "ollama":
      return ollama(modelId);
    default:
      throw new Error(
        `Unknown provider "${provider}" in model spec "${spec}". Use "deepseek:<id>", "openai:<id>", "anthropic:<id>", or "ollama:<id>".`,
      );
  }
}

// Default analysis model. The eval scripts always use this one so that their
// results stay comparable; the app itself uses analysisModelSpec().
export const ANALYSIS_MODEL = "deepseek-flash";
export const JUDGE_MODEL = "deepseek-flash";
// Current model IDs verified against /models on 2026-09-27. Grounding is
// scored separately so changing this model cannot replace core rubric scores.
// Historical deepseek-chat/reasoner results remain legacy, not a new baseline.
export const JUDGE_MODEL_GROUNDING = "deepseek-v4-pro";

// Independent cross-model judge. The core eval has DeepSeek judging DeepSeek,
// so its absolute scores carry a same-family optimistic bias (EVALUATION.md).
// This is a DIFFERENT vendor used to MEASURE that bias, not to replace the
// primary judge — see scripts/run-evals-crossjudge.ts. Override with
// JUDGE_MODEL_CROSS in .env.local (e.g. "openai:gpt-4.1-mini").
export const JUDGE_MODEL_CROSS = process.env.JUDGE_MODEL_CROSS ?? "openai:gpt-4o-mini";

/** The model the app uses, from ANALYSIS_MODEL in the environment. Read lazily, like the keys. */
export function analysisModelSpec(): string {
  return process.env.ANALYSIS_MODEL?.trim() || ANALYSIS_MODEL;
}

/** Name stored with results and used for pricing. Ollama keeps its prefix: local models have no list price. */
export function modelName(spec: string): string {
  const { provider, modelId } = parseModelSpec(spec);
  return provider === "ollama" ? `ollama:${modelId}` : modelId;
}

const PROVIDER_KEYS: Record<string, string | null> = {
  deepseek: "DEEPSEEK_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  ollama: null,
};

/** Why a model cannot be called with the current settings, or null when it can. */
export function modelConfigProblem(spec = analysisModelSpec()): { code: string; message: string } | null {
  const { provider, modelId } = parseModelSpec(spec);
  if (!Object.hasOwn(PROVIDER_KEYS, provider) || !modelId) {
    return { code: "INVALID_MODEL_CONFIG", message: "ANALYSIS_MODEL on the server must look like provider:model, where provider is deepseek, openai, anthropic or ollama." };
  }
  const key = PROVIDER_KEYS[provider];
  return key && !process.env[key] ? { code: "MISSING_API_KEY", message: `${key} is not configured on the server.` } : null;
}

// Call sites are tuned for DeepSeek with thinking off. Other providers may
// count thinking toward the output limit, so give them more room.
const MIN_OUTPUT_TOKENS = 16_000;

function providerDefaults(provider: string, modelId: string): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    transformParams: async ({ params }) => {
      const next = { ...params, maxOutputTokens: Math.max(params.maxOutputTokens ?? 0, MIN_OUTPUT_TOKENS) };
      if (provider === "anthropic") {
        // Current Claude models reject temperature and forced tool calls. The
        // SDK falls back to both for model IDs it does not know.
        next.temperature = undefined;
        next.providerOptions = { ...params.providerOptions, anthropic: { structuredOutputMode: "outputFormat", ...params.providerOptions?.anthropic } };
      }
      if (provider === "openai") {
        // Reasoning models reject temperature.
        if (!modelId.startsWith("gpt-4")) next.temperature = undefined;
        // Strict mode refuses some of our schema keywords. Answers are validated here anyway.
        next.providerOptions = { ...params.providerOptions, openai: { strictJsonSchema: false, ...params.providerOptions?.openai } };
      }
      return next;
    },
  };
}

/** The configured analysis model, adjusted so every call site works with any provider. */
export function analysisModel(spec = analysisModelSpec()) {
  const { provider, modelId } = parseModelSpec(spec);
  const model = resolveModel(spec);
  return provider === "deepseek" ? model : wrapLanguageModel({ model, middleware: providerDefaults(provider, modelId) });
}

/** The scoring page prefers the DeepSeek judge and otherwise uses the analysis model. */
export function judgeModelSpec(): string {
  return modelConfigProblem(JUDGE_MODEL) ? analysisModelSpec() : JUDGE_MODEL;
}
