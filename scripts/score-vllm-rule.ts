// Score a fixed rule on the published vLLM evidence. No model, network or Prometheus is used.
//
//   npm run evals:vllm-rule

import { readFileSync } from "node:fs";
import { scoreRule, type VllmRun } from "../src/lib/eval/vllmRule";

const { runs } = JSON.parse(readFileSync("evals/public/vllm-faults.json", "utf8")) as { runs: VllmRun[] };
console.log("| Signal set | Cases the rule gets right | Rule, per evidence set | Model, same evidence sets |\n| --- | --- | --- | --- |");
const scores = scoreRule(runs);
for (const s of scores) console.log(`| ${s.column} | ${s.ruleCases} of ${s.cases} | ${s.rule} of ${s.answers} | ${s.model} of ${s.answers} |`);
console.log("\nCases the rule misses:");
for (const s of scores) console.log(`- ${s.column}: ${s.missed.join(", ") || "none"}`);
