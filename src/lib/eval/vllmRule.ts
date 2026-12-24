// A fixed rule scored on the published vLLM evidence, as a baseline without a model.
// It was written after the cases and their answers were known, so its score is not a blind result.

export type VllmRow = { arm: string; recording: string; service: string; truth: string; labels: string[]; evidence: string[] };
export type VllmRun = { id: string; adapter: string; rows: VllmRow[] };

/** The current value of a signal in the evidence text the model was given; undefined when it is not there. */
export function currentValue(evidence: string[], signal: string): number | undefined {
  // Detailed records say `name{labels} = 1 bool (window now)`, summaries `name{labels} 1 bool (was 1)`.
  const pattern = new RegExp(`(?:^|[:;] )${signal}(?:\\{[^}]*\\})? (?:= )?(\\S+)`, "g");
  const values = new Set(evidence.flatMap(text => [...text.matchAll(pattern)].map(match => Number(match[1]))).filter(Number.isFinite));
  if (values.size > 1) throw new Error(`${signal} has several current values: ${[...values].join(", ")}`);
  return [...values][0];
}

/** A missing signal never matches, so without the generate check a stuck engine cannot be found. */
export function ruleLabel(evidence: string[]): string {
  if (currentValue(evidence, "metrics_endpoint_up") === 0) return "server_down";
  if (currentValue(evidence, "generate_check") === 0) return "engine_stuck";
  if ((currentValue(evidence, "requests_waiting") ?? 0) > 0) return "overload";
  return "no_fault";
}

/** Names follow the columns of notes/reports/vllm-fault-eval.md. */
function column(run: VllmRun, row: VllmRow): string {
  if (row.arm !== "engine") return row.arm;
  return { "before-fix": "engine", "after-fix": "engine, adapter fixed" }[run.adapter] ?? "engine, single runs";
}

export type RuleScore = { column: string; cases: number; ruleCases: number; answers: number; rule: number; model: number; missed: string[] };

/** Scores the rule and the published answers on the same evidence, one evidence set per answer. */
export function scoreRule(runs: VllmRun[]): RuleScore[] {
  const columns = new Map<string, { id: string; rule: boolean; model: boolean }[]>();
  for (const run of runs) for (const row of run.rows) {
    const name = column(run, row);
    if (!columns.has(name)) columns.set(name, []);
    // One recording serves two cases, so the recording alone does not name a case.
    columns.get(name)!.push({ id: `${row.recording} (${row.truth})`, rule: ruleLabel(row.evidence) === row.truth, model: row.labels[0] === row.truth });
  }
  return [...columns].map(([name, answers]) => {
    const ids = [...new Set(answers.map(a => a.id))];
    // A case counts only when the rule is right on every evidence set published for it.
    const missed = ids.filter(id => answers.some(a => a.id === id && !a.rule));
    return { column: name, cases: ids.length, ruleCases: ids.length - missed.length, answers: answers.length, rule: answers.filter(a => a.rule).length, model: answers.filter(a => a.model).length, missed };
  });
}
