import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DiagnosisSchema } from "./agent/diagnosis";
import { checkDiagnosis } from "./agent/diagnosisValidation";
import { mergeEvidence } from "./agent/evidence";
import { RECORDED_SCENARIOS, type Recording } from "./recordings";
import { getScenario } from "./scenarios";

describe("recorded investigations", () => {
  it("lists every recording file", () => {
    expect(readdirSync("public/recordings").sort()).toEqual(RECORDED_SCENARIOS.map(slug => `${slug}.json`).sort());
  });
  it.each(RECORDED_SCENARIOS)("%s still matches its scenario and passes the evidence checks", slug => {
    const { recorded_at, result } = JSON.parse(readFileSync(`public/recordings/${slug}.json`, "utf8")) as Recording;
    const scenario = getScenario(slug)!;
    expect(Date.parse(recorded_at)).not.toBeNaN();
    expect(result.validation).not.toBe("withheld");
    expect(result.analysis.severity).toBe(scenario.expected_severity);
    // Fails if the scenario's metrics change after the recording was made.
    const observed = result.trace.map(step => step.observation).join("\n");
    for (const metric of scenario.signals.metrics) expect(observed).toContain(metric.value);
    // Also verifies the content hash of every evidence record.
    expect(checkDiagnosis(DiagnosisSchema.parse(result.diagnosis), mergeEvidence(result.evidence!))).toEqual([]);
  });
});
