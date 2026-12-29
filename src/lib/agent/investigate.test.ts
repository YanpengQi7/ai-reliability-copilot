import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
vi.mock("ai", async original => ({ ...await original<typeof import("ai")>(), generateText: vi.fn() }));
vi.mock("@/lib/ai", () => ({ analysisModelSpec: () => "test-model", modelName: (spec: string) => spec, analysisModel: vi.fn(() => "test-model") }));
import { generateText, NoObjectGeneratedError, NoOutputGeneratedError } from "ai";
import { investigate } from "./investigate";
import { evidenceItem } from "./evidence";
import { DiagnosisSchema, type Diagnosis } from "./diagnosis";
import type { InvestigationModel } from "./runtime";

const diagnosis: Diagnosis = { summary: "Scope is unverified", conclusion_status: "insufficient_evidence", severity: null, severity_reasoning: "Missing scope", root_causes: [], claims: [], mitigation_plan: [], missing_information: ["Affected users"] };
const at = "2026-09-01T00:00:00.000Z";
const e = evidenceItem({ id: "metric", kind: "metric", source: "fixture", service: "checkout", observed_at: at, available_at: at, text: "connections saturated" });
const plan = (done = false, query = "") => ({ hypotheses: [], done, tool: "get_metrics", query, reason: "Inspect connections" });
function client(decide: (input: Record<string, unknown>) => unknown): InvestigationModel {
  return { async call<T>(schema: z.ZodType<T>, _system: string, prompt: string) { return schema.parse(Object.is(schema, DiagnosisSchema) ? diagnosis : decide(JSON.parse(prompt))); } };
}
const fabricated = { ...diagnosis, claims: [{ id: "c1", text: "A private invented measurement", kind: "observed", evidence_ids: ["never-read"] }] };
const reply = (output: unknown) => ({ output, totalUsage: { inputTokens: 4, outputTokens: 5 } }) as never;

describe("production shared investigator", () => {
  beforeEach(() => vi.clearAllMocks());
  it("uses structured SDK output without a second presentation model call", async () => {
    vi.mocked(generateText).mockResolvedValueOnce({ output: plan(true), totalUsage: { inputTokens: 2, outputTokens: 3 } } as never)
      .mockResolvedValueOnce({ output: diagnosis, totalUsage: { inputTokens: 4, outputTokens: 5 } } as never);
    const result = await investigate({ input: { service: "checkout", raw_context: "" } });
    expect(generateText).toHaveBeenCalledTimes(2);
    expect(result.usage).toMatchObject({ model_calls: 2, tokens_in: 6, tokens_out: 8 });
    expect(result.analysis.severity).toBeNull();
    expect(result.analysis.root_causes).toEqual([]);
    expect(result.diagnosis).toEqual(diagnosis);
    for (const [args] of vi.mocked(generateText).mock.calls) expect(args).toMatchObject({ temperature: 0, maxRetries: 0 });
  });
  const claim = { id: "c1", kind: "observation", text: "Errors reported", evidence_ids: ["alert-context"] };
  function malformed() {
    const answer = { ...diagnosis, claims: [claim, claim] };
    const cause = DiagnosisSchema.safeParse(answer).error;
    return new NoObjectGeneratedError({ message: "bad", cause: new Error("invalid", { cause }), text: JSON.stringify(answer), response: {} as never, usage: { inputTokens: 1, outputTokens: 1 } as never, finishReason: "stop" });
  }
  it("asks for one correction when the diagnosis has the wrong format", async () => {
    vi.mocked(generateText).mockResolvedValueOnce({ output: plan(true), totalUsage: { inputTokens: 1, outputTokens: 1 } } as never)
      .mockRejectedValueOnce(malformed())
      .mockResolvedValueOnce({ output: diagnosis, totalUsage: { inputTokens: 1, outputTokens: 1 } } as never);
    const result = await investigate({ input: { service: "checkout", raw_context: "" } });
    expect(result.validation).toBe("corrected");
    expect(result.usage).toMatchObject({ model_calls: 3, tokens_in: 3 });
    const sent = JSON.parse(vi.mocked(generateText).mock.calls[2][0].prompt as string);
    expect(sent.rejected_diagnosis.claims).toHaveLength(2);
    expect(sent.validation_errors.length).toBeGreaterThan(0);
  });
  it("returns only the evidence when the correction is unusable too", async () => {
    vi.mocked(generateText).mockResolvedValueOnce({ output: plan(true), totalUsage: { inputTokens: 1, outputTokens: 1 } } as never)
      .mockRejectedValueOnce(malformed()).mockRejectedValueOnce(new NoOutputGeneratedError());
    const result = await investigate({ input: { service: "checkout", raw_context: "" } });
    expect(result).toMatchObject({ validation: "withheld", completed: false });
    expect(result.evidence?.length).toBeGreaterThan(0);
  });
  it("does not conclude or retry after cancellation", async () => {
    const controller = new AbortController(), cancellation = new Error("request cancelled");
    const call = vi.fn(async () => { controller.abort(cancellation); return plan(true); });
    await expect(investigate({ input: { raw_context: "" }, modelClient: { call } as InvestigationModel, abortSignal: controller.signal })).rejects.toBe(cancellation);
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("stops when different queries repeatedly return identical evidence", async () => {
    let count = 0;
    const result = await investigate({ input: { service: "checkout", raw_context: "" }, adapter: { read: async () => [e] }, modelClient: client(() => plan(false, `query-${++count}`)) });
    expect(result.steps).toBe(3);
    expect(result.stop_reason).toBe("no_progress");
    expect(result.completed).toBe(false);
    expect(result.evidence?.map(e => e.id)).toEqual(["alert-context", "metric"]);
    expect(result.analysis.summary).toContain("incomplete");
  });
  it("recovers transient reads and preserves limitations only as untrusted context", async () => {
    const prompts: string[] = [], systems: string[] = [];
    const read = vi.fn().mockRejectedValueOnce(new Error("temporary outage")).mockResolvedValueOnce([e]);
    const model = client(input => plan((input.history as unknown[]).length === 2));
    const wrapped: InvestigationModel = { async call(schema, system, prompt, purpose) { systems.push(system); prompts.push(prompt); return model.call(schema, system, prompt, purpose); } };
    const result = await investigate({ input: { service: "checkout", raw_context: "" }, adapter: { read }, modelClient: wrapped });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.stop_reason).toBe("model_done");
    expect(prompts.at(-1)).toContain("temporary outage");
    expect(JSON.parse(prompts.at(-1)!).limitations).toHaveLength(1);
    expect(systems.every(s => !s.includes("connections saturated"))).toBe(true);
  });
  it("preserves reported evidence without inventing causes, commands or mitigations", async () => {
    const result = await investigate({ input: { service: "checkout", raw_context: "Only tenant A fails; tenant B succeeds" }, modelClient: client(() => plan(true)), alertAt: at });
    expect(result.evidence?.find(e => e.id === "user-context")?.text).toContain("Only tenant A fails");
    expect(result.analysis.root_causes).toEqual([]);
    expect(result.analysis.investigation_checklist).toEqual([]);
    expect(result.analysis.mitigation_plan).toEqual([]);
    expect(result.analysis.customer_impact).toBe(diagnosis.severity_reasoning);
  });
  it("keeps the custom incident title with the unverified alert context", async () => {
    const result = await investigate({ input: { title: "Checkout latency spike", service: "checkout", symptoms: "p99 latency is elevated", raw_context: "Requests from one region exceed the latency threshold" }, modelClient: client(() => plan(true)), alertAt: at });
    expect(result.evidence?.find(item => item.id === "alert-context")?.text).toContain("Incident: Checkout latency spike");
    expect(result.evidence?.find(item => item.id === "user-context")?.text).toContain("Requests from one region");
  });
  it("drops planner citations to evidence it has not read, records them and goes on", async () => {
    const prompts: string[] = [];
    const read = vi.fn(async () => [e]);
    // "metric" exists only after the first read, so citing it in the first decision is just as wrong as inventing an ID.
    const hypotheses = [{ hypothesis: "cause", supporting_ids: ["invented", "alert-context", "metric"], refuting_ids: ["invented"], missing: "" }];
    const model = client(input => ({ ...plan((input.history as unknown[]).length > 0), hypotheses }));
    const wrapped: InvestigationModel = { async call(schema, system, prompt, purpose) { prompts.push(prompt); return model.call(schema, system, prompt, purpose); } };
    const result = await investigate({ input: { service: "checkout", raw_context: "" }, adapter: { read }, modelClient: wrapped, alertAt: at });
    expect(read).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ stop_reason: "model_done", validation: "passed", completed: true });
    expect(result.decisions.map(d => d.hypotheses[0])).toEqual([
      { hypothesis: "cause", supporting_ids: ["alert-context"], refuting_ids: [], missing: "" },
      { hypothesis: "cause", supporting_ids: ["alert-context", "metric"], refuting_ids: [], missing: "" },
    ]);
    expect(result.dropped_citations).toEqual([{ decision: 1, evidence_ids: ["invented", "metric"] }, { decision: 2, evidence_ids: ["invented"] }]);
    // Neither the next plan nor the diagnosis may see a dropped citation as support.
    expect(prompts).toHaveLength(3);
    expect(prompts.join("\n")).not.toContain("invented");
    expect(JSON.parse(prompts[1]).hypotheses[0].supporting_ids).toEqual(["alert-context"]);
  });
  it("keeps a hypothesis whose only citation was dropped, without any support", async () => {
    const bad = { ...plan(true), hypotheses: [{ hypothesis: "cause", supporting_ids: ["unseen"], refuting_ids: [], missing: "" }] };
    const result = await investigate({ input: { service: "checkout", raw_context: "" }, modelClient: client(() => bad) });
    expect(result.decisions[0].hypotheses).toEqual([{ hypothesis: "cause", supporting_ids: [], refuting_ids: [], missing: "" }]);
    expect(result.dropped_citations).toEqual([{ decision: 1, evidence_ids: ["unseen"] }]);
  });
  it("still withholds a diagnosis that repeats a citation dropped from the plan", async () => {
    const bad = { ...plan(true), hypotheses: [{ hypothesis: "cause", supporting_ids: ["never-read"], refuting_ids: [], missing: "" }] };
    vi.mocked(generateText).mockResolvedValueOnce(reply(bad)).mockResolvedValueOnce(reply(fabricated)).mockResolvedValueOnce(reply(fabricated));
    const result = await investigate({ input: { service: "checkout", raw_context: "" } });
    expect(result).toMatchObject({ validation: "withheld", completed: false, dropped_citations: [{ decision: 1, evidence_ids: ["never-read"] }] });
    expect(result.diagnosis.claims).toEqual([]);
  });
  it("records no dropped citations when every citation was read", async () => {
    const good = { ...plan(true), hypotheses: [{ hypothesis: "cause", supporting_ids: ["alert-context"], refuting_ids: [], missing: "" }] };
    const result = await investigate({ input: { service: "checkout", raw_context: "" }, modelClient: client(() => good) });
    expect(result.decisions[0].hypotheses).toEqual(good.hypotheses);
    expect(result.dropped_citations).toEqual([]);
  });
  it("propagates planner failures without generating an unmeasured fallback", async () => {
    const failure = new Error("provider unavailable");
    const call = vi.fn(async () => { throw failure; });
    await expect(investigate({ input: { service: "checkout", raw_context: "" }, modelClient: { call } })).rejects.toBe(failure);
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("corrects a rejected diagnosis once, telling the model which checks failed", async () => {
    vi.mocked(generateText).mockResolvedValueOnce(reply(plan(true))).mockResolvedValueOnce(reply(fabricated)).mockResolvedValueOnce(reply(diagnosis));
    const result = await investigate({ input: { service: "checkout", raw_context: "" } });
    expect(generateText).toHaveBeenCalledTimes(3);
    expect(JSON.parse(vi.mocked(generateText).mock.calls[2][0].prompt as string).validation_errors).toEqual([{ path: "claims.0", category: "invalid_claim", reason: "unknown_reference" }]);
    expect(result).toMatchObject({ validation: "corrected", completed: true, diagnosis, usage: { model_calls: 3 } });
  });
  it("returns the evidence but none of the rejected text when the correction also fails", async () => {
    vi.mocked(generateText).mockResolvedValueOnce(reply(plan(true))).mockResolvedValueOnce(reply(fabricated)).mockResolvedValueOnce(reply(fabricated));
    const result = await investigate({ input: { service: "checkout", raw_context: "Only tenant A fails" } });
    expect(generateText).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ validation: "withheld", completed: false, analysis: { severity: null, root_causes: [], mitigation_plan: [] } });
    expect(result.evidence?.map(item => item.id)).toEqual(["alert-context", "user-context"]);
    expect(JSON.stringify(result)).not.toContain("private invented");
  });
  it("still returns the evidence when the correction call itself fails", async () => {
    vi.mocked(generateText).mockResolvedValueOnce(reply(plan(true))).mockResolvedValueOnce(reply(fabricated)).mockRejectedValueOnce(new Error("provider unavailable"));
    expect((await investigate({ input: { service: "checkout", raw_context: "" } })).validation).toBe("withheld");
  });
  it("reports cancellation during the correction as cancellation", async () => {
    const controller = new AbortController(), cancellation = new Error("request cancelled");
    vi.mocked(generateText).mockResolvedValueOnce(reply(plan(true))).mockResolvedValueOnce(reply(fabricated))
      .mockImplementationOnce(async () => { controller.abort(cancellation); throw cancellation; });
    await expect(investigate({ input: { raw_context: "" }, abortSignal: controller.signal })).rejects.toBe(cancellation);
  });
  it("keeps checkpoint consumers from modifying live evidence or decisions", async () => {
    const result = await investigate({ input: { service: "checkout", raw_context: "" }, modelClient: client(() => plan(true)),
      onCheckpoint: state => { state.evidence.length = 0; state.decisions.length = 0; state.stop_reason = "step_cap"; } });
    expect(result.evidence?.[0].id).toBe("alert-context");
    expect(result.decisions).toHaveLength(1);
    expect(result.stop_reason).toBe("model_done");
  });
  it("rejects invalid limits before model calls", async () => {
    const call = vi.fn();
    await expect(investigate({ input: { raw_context: "" }, maxSteps: 0, modelClient: { call } })).rejects.toThrow(/maxSteps/);
    expect(call).not.toHaveBeenCalled();
  });
});
