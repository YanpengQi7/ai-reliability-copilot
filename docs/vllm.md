# Connect a vLLM server

vLLM can look healthy while its engine is stuck: `/health` says 200 and nothing is queued. These settings add a check that the engine itself has to answer, so the investigator can see the difference. [What we measured](../notes/reports/vllm-fault-eval.md).

You need Prometheus and its [blackbox exporter](https://github.com/prometheus/blackbox_exporter).

## 1. Blackbox exporter

```yaml
# blackbox.yml
modules:
  vllm_generate:
    prober: http
    timeout: 8s # longer than timeout_s in the Prometheus file
```

## 2. Prometheus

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

## 3. The investigator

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
