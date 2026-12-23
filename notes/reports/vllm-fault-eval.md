# Can the investigator diagnose a stuck vLLM server?

Yes, if it can see whether requests turn into tokens. With only the usual API signals it did not blame the server, but it also did not claim that all was well: it said the evidence was not enough.

## Setup

- **Faults:** `/metrics` recordings from a real vLLM 0.35.0 server, from [inference-outage-lab](https://github.com/YanpengQi7/inference-outage-lab). The engine or the whole process was frozen with `SIGSTOP`, or the server got too much load.
- **Path:** recordings are loaded into Prometheus 3.17.0 and read through the production adapter and investigator. No logs, deploy history or runbooks were available.
- **Model:** `claude-opus-5-6` through isolated `claude -p` calls, with no tools and no project files. One correction of an invalid answer is allowed, as in the app.
- **Alert, the same for every case:** users say chat replies are slow or never arrive. It is read 90 seconds into the fault.
- **Score:** a separate call labels each proposed cause without seeing the case. A hit means the first cause has the right label.

Three sets of signals were compared:

| Set | Signals |
| --- | --- |
| `api-only` | `/metrics` up, `/health`, running, waiting, all HTTP responses by status, first-token p99 |
| `api-by-path` | the same, but HTTP responses count only the completion endpoints |
| `engine` | `api-only` plus tokens per second, first tokens per second, and a `/health_generate` check |

## Results

First cause correct, 3 repeats each:

| Case | `api-only` | `api-by-path` | `engine` |
| --- | --- | --- | --- |
| Engine stuck, nothing shown as running | **0/3** | 3/3 | 3/3 |
| Engine stuck, 2 requests shown as running | 3/3 | 3/3 | 3/3 |
| Whole server frozen | 3/3 | 3/3 | 3/3 |
| Overload | 3/3 | 3/3 | 3/3 |
| Healthy server, same alert | 2/3 | 3/3 | 3/3 |

- **The miss:** with `api-only`, the first guess was that requests never reached the server. A stuck engine was always the second guess. The model noted that the 200 responses might be only health checks, which that query cannot rule out.
- **The smallest fix:** count only completion requests. Then "200 responses but no first tokens" is visible.
- **What the engine signals add:** certainty. For the stuck engine, `api-by-path` answers were still `insufficient_evidence` with no severity. `engine` answers were `tentative`.
- No wrong cause was ever marked `supported`. No correct one was either.

## Use it

`evals/vllm-engine.config.json` works as a `TELEMETRY_CONFIG`. Change the `service` label to match your Prometheus. `health_check` and `generate_check` need a blackbox exporter with a `probe` label. If you have one, also limit `http_responses` to the completion endpoints, as `evals/vllm-api-by-path.config.json` does.

## Limits

- Five cases from four recordings. Repeats of one case are not independent, so read this as five results, not 45.
- `api-by-path` was added after a 10-trial pilot showed the miss. It has not been tested on unseen faults.
- The healthy case has no earlier baseline, because it is read before the fault.
- The labels come from the same model as the diagnosis. No one else has reviewed them.
- `SIGSTOP` on a Mac is not a real GPU hang.

Per-trial answers and evidence: [`evals/public/vllm-faults.json`](../../evals/public/vllm-faults.json).

## Reproduce

```bash
npm run evals:vllm -- --id=my-run --repeats=3 --recordings=../inference-outage-lab/slo/recorded \
  --prometheus=./prometheus --promtool=./promtool
```

It needs a signed-in `claude` command and uses that account's limits.
