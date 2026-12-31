# sre: check a stuck vLLM server, or find out why a service fails

**Is a vLLM server stuck?** You need Node.js 20.12 or later and the address of the server. No install, no key, no settings:

```bash
npx sre-copilot-cli vllm http://localhost:8000
```

```text
NO PROBLEM FOUND  http://localhost:8000

The engine answers. No requests are waiting.

Seen
  /health          200 after 0.008s
  /health_generate 200 after 0.207s
  /metrics         0 running, 0 waiting, 0 tokens made in 5s, KV cache 0% full
```

That is the start of the output for an idle vLLM 0.36.0 server that works. When the engine no longer answers, the first line says `ENGINE STUCK`, or `NOT READY` for a server that has made no tokens yet, although `/health` can still say 200. [All verdicts](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/vllm.md#check-a-server-now).

Other problems, other commands:

| Your question | Command | Needs |
|---|---|---|
| Is a vLLM server stuck? | [`sre vllm http://localhost:8000`](#sre-vllm) | its address |
| Why does my service fail? | [`sre investigate --service checkout`](#sre-investigate) | Prometheus or Loki, [a telemetry config](#settings-for-investigate-check-and-mcp), a model key |
| Does my telemetry config work? | `sre check --service checkout` | the same, without a model key |
| Can Claude Code read my metrics and logs? | [`sre mcp`](#sre-mcp) | the same, without a model key |
| What does this alert mean? | [`sre analyze < alert.json`](#sre-analyze) | nothing for the public demo |

The npm package is `sre-copilot-cli`, and its command is `sre`. The npm package named `sre` is a different project. This is the terminal part of [AI Reliability Copilot](https://github.com/YanpengQi7/ai-reliability-copilot), which also has a web app, with an MCP server of its own for saved incidents. You do not need either: all commands except `analyze` run on your computer, without a web server or database.

## Install

**From npm**, with Node.js 20.12 or later.

```bash
npm install -g sre-copilot-cli   # puts `sre` on your PATH
```

Without installing, write `npx sre-copilot-cli` instead of `sre`.

**From a clone**, with Node.js 22 or later:

```bash
git clone https://github.com/YanpengQi7/ai-reliability-copilot.git
cd ai-reliability-copilot
npm ci && npm run build:cli
(cd cli && npm link)     # puts `sre` on your PATH; or run `node cli/bin/sre.mjs` instead
```

## Settings for `investigate`, `check` and `mcp`

1. Write a telemetry config. It lists the queries that may run. Every query must select one service with an exact match on `$service`.

   ```json
   {
     "baseline_minutes": 60,
     "metrics": [
       {
         "name": "error_ratio",
         "description": "5xx errors as a percentage of requests",
         "unit": "%",
         "window": "5m",
         "query": "100 * sum(rate(http_requests_total{service=\"$service\",status=~\"5..\"}[5m])) / sum(rate(http_requests_total{service=\"$service\"}[5m]))"
       }
     ],
     "logs": { "selector": "{service_name=\"$service\"}", "lookback_minutes": 30 }
   }
   ```

   To let it see deploys, add a `deploys` query that returns one series for each version. [How to choose one](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/self-hosting.md#deploy-history). Versions up to 0.4.1 refuse a config with `deploys`.

   There are longer examples for [OpenTelemetry HTTP metrics](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/telemetry.config.example.json) and [vLLM](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/vllm.md).

2. Set these variables, or put them in a file and pass `--env-file <file>`. The commands never load an env file on their own.

   | Variable | Meaning |
   |---|---|
   | `PROMETHEUS_URL`, `LOKI_URL` | One of them is required |
   | `PROMETHEUS_AUTHORIZATION`, `LOKI_AUTHORIZATION` | Full header value, for example `Bearer ...`. Use credentials that can only read |
   | `PROMETHEUS_ORG_ID`, `LOKI_ORG_ID` | Tenant, sent as `X-Scope-OrgID`. Needed when Loki answers `no org id`, and for Mimir with tenants |
   | `TELEMETRY_CONFIG` | Path of the telemetry config. `--config <file>` replaces it |
   | `ANALYSIS_MODEL` | `provider:model`, for example `anthropic:claude-sonnet-5-6`, `openai:gpt-4.1-mini` or `ollama:qwen3:8b`. Default: `deepseek:deepseek-flash`. See [choose a model](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/self-hosting.md#choose-a-model) |
   | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `DEEPSEEK_API_KEY` | The key for that model. Not needed for `sre mcp` |

3. Test the settings. This calls no model:

   ```bash
   sre check --env-file .env.local --config telemetry.config.json --service checkout
   ```

   If a query fails, it prints the reason and ends with exit code 2. A `warning:` line means that the backend answered, but says that the data can be incomplete or wrong. That does not change the exit code.

## sre investigate

```bash
sre investigate --service checkout --symptoms "p99 is 8s since 14:02 UTC"
pbpaste | sre investigate --service checkout --context -     # include an alert or notes
sre investigate --service checkout --at 2026-12-01T12:00:00Z # look at a past incident
sre investigate --service checkout --json | jq .diagnosis
```

The report cites an evidence ID for each finding, and lists that evidence below. Progress goes to standard error. `--json` prints the full result, in the same shape as `POST /api/investigate`. `sre investigate --help` lists all options.

| Exit code | Meaning |
|---|---|
| 0 | A diagnosis was printed. Read its status: it can be tentative |
| 1 | Wrong arguments or missing settings |
| 2 | The run failed, or no metrics or logs could be read |
| 3 | No diagnosis within 4 minutes |
| 4 | No diagnosis: not enough evidence, or it failed the evidence checks |

## sre mcp

Run this in the folder with your two settings files, after steps 1 and 2 above. If `sre` is not on your PATH, write `npx -y sre-copilot-cli mcp` instead of `sre mcp`:

```bash
claude mcp add sre-copilot -- sre mcp --env-file "$PWD/.env.local" --config "$PWD/telemetry.config.json"
```

Then ask, for example: "Use sre-copilot to find out why checkout is slow." Your client's own model does the investigation.

| Tool | What it returns |
|---|---|
| `list_sources` | The configured metrics, and whether logs are connected |
| `get_metrics` | Current values of the configured metrics for one service, compared with an earlier baseline |
| `get_logs` | Recent log lines for one service, grouped by similarity |
| `get_deploy_history` | Which versions ran, and when a new one was first seen. Listed only when the config has a `deploys` query |
| `investigate` | The same report as `sre investigate`. Listed only when the key for `ANALYSIS_MODEL` is set; it spends that model's tokens |

## sre vllm

```bash
sre vllm http://localhost:8000
sre vllm http://10.0.0.1:8000 http://10.0.0.2:8000 --json   # several replicas
```

It reads `/health`, `/health_generate` and, twice, `/metrics`, and applies fixed rules. It needs no settings and no model. Before vLLM 0.35.0 there is no `/health_generate`; add `--one-token` to ask the engine for one real token instead. [What it can and cannot see](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/vllm.md).

| Exit code | Meaning |
|---|---|
| 0 | No problem found |
| 1 | Wrong arguments |
| 2 | A problem was found |
| 4 | It could not tell |

## What the model can and cannot do

- It can read only the metrics in your config, and search logs for literal text. It cannot send PromQL or LogQL, or choose a URL.
- There are no write actions. Mitigations are suggestions.
- Known credential formats are redacted before text reaches a model or your terminal. Other private data is not.
- Redirects from Prometheus or Loki are refused.
- Metric values and log excerpts go to your model provider, or to your MCP client's model. Check that this is allowed for your data.
- The checks confirm that every citation exists and that copied numbers match. They do not prove that the diagnosis is right.

## sre analyze

Pipe any incident text — Datadog/PagerDuty/Sentry alert JSON, or free-form on-call notes — and read the structured 9-section analysis in your terminal. It does not read your metrics or logs.

```bash
# macOS — paste an alert from clipboard, get analysis in your terminal
pbpaste | sre analyze

# pipe a file
sre analyze < alert.json

# free-form
echo "checkout-svc p99 latency 8s, started 14:02 UTC, no recent deploy" | sre analyze
```

By default this uses the public demo, which returns the analysis without saving it. Do not send it confidential data. To save incidents and get a link, set `SRE_COPILOT_URL` to your own server.

With your own server, output looks like:

```
✓ submitted [pagerduty] → https://copilot.example.com/incidents/<uuid>
  analyzing........

[SEV2] checkout-svc p99 latency spiked from 200ms → 8s at 14:02 UTC, ~30% of …
quantitative: error rate >5% sustained 10min on a customer-facing path → SEV2

Root causes (ranked)
  1. Redis connection pool exhausted on checkout-cache  (likelihood: high)
     evidence: p99 jump correlates with redis_active_conns flatlined at pool max …
  2. Upstream payment-svc 5xx propagating  (likelihood: medium)
     evidence: …

Investigation checklist
  1. Confirm pool saturation
     $ kubectl exec checkout-cache-0 -- redis-cli info clients
  …

Mitigation plan
  1. Scale checkout-cache replicas 3 → 6  [risk: low]
     rollback: kubectl scale deploy checkout-cache --replicas=3
  …

full analysis → https://copilot.example.com/incidents/<uuid>
```

### Flags

| flag | what it does |
|---|---|
| `--open` | also open the web view in your browser (needs your own server) |
| `--json` | print raw analysis JSON (pipe into `jq`) |
| `--no-wait` | submit and exit — print URL only, don't poll (needs your own server) |
| `--no-save` | print the analysis without saving an incident; always on for the public demo |

### Env

| var | default | when to set |
|---|---|---|
| `SRE_COPILOT_URL` | `https://ai-reliability-copilot.vercel.app` | self-hosting your own copilot |
| `SRE_COPILOT_SECRET` | none | server has `WEBHOOK_SECRET` set |

### Exit codes

`0` ok · `1` bad input/usage · `2` network/server error · `3` polling timeout (URL printed; analysis may still finish — refresh later)

### What it does under the hood

With the public demo or `--no-save`, it sends stdin to `/api/analyze` and prints the answer. Otherwise:

1. POST your stdin to `${SRE_COPILOT_URL}/api/webhook/alert` — the server auto-detects Datadog/PagerDuty/Sentry JSON (falls back to raw text)
2. Server returns `202` with an incident URL immediately, kicks off LLM analysis in the background
3. CLI polls `GET /api/incidents/<id>` every 2s until the analysis row appears (~10–20s typical)
4. Formats and prints the analysis

No data leaves your laptop except what you piped in, going to the URL in `SRE_COPILOT_URL`. Self-host the server side if that matters for your workplace.
