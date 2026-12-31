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

- `invoices` (cache failure): all versions ranked connection-pool exhaustion first in every repeat. The cache hit ratio fell from 94% to 35%, but the logs mention only the pool.
- Healthy controls: 3 of 5 agent runs after the fixes were withheld for missing citations. The single call answered all 4 of its control runs with insufficient evidence.
- The agent spends a step on deploy history, which has no live source, and then often lists a bad deploy as a secondary hypothesis. Since then, a [deploy history](../../docs/self-hosting.md#deploy-history) can be connected. Its effect on the diagnoses has not been measured.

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
