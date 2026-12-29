import { generateObject, NoObjectGeneratedError } from "ai";
import { analysisModel, modelName } from "./ai";
import { calcCost, normalizeUsage } from "./cost";
import { AnalysisSchema, type Analysis } from "./schema";

const MAX_ATTEMPTS = 2;

export type GeneratedAnalysis = {
  analysis: Analysis;
  attempts: number;
  /** Covers every attempt: an answer in the wrong format is billed too. */
  usage: { tokens_in: number; tokens_out: number; cost_usd: number | null };
};

/**
 * One complete 9-section analysis. Models now and then return invalid JSON or
 * too few items, and nobody is watching a webhook run to press the button
 * again, so such an answer is asked for once more. Other errors, such as a
 * missing key or an empty account, are not repeated here.
 */
export async function generateAnalysis(input: {
  spec: string;
  system: string;
  prompt: string;
  abortSignal: AbortSignal;
}): Promise<GeneratedAnalysis> {
  let tokens_in = 0, tokens_out = 0;
  const count = (used: Parameters<typeof normalizeUsage>[0]) => {
    const tokens = normalizeUsage(used);
    tokens_in += tokens.tokens_in;
    tokens_out += tokens.tokens_out;
  };
  for (let attempts = 1; ; attempts++) {
    try {
      const { object, usage } = await generateObject({
        model: analysisModel(input.spec),
        schema: AnalysisSchema,
        system: input.system,
        prompt: input.prompt,
        temperature: 0.2,
        abortSignal: input.abortSignal,
      });
      count(usage);
      return { analysis: object, attempts, usage: { tokens_in, tokens_out, cost_usd: calcCost(modelName(input.spec), tokens_in, tokens_out) } };
    } catch (error) {
      if (!NoObjectGeneratedError.isInstance(error) || attempts >= MAX_ATTEMPTS || input.abortSignal.aborted) throw error;
      count(error.usage);
    }
  }
}
