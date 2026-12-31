# Live fault evaluation, 2026-12-19

**Question:** can the investigator find an injected fault when it reads real Prometheus and Loki servers, and is the agent loop better than one call that sees everything?

## Result

Ten fault cases and two healthy controls, up to three repeats each, `deepseek-flash`:

| Version | Top-1 cause | Top-3 cause | Faults withheld | Median time | Mean estimated cost |
|---|---:|---:|---:|---:|---:|
| Agent, before fixes | 16/29 | 17/29 | 3 | 9.8 s | $0.0106 |
| Agent, after fixes | 24/29 | 27/29 | 1 | 9.7 s | $0.0082 |
| Single call with all evidence | 24/30 | 27/30 | 0 | 4.0 s | $0.0023 |

**The agent loop did not beat a single call.** On this small catalog they found about the same number of causes, while the single call took less than half the time and about a quarter of the cost. A loop may pay off when the evidence is too large for one prompt; this test does not show that.

No run marked a wrong cause as `supported`. That says little about calibration: in the last two rows no run marked any cause as `supported`, right or wrong (68 runs with the controls, counted in the local trial records; the published file does not hold this status). Given only the alert, with no telemetry, the model named no cause in any of 9 development faults.

## What the test found

1. **Hidden metrics.** An unfiltered metric read exceeded the observation budget, and the metrics listed last were dropped. Cache and database metrics were never seen, so their faults were blamed on the connection pool. Steady metrics are now summarized together and changed metrics are listed first.
2. **Correct claims rejected.** The adapter repeated the service label in each metric name. Claims with correct values then failed the exact-match check, and the whole diagnosis was withheld. The adapter now omits that label; the check itself was not loosened.

## Still failing

- `invoices` (cache failure): all versions ranked connection-pool exhaustion first in every repeat. The cache hit ratio fell from 94% to 35%, but the logs mention only the pool. A change for this was made on 2026-12-31 and is **not measured yet**, see below.
- Healthy controls: 3 of 5 agent runs after the fixes were withheld for missing citations. The single call answered all 4 of its control runs with insufficient evidence.
- The agent spends a step on deploy history, which has no live source, and then often lists a bad deploy as a secondary hypothesis. Since then, a [deploy history](../../docs/self-hosting.md#deploy-history) can be connected. Its effect on the diagnoses has not been measured.

## Follow-up, 2026-12-31: causes hidden behind a full pool

**No model has run with this change. Whether it helps is unknown.** The results above are from before it.

What the reads show, printed with `--evidence` from real Prometheus and Loki servers, without a model:

- **The cache value was not missing.** The general read held it, with a value that a claim can cite. The evidence was the same on 2026-12-19 and in the code just before this change, so nothing in between affects this case.
- **The logs alone do not explain it.** `wallet` has the same pool error, and there the single call also blamed the pool in all three repeats, although query latency had risen from 0.02 s to 2.2 s. The agent got `wallet` right.
- **Nothing told the model how to rank.** The instructions never said that the order of causes matters, or that a full pool can be the effect of an earlier change. This is the likely main reason. It is an inference: only a run with a model can confirm it.
- **The cache change was understated.** Changed metrics are sorted by relative change. The hit ratio fell by 63%, the smallest of the five changes, so it came last. But misses rose from 6% to 65%, about ten times. When details do not fit the size limit, the last metric loses the value that a claim can cite. `invoices` was 14 characters below that limit, so a longer service name was enough. A fall from 94% to 80% was even listed as steady.

What changed:

1. The instructions ask for causes in order, best explanation first. Before a full pool, queue, worker set or CPU is ranked first, every other changed signal must be compared as its possible origin. If none explains it, the full resource stays first. The text names no cache and no evaluation case.
2. A percentage that falls by at least 5 points also counts by what is missing to 100%. The cache is now second in `invoices`.

`holdout2` has ten new faults and two healthy controls, written before any model saw them. In six faults the logs name only a symptom. In four the full resource is the real origin, to show if the new instructions make the model blame other signals too often. The author knew the change when writing them, so they are unseen by the model, not independent.

To measure it, run the same cases on the code before and after. By the earlier means each run should cost about $0.40. Each stops at an estimated $0.60, so both together cost at most about $1.20:

```bash
BACKENDS="--prometheus=$PWD/prometheus --promtool=$PWD/promtool --loki=$PWD/loki"
npm run evals:live -- --id=ranking-after --set=holdout2 --arms=agentic,full --repeats=3 --max-usd=0.60 $BACKENDS

git worktree add --detach ../ranking-before e9161b1
cp scripts/run-evals-live.ts ../ranking-before/scripts/ && cp .env.local ../ranking-before/
cd ../ranking-before && npm ci
npm run evals:live -- --id=ranking-before --set=holdout2 --arms=agentic,full --repeats=3 --max-usd=0.60 $BACKENDS
```

Compare `top1` for both, and look at `loyalty`, `returns`, `stock` and `geocode` separately: a loss there means that the change only moved the error.

## Method

- Each fault changes generated metrics and logs for one service. The data is stored in local Prometheus and Loki servers and read through the production adapter.
- Every service gets the same alert text, the same metric names and the same routine logs. Several faults also raise secondary symptoms, such as pool use.
- The injected fault is the ground truth. A separate model call maps each hypothesis to a fixed label without seeing the fault, service or version.
- Withheld diagnoses count as misses.

## Limits

- The faults are simulated and were written by the same author as the fixes. They are cleaner than real incidents.
- The holdout cases were written before the first fix was evaluated. They were run again after the second fix, so they are no longer unseen. The second problem was diagnosed on development cases.
- Repeats of one case are not independent, so there are effectively ten fault cases. Small differences between versions mean little.
- The spending cap stopped 5 of 108 planned trials in the last repeat.
- The label classifier is from the same model family as the investigator. No human has reviewed the labels independently.
- Costs are estimates at peak, cache-miss prices, not invoices.

Per-case labels: [`evals/public/live-faults.json`](../../evals/public/live-faults.json).

## Reproduce

Download the Prometheus and Loki release binaries, set `DEEPSEEK_API_KEY` in `.env.local`, then run:

```bash
npm run evals:live -- --id=my-run --set=holdout --max-usd=0.30 \
  --prometheus=./prometheus --promtool=./promtool --loki=./loki
```
