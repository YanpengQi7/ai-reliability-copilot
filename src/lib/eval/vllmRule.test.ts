import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { currentValue, ruleLabel, scoreRule, type VllmRun } from "./vllmRule";

describe("currentValue", () => {
  it("reads detailed and summary records, never the earlier value", () => {
    const evidence = [
      'Changed less than 20% from 2m earlier: metrics_endpoint_up 1 bool (was 1); health_check{probe="health"} 1 bool (was 1). Filter by name for details.',
      'Also changed, or without a baseline: requests_waiting 1800 requests (was 1139). Filter by name for details.',
      'generate_check{probe="generate"} = 0 bool (window now); 2m earlier: 1.',
      "first_token_p99 = NaN (not a usable number) s (window 1m); 2m earlier: 2.02.",
    ];
    expect(currentValue(evidence, "metrics_endpoint_up")).toBe(1);
    expect(currentValue(evidence, "requests_waiting")).toBe(1800);
    expect(currentValue(evidence, "generate_check")).toBe(0);
    expect(currentValue(evidence, "first_token_p99")).toBeUndefined();
  });

  it("treats a signal without samples as missing and refuses conflicting values", () => {
    expect(currentValue(["requests_running: no samples at this time. Absence is not evidence of health. requests_waiting: no samples at this time."], "requests_waiting")).toBeUndefined();
    expect(() => currentValue(["generate_check = 0 bool (window now)", "generate_check = 1 bool (window now)"], "generate_check")).toThrow("several current values");
  });
});

describe("ruleLabel", () => {
  const evidence = (up: number, check: number, waiting: number) => [`metrics_endpoint_up = ${up} bool (window now)`, `generate_check = ${check} bool (window now)`, `requests_waiting = ${waiting} requests (window now)`];
  it.each([
    [0, 0, 5, "server_down"],
    [1, 0, 5, "engine_stuck"],
    [1, 1, 1, "overload"],
    [1, 1, 0, "no_fault"],
  ])("up=%i check=%i waiting=%i gives %s", (up, check, waiting, label) => {
    expect(ruleLabel(evidence(up, check, waiting))).toBe(label);
  });
});

// These are the numbers in notes/reports/vllm-fault-eval.md. Change them there too.
it("scores the published evidence as the report says", () => {
  const { runs } = JSON.parse(readFileSync("evals/public/vllm-faults.json", "utf8")) as { runs: VllmRun[] };
  const stuck = ["stuck (engine_stuck)", "stuck-busy (engine_stuck)", "stuck-idle (engine_stuck)", "stuck-early (engine_stuck)"];
  expect(scoreRule(runs)).toEqual([
    { column: "api-only", cases: 11, ruleCases: 7, answers: 33, rule: 21, model: 23, missed: stuck },
    { column: "api-by-path", cases: 11, ruleCases: 7, answers: 33, rule: 21, model: 26, missed: stuck },
    { column: "engine", cases: 10, ruleCases: 9, answers: 30, rule: 28, model: 28, missed: ["stuck-early (engine_stuck)"] },
    { column: "engine, adapter fixed", cases: 11, ruleCases: 11, answers: 33, rule: 33, model: 33, missed: [] },
    { column: "engine, single runs", cases: 11, ruleCases: 11, answers: 44, rule: 44, model: 42, missed: [] },
  ]);
});
