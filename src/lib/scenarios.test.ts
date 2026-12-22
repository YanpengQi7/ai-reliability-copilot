import { describe, expect, it } from "vitest";
import { severityForImpact } from "./agent/severityPolicy";
import { SCENARIOS } from "./scenarios";

describe("scenario severity labels", () => {
  it.each(SCENARIOS)("$slug: the label follows from facts the model can read", s => {
    expect(severityForImpact(s.impact)).toBe(s.expected_severity);
    const metric = s.signals.metrics.find(m => m.name.endsWith("users_affected"));
    const facts = [`${s.impact.userImpactPercent}%`, `(${s.impact.durationMinutes} min)`];
    for (const fact of facts) {
      expect(`${metric?.value} ${metric?.note}`).toContain(fact);
      expect(s.context.split("\n").find(line => line.includes("Affected users:"))).toContain(fact);
    }
  });
});
