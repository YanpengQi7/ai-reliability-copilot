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

- `invoices` (cache failure): all versions ranked connection-pool exhaustion first in every repeat. The cache hit ratio fell from 94% to 35%, but the logs mention only the pool. A change for this was made on 2026-12-31 and measured on other cases, with a mixed result, see below. `invoices` itself was not run again.
- Healthy controls: 3 of 5 agent runs after the fixes were withheld for missing citations. The single call answered all 4 of its control runs with insufficient evidence.
- The agent spends a step on deploy history, which has no live source, and then often lists a bad deploy as a secondary hypothesis. Since then, a [deploy history](../../docs/self-hosting.md#deploy-history) can be connected. Its effect on the diagnoses has not been measured.

## Follow-up, 2026-12-31: causes hidden behind a full pool

**Measured on 2026-12-31: the change is a trade, not a clear gain.** A [second change](#second-change-2026-12-31-the-size-must-fit-too) on the same day fixes most of the loss. It helps the weaker model rank an origin hidden behind a full pool first. It also makes that model blame small, unrelated changes when the full pool is the real origin. The stronger model did not need the change. The results are [below](#measured-before-and-after). The results above are from before the change and from another model, so do not compare them with these.

What the reads show, printed with `--evidence` from real Prometheus and Loki servers, without a model:

- **The cache value was not missing.** The general read held it, with a value that a claim can cite. The evidence was the same on 2026-12-19 and in the code just before this change, so nothing in between affects this case.
- **The logs alone do not explain it.** `wallet` has the same pool error, and there the single call also blamed the pool in all three repeats, although query latency had risen from 0.02 s to 2.2 s. The agent got `wallet` right.
- **Nothing told the model how to rank.** The instructions never said that the order of causes matters, or that a full pool can be the effect of an earlier change. This is the likely main reason. The measurement supports it: in `delivery` and `coupons` both versions read the same evidence, and only the instructions differ.
- **The cache change was understated.** Changed metrics are sorted by relative change. The hit ratio fell by 63%, the smallest of the five changes, so it came last. But misses rose from 6% to 65%, about ten times. When details do not fit the size limit, the last metric loses the value that a claim can cite. `invoices` was 14 characters below that limit, so a longer service name was enough. A fall from 94% to 80% was even listed as steady.

What changed:

1. The instructions ask for causes in order, best explanation first. Before a full pool, queue, worker set or CPU is ranked first, every other changed signal must be compared as its possible origin. If none explains it, the full resource stays first. The text names no cache and no evaluation case.
2. A percentage that falls by at least 5 points also counts by what is missing to 100%. The cache is now second in `invoices`.

`holdout2` has ten new faults and two healthy controls, written before any model saw them. In six faults the logs name only a symptom. In four the full resource is the real origin, to show if the new instructions make the model blame other signals too often. The author knew the change when writing them, so they are unseen by the model, not independent.

### Measured before and after

Before is `e9161b1`, after is `2defb89`. Both ran at the same time with the same script, cases and settings, three repeats each, through isolated `claude -p` calls. The number is how often the injected fault was ranked first. Withheld answers count as misses.

| Model | Version | All faults, before | All faults, after | Origin hidden, before | Origin hidden, after | Full resource is the origin, before | Full resource is the origin, after |
|---|---|---:|---:|---:|---:|---:|---:|
| Opus 5.6 | Agent | 30/30 | 29/30 | 18/18 | 18/18 | 12/12 | 11/12 |
| Opus 5.6 | Single call | 29/30 | 28/30 | 17/18 | 16/18 | 12/12 | 12/12 |
| Haiku 5.5 | Agent | 23/30 | 26/30 | 14/18 | **18/18** | 9/12 | 8/12 |
| Haiku 5.5 | Single call | 20/30 | 22/30 | 10/18 | **17/18** | 10/12 | **5/12** |

The four cases where the full resource is the real origin, right answers of three:

| Model | Version | `loyalty` | `returns` | `stock` | `geocode` |
|---|---|---:|---:|---:|---:|
| Opus 5.6 | Agent | 3 → 3 | 3 → 3 | 3 → 2 | 3 → 3 |
| Opus 5.6 | Single call | 3 → 3 | 3 → 3 | 3 → 3 | 3 → 3 |
| Haiku 5.5 | Agent | 3 → 3 | 3 → 1 | 3 → 2 | 0 → 2 |
| Haiku 5.5 | Single call | 2 → 1 | 3 → 2 | 3 → 0 | 2 → 2 |

- **Opus 5.6 had no room to improve.** It ranked every hidden origin first without the change. Its three misses in the single call are withheld answers with a wrong citation, not wrong rankings. Its one wrong ranking came after the change: in `stock` it blamed a hit ratio that fell from 94% to 90%.
- **Haiku 5.5 now ranks the hidden origins first.** `billing`, `delivery` and `coupons` went from 6 of 18 to 18 of 18 over both versions.
- **It already named them.** Haiku 5.5 had the right cause among its first three in 55 of 60 runs, before and after. For the hidden origins it was 35 of 36 both times. The change moves the order of the causes, not which causes are found. The old instructions did not say that the order matters.
- **Haiku 5.5 now overcorrects.** On the three cases with a full pool as the origin it fell from 17 of 18 to 9 of 18. The fourth case, `geocode`, went from 2 of 6 to 4 of 6. Two of the nine misses are withheld answers. The other seven rank a small change first: the cache in `stock`, slower queries in `returns`, more traffic in `loyalty`. Several of these answers say themselves that the change looks too small to fill the pool, and still rank it first.
- The instructions ask whether another signal explains more demand. They do not say that the size of the change must fit. This was the likely reason. A [second change](#second-change-2026-12-31-the-size-must-fit-too) adds this and was tested on new cases.
- No run marked a wrong cause as `supported`, and no healthy control got a supported cause. No trial failed or was cut off: all 288 finished. Eight fault trials were withheld, three before and five after.
- Not planned, seen afterwards: Opus 5.6 called its fault diagnoses `insufficient_evidence` in 30 of 60 runs before the change and in none after. The healthy controls stayed at `insufficient_evidence`.

The plan was fixed before the first run: Opus 5.6 first, and Haiku 5.5 only if Opus was already near the maximum.

Limits of this measurement:

- There are ten fault cases. Repeats are not independent, so a difference of two or three runs in a total means little. The split shows more than the totals.
- With each case counted once, no difference is clear of chance. An exact sign-flip test over the cases, Haiku 5.5 with the agent and the single call together, gives p = 0.25 for the hidden origins, 0.38 for the full resources and 0.68 for all ten.
- The default model of the app and the CLI, `deepseek-flash`, was not run with the new instructions.
- A rejected answer was withheld at once here. The app and the CLI let the model correct it once, so they can withhold fewer.
- The Claude command sets no temperature and adds a short note with the date and system to each call. This was the same for both versions.
- Opus 5.6 also assigned the labels, without seeing the case, model or version. Claude also read the first hypotheses of the Haiku runs for the cases that moved, and found no wrong label. No human has reviewed them.
- One author wrote the change and the cases.
- These cases are now seen. Write new ones before you test another change to the prompt.

All trials, with hypotheses and labels: [`evals/public/live-faults-ranking.json`](../../evals/public/live-faults-ranking.json). To repeat it:

```bash
BACKENDS="--prometheus=$PWD/prometheus --promtool=$PWD/promtool --loki=$PWD/loki"
npm run evals:live -- --id=ranking-after --set=holdout2 --arms=agentic,full --repeats=3 --model=claude-haiku-5-5 $BACKENDS

git worktree add --detach ../ranking-before e9161b1
cp scripts/run-evals-live.ts scripts/claude-cli.ts ../ranking-before/scripts/
cd ../ranking-before && npm ci
npm run evals:live -- --id=ranking-before --set=holdout2 --arms=agentic,full --repeats=3 --model=claude-haiku-5-5 $BACKENDS
```

## Second change, 2026-12-31: the size must fit too

**This fixes most of the overcorrection above.** The instructions now ask how many times the demand or the time of use grew, and how many times the use of the resource grew. A change that is too small to fill the resource goes after the full resource, as a contributor.

`holdout3` has 14 new faults and two healthy controls. In six faults another signal moved enough to fill the resource. In eight the resource is the origin and another signal moved a little. The cases and the rule for keeping the change were committed (`70336d7`) before the new instructions (`4e0c972`), and the wording was not changed after that commit. It was tried once on the seen `holdout2` cases.

The number is how often the injected fault was ranked first, three repeats, withheld answers count as misses:

| Model | Instructions | Origin elsewhere | Resource is the origin | All faults | Withheld |
|---|---|---:|---:|---:|---:|
| Haiku 5.5 | No ranking (`e9161b1`) | 18/36 | 41/48 | 59/84 | 0 |
| Haiku 5.5 | First change (`1ceac7e`) | 36/36 | 28/48 | 64/84 | 2 |
| Haiku 5.5 | **With size** (`4e0c972`) | 34/36 | **43/48** | **77/84** | 7 |
| Opus 5.6 | First change (`1ceac7e`) | 36/36 | 42/48 | 78/84 | 0 |
| Opus 5.6 | **With size** (`4e0c972`) | 36/36 | **48/48** | **84/84** | 0 |

- **The rule was met.** It asked for more right answers from Haiku 5.5 where the resource is the origin, at most 2 of 36 lost elsewhere, and at most 2 lost by Opus 5.6. Haiku 5.5 lost exactly 2, so this was at the limit.
- **No wrong cause was ranked first with the new instructions**, by either model. With the first change it was 18 times for Haiku 5.5 and 6 times for Opus 5.6.
- **`seats` misled both models before.** A hit ratio that fell from 94% to 89% was blamed for a full pool in all 12 runs. Now it is 0 of 12.
- **The cost: Haiku 5.5 withheld more answers, 7 instead of 2.** All its remaining misses are withheld answers. Six of the seven were rejected for a calculation in a claim. The new instructions ask for a comparison of sizes, so this is a likely side effect. It is not tested. The app and the CLI let the model correct a rejected answer once; this test did not.
- No run marked a wrong cause as `supported`, and no healthy control got a supported cause. All 480 trials finished.

Limits:

- With each case counted once, the gain is not clear of chance. An exact sign-flip test over the cases, Haiku 5.5 with the agent and the single call together, gives p = 0.06 where the resource is the origin and p = 0.11 for all 14. For Opus 5.6 the whole gain is one case, `seats`.
- `deepseek-flash`, the default model of the app and the CLI, was not run.
- The same author wrote the change and the cases, and knew the change when writing them. Real incidents are less clean: there the size of an effect often does not follow the size of its cause.
- Opus 5.6 assigned the labels. Claude also read the first hypotheses of the misses and of the right answers for the full resources. One label for the first change (`audit`, "other") could also count as right. No human has reviewed them.
- `holdout3` is now seen. Write new cases before the next change.

All trials: [`evals/public/live-faults-size.json`](../../evals/public/live-faults-size.json). To repeat it, use the commands above with `--set=holdout3`, on `1ceac7e` and `4e0c972`. The older commits need `scripts/run-evals-live.ts` and `scripts/claude-cli.ts` from `4e0c972`.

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

Download the Prometheus and Loki release binaries, then run:

```bash
npm run evals:live -- --id=my-run --set=holdout \
  --prometheus=./prometheus --promtool=./promtool --loki=./loki
```

It needs a signed-in `claude` command and uses that account's limits. The 2026-12-19 results used `--model=deepseek-flash --max-usd=0.30`, which needs `DEEPSEEK_API_KEY` in `.env.local`.
