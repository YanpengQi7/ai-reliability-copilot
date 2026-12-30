# vLLM

vLLM can look healthy while its engine is stuck: `/health` says 200 and nothing is queued. There are two ways to notice it here. The first needs nothing but Node.js. The second keeps history and lets a model investigate.

## Check a server now

```bash
curl -fsSLO https://raw.githubusercontent.com/YanpengQi7/ai-reliability-copilot/main/cli/bin/vllm.mjs
node vllm.mjs http://localhost:8000
```

Give it the address of a server, not of a gateway in front of several. You can name several servers at once. In a clone or with `sre-copilot-cli` 0.3.0 or later, the same command is `sre vllm`.

| Verdict | What it saw | Exit code |
| --- | --- | --- |
| `NO PROBLEM FOUND` | the engine answers, nothing waits | 0 |
| `ENGINE STUCK` | the API server answers, the engine does not, and no tokens are made | 2 |
| `ENGINE SLOW` | the engine did not answer in time, but tokens are made; or its check passes, but a real token never came | 2 |
| `NOT READY` | the server says so itself, or the engine does not answer and has made fewer than 10 tokens since it started | 2 |
| `ENGINE DEAD`, `ENGINE FAILING`, `SLEEPING` | the server says so itself | 2 |
| `OVERLOAD` | the engine works, and requests wait at each of 5 reads in about 8 seconds | 2 |
| `QUEUE NOT MOVING` | the engine answers, requests wait, and no tokens are made | 2 |
| `MAYBE STUCK` | no `/health_generate`; requests run, and no tokens are made | 2 |
| `SERVER NOT ANSWERING`, `SERVER DOWN` | nothing answers, or the connection is refused | 2 |
| `UNKNOWN`, `UNREACHABLE`, `NOT VLLM` | not enough to decide | 4 |

### In Docker or Kubernetes, without Node.js

Download `vllm.mjs` as above. These commands run it in a small `node:22-alpine` container, next to vLLM.

**Docker.** Replace `vllm` with the name of your container:

<!-- tested: docker -->
```bash
docker run --rm -i --network container:vllm node:22-alpine \
  node --input-type=module - http://localhost:8000 < vllm.mjs
```

**Kubernetes, once.** Replace `model` with the name of your Service, and 8000 with the port of the pods:

<!-- tested: one-off pod -->
```bash
kubectl run vllm-check --rm -i --restart=Never --image=node:22-alpine -- \
  node --input-type=module - $(kubectl get endpointslices -l kubernetes.io/service-name=model \
    -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}:8000 {end}') < vllm.mjs
```

It checks each pod behind the Service on its own, also the pods that are not ready. A check through the Service would reach only one of them, and never a pod that is not ready. `kubectl get pods -o wide` shows which pod has which address.

**Kubernetes, every 5 minutes.** [`deploy/vllm-check.yaml`](../deploy/vllm-check.yaml) is a CronJob. It finds the pods through DNS, so it needs no access to the Kubernetes API. Set its selector and port first.

```bash
curl -fsSLO https://raw.githubusercontent.com/YanpengQi7/ai-reliability-copilot/main/deploy/vllm-check.yaml
kubectl create configmap vllm-check --from-file=vllm.mjs
kubectl apply -f vllm-check.yaml
```

When a check finds a problem or cannot decide, its Job fails, and `kubectl describe pod` shows the result. Nothing sends you a message by itself: let your monitoring watch for failed Jobs.

**In a script or CI.** Use the exit code: 0 no problem, 1 wrong options, 2 a problem, 4 cannot decide. With several servers, 2 wins over 4. All commands above pass it on. `--json` prints the result for a program.

### Limits and tests

**Before vLLM 0.35.0** there is no `/health_generate`. Then an idle server and a stuck one look the same from outside, and the check says `UNKNOWN`. Add `--one-token` to ask for one real token. Set `VLLM_API_KEY` if the server needs a key.

**How it was tested.** The [Real vLLM workflow](https://github.com/YanpengQi7/ai-reliability-copilot/actions/workflows/vllm.yml) starts vLLM 0.36.0 and 0.34.0 (CPU build, `facebook/opt-125m`), freezes the engine or the whole server, overloads it and stops it, and compares every verdict. It also runs the Docker command above, and the Kubernetes command and the CronJob in [kind](https://kind.sigs.k8s.io/) with two vLLM 0.36.0 pods, before and after the engine of one pod is frozen. The rules also give the expected answer on ten [recordings](https://github.com/YanpengQi7/inference-outage-lab/tree/main/slo/recorded) of a real vLLM 0.35.0 server. The rules were written after those recordings were known, so that is a regression test, not a blind result.

**On a GPU.** It also ran on one RTX 5080 with vLLM 0.36.0, Qwen3-0.6B and Qwen3-8B-AWQ ([first run](https://github.com/YanpengQi7/inference-outage-lab/tree/main/results/gpu-5080), [second run](https://github.com/YanpengQi7/inference-outage-lab/tree/main/results/gpu-5080-fix)). It called no healthy server stuck, and it found the frozen engine every time (30 checks). Version 0.3.0 had one fault: with 2 to 4 prompts of about 16,000 tokens at a time, each request waited for only a moment, but both reads of `/metrics` could hit such a moment, and it said `OVERLOAD`. The version here reads up to 3 more times. Taking turns on the same server, 0.3.0 was wrong in 11 of 90 checks and this version in 0 of 90. Both found the real queues, also one of only 1 or 2 requests.

**What it cannot see.** A real GPU hang can look different from a frozen process, and it has not been tried on one, nor on several GPUs or with a model larger than 8B. A server that pauses for a while and then recovers can look stuck: once, the GPU was very slow for about 80 seconds, and the engine took 13.8 of the 20 seconds to answer. It does not judge speed or the quality of answers. A single step longer than `--timeout` (20 seconds) looks like a stuck engine. On a slow machine a new server took a minute for its first token and more than 20 seconds for the second. So until it has made 10, the verdict is `NOT READY` and not `ENGINE STUCK`, also if it really is stuck. When in doubt, repeat with a longer one. It looks at one moment, so for a problem that comes and goes, use Prometheus as below.

### Compared with vLLM Doctor

[vLLM Doctor](https://github.com/vllm-doctor/vllm-doctor) is made to find what limits a server that works, and to suggest settings. It reads metrics and does not test the engine. We chose these states to test our own check, so this shows what each tool is for, not which one is better.

We ran version 0.10.0 with its default settings on the same vLLM 0.36.0 server (one [run](https://github.com/YanpengQi7/ai-reliability-copilot/actions/runs/52710172485), 2026-12-30). It read `/metrics`, and then a Prometheus server that had seen the state for at least 75 seconds.

| State of the server | `sre vllm` | Doctor, `/metrics` | Doctor, Prometheus |
| --- | --- | --- | --- |
| idle | `NO PROBLEM FOUND` | healthy, idle | healthy, idle |
| one long answer | `NO PROBLEM FOUND` | warning: low prefix cache hit rate | the same |
| 12 requests wait | `OVERLOAD` | queue saturation | queue saturation, first token after 39 s (p95) |
| engine frozen, idle | `ENGINE STUCK` | healthy, idle | healthy, idle |
| engine frozen, 12 requests wait | `ENGINE STUCK` | queue saturation | queue saturation |
| whole server frozen | `SERVER NOT ANSWERING` | cannot read metrics, exit code 2 | healthy, all values `n/a` |
| server removed | `SERVER DOWN` | cannot read metrics, exit code 2 | healthy, all values `n/a` |

- **Is it broken?** Use `sre vllm`, or an alert on `/health_generate`. One look at the metrics shows a stuck engine as an idle or a busy one.
- **It works, but why is it slow?** Use Doctor with Prometheus. It measures latency, cache use and differences between replicas, and gives more advice. `sre vllm` measures none of that.
- vLLM 0.34.0 has no `/health_generate`. There `sre vllm` said `UNKNOWN` for the idle and the idle frozen server until we added `--one-token`, and `MAYBE STUCK` for the busy frozen one.

To repeat it, start the Real vLLM workflow by hand with the `doctor` box ticked.

## Connect it to the investigator

These settings record the same check in Prometheus, so the investigator can see it. [What we measured](../notes/reports/vllm-fault-eval.md).

You need Prometheus and its [blackbox exporter](https://github.com/prometheus/blackbox_exporter).

### 1. Blackbox exporter

```yaml
# blackbox.yml
modules:
  vllm_generate:
    prober: http
    timeout: 8s # longer than timeout_s in the Prometheus file
```

### 2. Prometheus

Use the same `service` label in both jobs. Replace `vllm:8000` and `blackbox:9115` with your addresses.

```yaml
# prometheus.yml
scrape_configs:
  - job_name: vllm
    scrape_interval: 15s
    static_configs:
      - targets: ["vllm:8000"]
        labels: { service: chat }
  - job_name: vllm-generate
    metrics_path: /probe
    scrape_interval: 15s
    scrape_timeout: 10s
    params: { module: [vllm_generate] }
    static_configs:
      - targets: ["vllm:8000"]
        labels: { service: chat }
    relabel_configs:
      - { source_labels: [__address__], target_label: instance }
      - { source_labels: [__address__], target_label: __param_target, replacement: "http://$1/health_generate?timeout_s=5" }
      - { target_label: __address__, replacement: "blackbox:9115" }
```

The check fails on purpose while vLLM's sleep mode is on. It needs vLLM 0.35.0 or later; older versions answer 404.

What `/health_generate` does in 0.35.0: an idle engine runs one dummy forward pass, and a busy engine only answers that it is busy. So it notices an engine that has stopped, but not a scheduler that keeps running without serving the waiting requests. For that, look at `requests_waiting` together with `generation_tokens`.

### 3. The investigator

```bash
cp telemetry.vllm.example.json telemetry.config.json
```

In `.env.local`:

```bash
PROMETHEUS_URL=http://localhost:9090
TELEMETRY_CONFIG=telemetry.config.json
```

On a production server, also set `INCIDENT_ACCESS_TOKEN` and enter it on the Investigate page. See [access to live telemetry](./self-hosting.md#access-to-live-telemetry).

Check what the model would see, without calling a model:

```bash
npm run telemetry:check -- --service chat
```

`generate_check = 1` means the engine answered. If `generate_check` has no samples, the blackbox job is not set up, and a stuck engine can be missed.

With several replicas under one `service` label, `metrics_endpoint_up` and `generate_check` are listed per instance. The other signals are added up, so one stuck replica shows only in those two.
