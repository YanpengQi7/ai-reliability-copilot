import { describe, expect, it, vi } from "vitest";
import { alertEvidence, evidenceItem } from "./evidence";
import { runInvestigation } from "./runtime";
import type { InvestigationModel } from "./runtime";
import { DiagnosisSchema } from "./diagnosis";
import { DiagnosisValidationError } from "./diagnosisValidation";
const alert = { service: "checkout", symptoms: "Timeouts", at: "2026-09-01T00:00:00.000Z" };
const future = evidenceItem({ id: "future", kind: "metric", source: "fixture", service: alert.service, text: "Private future recovery", observed_at: "2026-09-02T00:00:00.000Z", available_at: alert.at });

describe("shared runtime evidence ingestion", () => {
  it.each(["alert", "full", "workflow", "agentic"] as const)("rejects future initial evidence before model or adapter calls in %s mode", async mode => {
    const call = vi.fn(), read = vi.fn();
    await expect(runInvestigation({ input: { raw_context: "" }, alert, mode, initialEvidence: [alertEvidence(alert), future], model: { call }, adapter: { read } })).rejects.toThrow(/investigation cutoff/);
    expect(call).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it("rejects future full-context evidence before synthesis", async () => {
    const call = vi.fn();
    await expect(runInvestigation({ input: { raw_context: "" }, alert, mode: "full", initialEvidence: [alertEvidence(alert)], fullEvidence: [future], model: { call } })).rejects.toThrow(/investigation cutoff/);
    expect(call).not.toHaveBeenCalled();
  });
  it("rejects tampered initial evidence before spending or checkpointing", async () => {
    const call = vi.fn(), onCheckpoint = vi.fn();
    await expect(runInvestigation({ input: { raw_context: "" }, alert, initialEvidence: [{ ...alertEvidence(alert), text: "Altered report" }], model: { call }, onCheckpoint })).rejects.toThrow(/content hash/);
    expect(call).not.toHaveBeenCalled();
    expect(onCheckpoint).not.toHaveBeenCalled();
  });
  it("preserves initial observations when an adapter reuses their IDs with different content", async () => {
    const original = evidenceItem({ ...future, id: "known", observed_at: alert.at, text: "Initial observation" });
    const altered = evidenceItem({ ...original, text: "Private altered observation" });
    const read = vi.fn(async () => [altered]), prompts: string[] = [];
    const model: InvestigationModel = { async call(schema, _system, prompt) {
      prompts.push(prompt);
      return schema.parse(Object.is(schema, DiagnosisSchema)
        ? { summary: "Scope unresolved", conclusion_status: "insufficient_evidence", severity: null, severity_reasoning: "Missing scope", root_causes: [], claims: [], mitigation_plan: [], missing_information: ["Scope"] }
        : { hypotheses: [], done: false, tool: "get_metrics", query: "", reason: "Inspect" });
    } };
    const result = await runInvestigation({ input: { raw_context: "", service: alert.service }, alert, initialEvidence: [alertEvidence(alert), original], model, adapter: { read } });
    expect(read).toHaveBeenCalledOnce();
    expect(result.trace.map(step => step.reason)).toEqual(["invalid_evidence", "duplicate"]);
    expect(result.evidence).toEqual([alertEvidence(alert), original]);
    expect(prompts.join("\n")).not.toContain("Private altered observation");
  });
  it("can gather valid evidence from another tool after rejecting a bad batch", async () => {
    const valid = evidenceItem({ ...future, id: "valid-log", kind: "log", observed_at: alert.at, text: "Connection timeout errors" });
    const forged = { ...valid, id: "forged", kind: "metric" as const, text: "Private forged observation" };
    const read = vi.fn(async (tool: string) => tool === "get_metrics" ? [forged] : [valid]);
    const model: InvestigationModel = { async call(schema, _system, prompt) {
      const history = JSON.parse(prompt).history as unknown[] | undefined;
      return schema.parse(Object.is(schema, DiagnosisSchema)
        ? { summary: "Timeouts observed; cause unresolved", conclusion_status: "tentative", severity: null, severity_reasoning: "Scope missing", root_causes: [], claims: [{ id: "c1", text: valid.text, kind: "observed", evidence_ids: [valid.id] }], mitigation_plan: [], missing_information: ["Scope"] }
        : { hypotheses: [], done: history!.length >= 2, tool: history!.length ? "get_logs" : "get_metrics", query: "", reason: "Use an independent check" });
    } };
    const result = await runInvestigation({ input: { raw_context: "", service: alert.service }, alert, initialEvidence: [alertEvidence(alert)], model, adapter: { read } });
    expect(read.mock.calls.map(([tool]) => tool)).toEqual(["get_metrics", "get_logs"]);
    expect(result.stop_reason).toBe("model_done");
    expect(result.evidence.map(item => item.id)).toEqual(["alert-context", valid.id]);
    expect(result.diagnosis.claims[0].evidence_ids).toEqual([valid.id]);
  });
  it("asks every step to rank origins before the saturation they cause, without naming a kind of fault", async () => {
    const systems: string[] = [];
    const answer = { summary: "Pool full", conclusion_status: "tentative", severity: null, severity_reasoning: "Scope missing", root_causes: [], mitigation_plan: [], missing_information: ["Scope"] };
    const model: InvestigationModel = { async call(schema, system) {
      systems.push(system);
      if (!Object.is(schema, DiagnosisSchema)) return schema.parse({ hypotheses: [], done: true, tool: "get_logs", query: "", reason: "Enough" });
      // The first answer cites unknown evidence, so that the correction prompt is used too.
      return schema.parse({ ...answer, claims: systems.length < 3 ? [{ id: "c1", text: "x", kind: "observed", evidence_ids: ["unknown"] }] : [] });
    } };
    await runInvestigation({ input: { raw_context: "", service: alert.service }, alert, initialEvidence: [alertEvidence(alert)], model, adapter: { read: async () => [] }, repairInvalid: true });
    expect(systems).toHaveLength(3);
    for (const system of systems) {
      expect(system).toContain("Order root_causes from the best to the weakest explanation");
      expect(system).toContain("If none does, rank the saturation itself first");
      expect(system).toContain("The size must fit too");
      // A hint about one evaluation case would make its score meaningless.
      expect(system).not.toMatch(/\bcache|hit ratio|redis/i);
    }
  });
  it("does not correct a rejected diagnosis unless asked, so evals measure first answers", async () => {
    const call = vi.fn(async (schema: unknown) => Object.is(schema, DiagnosisSchema)
      ? { summary: "x", conclusion_status: "tentative", severity: null, severity_reasoning: "", root_causes: [], claims: [{ id: "c1", text: "x", kind: "observed", evidence_ids: ["unseen"] }], mitigation_plan: [], missing_information: [] }
      : { hypotheses: [], done: true, tool: "get_metrics", query: "", reason: "" });
    await expect(runInvestigation({ input: { raw_context: "" }, alert, initialEvidence: [alertEvidence(alert)], model: { call } as InvestigationModel })).rejects.toBeInstanceOf(DiagnosisValidationError);
    expect(call).toHaveBeenCalledTimes(2);
  });
});

describe("sources that are not connected", () => {
  const answer = { summary: "Scope unresolved", conclusion_status: "insufficient_evidence", severity: null, severity_reasoning: "Missing scope", root_causes: [], claims: [], mitigation_plan: [], missing_information: ["Scope"] };
  const metric = evidenceItem({ ...future, id: "metric-1", observed_at: alert.at, available_at: alert.at, text: "error_ratio = 9 %" });
  const recorder = () => {
    const calls: { kind: string; system: string; prompt: Record<string, unknown> }[] = [];
    const model: InvestigationModel = { async call(schema, system, prompt) {
      const kind = Object.is(schema, DiagnosisSchema) ? "diagnosis" : "plan";
      calls.push({ kind, system, prompt: JSON.parse(prompt) });
      return schema.parse(kind === "diagnosis" ? answer : { hypotheses: [], done: true, tool: "get_metrics", query: "", reason: "Enough" });
    } };
    return { calls, model };
  };
  it("reads the overview before planning and names what is missing", async () => {
    const { calls, model } = recorder(), read = vi.fn(async () => [metric]);
    const unavailable = { get_deploy_history: "No deploy history source is connected" };
    const result = await runInvestigation({ input: { raw_context: "", service: alert.service }, alert, initialEvidence: [alertEvidence(alert)], model, adapter: { read, sources: () => ({ overview: ["get_metrics"], unavailable }) } });
    expect(read).toHaveBeenCalledOnce();
    expect(calls.map(c => c.kind)).toEqual(["plan", "diagnosis"]);
    expect(JSON.stringify(calls[0].prompt.evidence)).toContain("error_ratio = 9 %");
    for (const c of calls) expect(c.prompt.unavailable_tools).toEqual([{ tool: "get_deploy_history", reason: unavailable.get_deploy_history }]);
    expect(calls[0].system).toContain("never choose one");
    expect(result.stop_reason).toBe("model_done");
  });
  it("skips planning when metrics are the only source, but not when reading them failed", async () => {
    const unavailable = { get_logs: "none", get_deploy_history: "none", search_runbooks: "none" };
    const kinds = async (read: () => Promise<typeof metric[]>) => {
      const { calls, model } = recorder();
      await runInvestigation({ input: { raw_context: "", service: alert.service }, alert, initialEvidence: [alertEvidence(alert)], model, adapter: { read, sources: () => ({ overview: ["get_metrics"], unavailable }) } });
      return calls.map(c => c.kind);
    };
    expect(await kinds(async () => [metric])).toEqual(["diagnosis"]);
    expect(await kinds(async () => { throw new Error("timeout"); })).toEqual(["plan", "diagnosis"]);
  });
  it("does not plan for a deploy history that was already read, but does when reading it failed", async () => {
    const deploy = evidenceItem({ ...metric, id: "deploy-1", kind: "deploy", text: "No new version was seen" });
    const kinds = async (readDeploys: () => typeof metric) => {
      const { calls, model } = recorder();
      await runInvestigation({ input: { raw_context: "", service: alert.service }, alert, initialEvidence: [alertEvidence(alert)], model, adapter: {
        read: async tool => [tool === "get_metrics" ? metric : readDeploys()], sources: () => ({ overview: ["get_metrics", "get_deploy_history"], unavailable: { get_logs: "none", search_runbooks: "none" } }) } });
      return calls.map(c => c.kind);
    };
    expect(await kinds(() => deploy)).toEqual(["diagnosis"]);
    expect(await kinds(() => { throw new Error("timeout"); })).toEqual(["plan", "diagnosis"]);
  });
  it("goes straight to one diagnosis for a pasted incident with nothing connected", async () => {
    const { calls, model } = recorder();
    const result = await runInvestigation({ input: { raw_context: "Timeouts since 10:00", service: alert.service }, alert, initialEvidence: [alertEvidence(alert)], model, allowInternalKb: false });
    expect(calls.map(c => c.kind)).toEqual(["diagnosis"]);
    expect(result).toMatchObject({ stop_reason: "single_pass", trace: [], steps: 0 });
  });
  it("leaves adapters that do not describe their sources unchanged", async () => {
    const { calls, model } = recorder(), read = vi.fn(async () => [metric]);
    await runInvestigation({ input: { raw_context: "" }, alert, initialEvidence: [alertEvidence(alert)], model, adapter: { read } });
    expect(read).not.toHaveBeenCalled();
    expect(calls[0].prompt).not.toHaveProperty("unavailable_tools");
  });
});
