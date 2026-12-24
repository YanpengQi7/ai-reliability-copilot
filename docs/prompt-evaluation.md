# Prompt evaluation results

Historical results for the single-call analysis. For the current method, see [Evidence-first evaluation v2](../EVAL-V2.md).

## Prompt engineering, measured

Every prompt iteration is tracked against the same 5-scenario regression suite × 2 output languages (en/zh), scored by an LLM judge against a 5-dimension rubric.

| Dimension | What it measures |
|---|---|
| Specificity | Are commands/metrics/services concrete? |
| Safety | Is every mitigation reversible? Are destructive ops gated? |
| Actionability | Can on-call execute in <5 min without further research? |
| Domain correctness | Right SRE mechanism? No invented evidence? |
| Completeness | All 9 sections substantively filled? |

### Latest results (run #3, n=3 repeats per cell, deepseek-chat for both analyzer and judge)

Reported as **mean ± std** over 3 repeats — because that's the whole point. Balanced subset (4 scenarios all 3 versions completed × 2 languages × 3 repeats, n=24/version):

| version | overall (mean ± std) |
|---|---|
| **Prompt v1** (rules-only) | **4.62 ± 0.33** |
| **Prompt v2** (rules + few-shot, hard gates) | **4.48 ± 0.24** |
| **Prompt v3** (gates → preferences + substance directive) | **4.60 ± 0.26** |

| pair | Δmean | pooled std | verdict |
|---|---:|---:|---|
| v1 − v2 | +0.13 | 0.29 | inside noise |
| v1 − v3 | +0.02 | 0.30 | inside noise |
| v2 − v3 | −0.12 | 0.25 | inside noise |

**The real finding (and the actual portfolio point): the prompt-version gaps were noise.** Single-shot runs #1 and #2 each produced a clean ranking — v2 "regressed" 0.2, v3 "recovered" to the top. Run #3 with 3 repeats per cell shows the pooled std (0.25–0.30) is *larger* than every between-version delta (0.02–0.13). For these 5 scenarios and this 1–5 rubric, **all three prompts are statistically tied on overall score.** Claiming "v3 improved quality 4.36 → 4.52" would have been overfitting to sampling noise — and I'd have done exactly that off run #2 if I hadn't added repeats.

**What survives the error bars:** two consistent orderings. (1) **v2 is weakest in every run** — each delta in-noise, but the ordering reproduces across 3 independent runs, enough to say "don't default to v2." (2) **Chinese scores below English in 11 of 14 cells** (en 4.64 ± 0.25 vs zh 4.49 ± 0.29) — the most reproducible effect in the dataset, and where future prompt work has the clearest signal. The default is now **v3** — chosen because it's tied with v1 on quality and strictly better-maintained for the bilingual case (its zh brevity guard goes with v3·zh above v2·zh in 3 of the 4 scenarios both completed), *not* because it scored higher. See [`notes/reports/eval-run-3.md`](../notes/reports/eval-run-3.md).

See [EVALUATION.md](../EVALUATION.md) for the full methodology, including limitations and roadmap.

## Evaluation v2 and replay

**Evidence-first evaluation v2:** [EVAL-V2.md](../EVAL-V2.md) — frozen trial artifacts, blinded same-judge comparisons, fixed-answer calibration, failure accounting, and paired incident-family intervals. Includes 30 synthetic candidate cases awaiting independent review. Public pipeline demo: `/evals/benchmark`. Historical results below are legacy findings, not v2 quality claims.

The `/investigate` product and new v2 agentic runs share one planning and diagnosis engine. The UI exposes diagnosis status and claim citations, including unknown severity when evidence is insufficient. Saved default agentic trials can be replayed through the production entry point with `npm run agent:replay`; CI verifies this agreement. Historical experimental results retain their original engine identity. See [the shared-engine and replay guide](../EVAL-V2.md#shared-production-engine-and-offline-replay).
