// Pricing (USD per 1M tokens). DeepSeek from platform.deepseek.com as of 2026-02;
// OpenAI from openai.com/api/pricing as of 2026-02 — update when prices change.
// OpenAI entries exist so the cross-model judge (run-evals-crossjudge.ts) can
// report cost-per-judge alongside agreement. Bare ids are looked up directly;
// the cross-judge script strips the "openai:" prefix before calling calcCost.
// Current DeepSeek entries use peak, cache-miss rates (2026-09-27 official
// pricing); conservative estimates, not invoices. Legacy entries preserve old runs.
const MODEL_PRICING: Record<string, { input_per_M: number; output_per_M: number }> = {
  "deepseek-flash": { input_per_M: 0.30, output_per_M: 1.20 },
  "deepseek-v4-pro": { input_per_M: 1.32, output_per_M: 3.96 },
  "deepseek-chat": { input_per_M: 0.27, output_per_M: 1.10 },
  "deepseek-reasoner": { input_per_M: 0.55, output_per_M: 2.19 },
  "gpt-4o-mini": { input_per_M: 0.15, output_per_M: 0.60 },
  "gpt-4.1-mini": { input_per_M: 0.40, output_per_M: 1.60 },
  // Anthropic list prices as of 2026-12-10. Haiku 5.5 costs more for prompts over 100K tokens.
  "claude-opus-5-6": { input_per_M: 4, output_per_M: 20 },
  "claude-sonnet-5-6": { input_per_M: 2, output_per_M: 10 },
  "claude-haiku-5-5": { input_per_M: 0.10, output_per_M: 0.50 },
};

/**
 * Calculate USD cost of an LLM call.
 * Returns null if model is unknown so we don't lie with a $0 default.
 */
export function calcCost(model: string, tokens_in: number, tokens_out: number): number | null {
  const p = MODEL_PRICING[model];
  if (!p) return null;
  return (tokens_in * p.input_per_M + tokens_out * p.output_per_M) / 1_000_000;
}

/**
 * Normalize the AI SDK's usage shape across `generateObject`, `streamObject`,
 * and `generateText`. Different versions of the SDK have used:
 *   - { promptTokens, completionTokens, totalTokens }     (v3-)
 *   - { inputTokens, outputTokens, totalTokens }           (v4+)
 */
type AnyUsage = {
  promptTokens?: number;
  completionTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
} | undefined;

export function normalizeUsage(usage: AnyUsage): { tokens_in: number; tokens_out: number } {
  if (!usage) return { tokens_in: 0, tokens_out: 0 };
  return {
    tokens_in: usage.inputTokens ?? usage.promptTokens ?? 0,
    tokens_out: usage.outputTokens ?? usage.completionTokens ?? 0,
  };
}

/** Unknown stays unknown; showing $0 would be wrong. */
export function formatCost(cost: number | null, unknown: string): string {
  return cost === null ? unknown : `$${cost.toFixed(5)}`;
}
