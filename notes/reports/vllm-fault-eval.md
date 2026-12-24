# Can the investigator diagnose a stuck vLLM server?

Yes, if something checks that the engine itself still answers. Signals from the API side alone often point away from the server. With that check connected, a fixed rule of four lines gets every case right too, so these cases do not show that a model is needed. The test also found a bug in our own adapter, which hid that check from the model.

## Setup

- **Faults:** `/metrics` recordings from a real vLLM 0.35.0 server, from [inference-outage-lab](https://github.com/YanpengQi7/inference-outage-lab).
- **Path:** recordings are loaded into Prometheus 3.17.0 and read through the production adapter and investigator. No logs, deploy history or runbooks were available.
- **Model:** `claude-opus-5-6` through isolated `claude -p` calls, with no tools and no project files. One correction of an invalid answer is allowed, as in the app.
- **Alert, the same for every case:** users say chat replies are slow or never arrive.
- **Score:** a separate call labels each proposed cause without seeing the case. A hit means the first cause has the right label.

| Signal set | Signals |
| --- | --- |
| `api-only` | `/metrics` up, `/health`, running, waiting, all HTTP responses by status, first-token p99 |
| `api-by-path` | the same, but HTTP responses count only the completion endpoints |
| `engine` | `api-only` plus tokens per second, first tokens per second, and a `/health_generate` check |

The first five cases were used while building the test. The answers for the other six were committed before any of them was diagnosed (`evals/vllm-holdout-plan.json`).

## Results

First cause correct, out of 3 repeats:

| Case | `api-only` | `api-by-path` | `engine` | `engine`, adapter fixed |
| --- | --- | --- | --- | --- |
| Engine stuck, nothing shown as running | 0 | 3 | 3 | 3 |
| Engine stuck, 2 requests shown as running | 3 | 3 | 3 | 3 |
| Whole server frozen | 3 | 3 | 3 | 3 |
| Overload | 3 | 3 | 3 | 3 |
| Healthy server, same alert | 2 | 3 | 3 | 3 |
| *New:* engine stuck, no traffic | **0** | **0** | 3 | 3 |
| *New:* engine stuck for only 35 seconds | **0** | **0** | **1** | 3 |
| *New:* engine process killed | 3 | 3 | 3 | 3 |
| *New:* requests stop arriving, server healthy | 3 | 2 | 3 | 3 |
| *New:* KV cache full | 3 | 3 | not run | 3 |
| *New:* very long prompts | 3 | 3 | 3 | 3 |

- **A better query was not enough.** On the first five cases, counting only completion requests fixed the one miss. On the new cases it did not help: it needs traffic, and it needs the fault to be older than the 1 minute window.
- **The generate check is what separates the cases.** A stuck engine with no traffic and a healthy server with no traffic look the same from the API side.
- **The adapter was dropping it.** A service with no earlier data has no "steady" metrics, so all nine were written out in full. They did not fit the observation budget, and the last three were dropped, the generate check among them. The investigator was told that records were omitted, but in two of three runs it did not find them. The adapter now shortens records instead of dropping them.
- **No answer was ever marked `supported`, so this says little about calibration.** Of all 173 published answers, 86 are `tentative`, and each of those has the right first cause. The other 87 are `insufficient_evidence`: 66 have the right first cause and 21 do not (19 here, 2 in the single runs below). No wrong cause was presented as certain, but neither was any right one. A model that never says `supported` gives little evidence that it knows when it is right.

## Would a fixed rule do as well?

Yes, with the `engine` signals. This rule was scored on the same published evidence, without any model call. The first line that matches decides:

1. `metrics_endpoint_up` is 0: `server_down`
2. `generate_check` is 0: `engine_stuck`
3. `requests_waiting` is above 0: `overload`
4. anything else: `no_fault`

| Signal set | Cases the rule gets right | Rule, per answer's evidence | Model, same evidence |
| --- | --- | --- | --- |
| `api-only` | 7 of 11 | 21 of 33 | 23 of 33 |
| `api-by-path` | 7 of 11 | 21 of 33 | 26 of 33 |
| `engine` | 9 of 10 | 28 of 30 | 28 of 30 |
| `engine`, adapter fixed | **11 of 11** | 33 of 33 | 33 of 33 |
| `engine`, the four single runs in the next section | **11 of 11** | 44 of 44 | 42 of 44 |

A case counts only if the rule is right on every evidence set published for it. The model column counts right first causes, as above.

- **The rule was written after the cases and their answers were known.** Its 11 of 11 is not a blind result. It can only name the four answers these cases have, and it says nothing about other faults.
- **These cases do not show that a model is needed.** With the `engine` signals the rule matches the best model result.
- **The finding that stands is which signal separates the faults.** The rule finds a stuck engine only through `generate_check`. Without that signal it misses all four stuck cases, which is the whole difference between 7 and 11.
- **With the API signals the model was right more often than this rule.** The rule has no line for a stuck engine there, and no rule was written for those signals. So this does not show that a model is needed there either.
- **The overload line is crude.** Any waiting request counts. No case has a healthy server with a short queue, so that mistake would not show here.
- Before the adapter fix, the rule and the model got the 35 second case right in the same single run. It is the one where a second metric read brought the check back.

Reproduce with `npm run evals:vllm-rule`. It reads only the published file.

## Does planning help here?

No. On 2026-12-23 the same 11 cases ran once each with the `engine` signals:

| Version | Right cause first | Median time | Model calls |
| --- | --- | --- | --- |
| Reads metrics first, then plans (Opus 5.6) | 11 of 11 | 37.5s | 2 to 4 |
| One call with all metrics (Opus 5.6) | 10 of 11 | 22.4s | 1, or 2 with a correction |
| **Now:** plans only if another source is connected (Opus 5.6) | 11 of 11 | 21.5s | 1, or 2 with a correction |
| The same with Haiku 5.5 | 10 of 11 | 23.0s | 1, or 2 with a correction |

- None of these four versions reads sources that are not connected. In the 129 earlier runs above, every run tried logs and 122 tried deploy history, about two failed reads per run.
- Both misses are the healthy server. One answer listed no cause at all, which is reasonable but counts as a miss here.
- With one run per case, 10 and 11 are not a real difference.
- This says nothing about investigations with logs connected. They still plan, and that was not measured.

## Use it

Follow [Connect a vLLM server](../../docs/vllm.md). On 2026-12-23 its exact settings were run against a real vLLM server: `generate_check` went from 1 to 0 after the engine was frozen, while `metrics_endpoint_up` stayed 1.

## Limits

- Eleven cases from ten recordings, each made once. Repeats of one case are not independent, so read this as eleven results.
- The 35 second case led to the adapter fix, so its 3 of 3 afterwards is not an unseen result.
- The two API sets were not run again after the fix, except that the KV cache case ran only then. Their six signals always fit the budget, so the fix does not change what they show.
- The model was called through Claude Code, not through this app's own Anthropic API path. That path has not been tested with real calls.
- The labels come from the same model as the diagnosis. No one else has reviewed them.
- `SIGSTOP` on a Mac is not a real GPU hang. The model served is very small.
- The `engine` set contains a check made for this fault. The result says the check is worth having and that the investigator uses it, not that the model finds hidden faults.

Per-trial answers and evidence: [`evals/public/vllm-faults.json`](../../evals/public/vllm-faults.json).

## Reproduce

```bash
npm run evals:vllm -- --id=my-run --set=holdout --repeats=3 --recordings=../inference-outage-lab/slo/recorded \
  --prometheus=./prometheus --promtool=./promtool
```

It needs a signed-in `claude` command and uses that account's limits.
