# AI Reliability Copilot

**Paste a production alert. Get a diagnosis where every factual claim links to its evidence.**

Code checks that the cited records exist and that structured numbers match them, not that the records support the claim.

[![CI](https://github.com/YanpengQi7/ai-reliability-copilot/actions/workflows/ci.yml/badge.svg)](https://github.com/YanpengQi7/ai-reliability-copilot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A read-only agent collects metrics, logs, deploys and runbooks. It returns likely causes, a severity, mitigations with rollback steps and a postmortem draft. If the citations fail automatic checks, the diagnosis is corrected or withheld.

[![A recorded investigation: the diagnosis, its cited claims, root causes, mitigations and the evidence behind a citation](./docs/investigation.gif)](https://ai-reliability-copilot.vercel.app/investigate?recording=db-connection-pool-exhausted)

**[Open this investigation](https://ai-reliability-copilot.vercel.app/investigate?recording=db-connection-pool-exhausted)**: a recorded real run on a sample incident. No sign-up or API key.

## Run vLLM? Check it now

A vLLM server can answer `/health` with 200 while its engine is stuck and no request gets a token. This tells you in about 5 seconds, or 20 if the engine does not answer. It needs Node.js 20.12 or later and the address of the server. It uses no model, no Prometheus and no API key:

```bash
curl -fsSLO https://raw.githubusercontent.com/YanpengQi7/ai-reliability-copilot/main/cli/bin/vllm.mjs
node vllm.mjs http://localhost:8000
```

```text
ENGINE STUCK  http://127.0.0.1:8000

The API server answers, but its engine did not within 20 seconds, and it made no tokens. /health still says 200, so anything that relies on it keeps sending requests here. Engine ranks without an answer: 0.

Seen
  /health          200 after 0.005s
  /health_generate 503 probe_timeout after 20.005s
  /metrics         0 running, 0 waiting, 0 tokens made in 20.1s, KV cache 0% full
```

That is the start of the output for a real vLLM 0.36.0 server whose engine was frozen on purpose.

It also tells you when a server is overloaded, asleep, frozen or down, what it saw, and what to do next. It is [one file](./cli/bin/vllm.mjs), and it only sends GET requests unless you add `--one-token` for a vLLM before 0.35.0. No Node.js on the server? There are [commands for Docker and Kubernetes](./docs/vllm.md#in-docker-or-kubernetes-without-nodejs), and a CronJob that checks every pod. [How it was tested, and what it cannot see](./docs/vllm.md#limits-and-tests).

## Does it find the cause?

**On [recorded failures of a real vLLM server](https://github.com/YanpengQi7/inference-outage-lab)** (2026-12-22, Claude Opus 5.6 through Claude Code, 11 cases, 3 runs each), the metrics you connect mattered most. This is how often the right cause came first when the engine was stuck but the API still answered:

| Stuck engine | API metrics only | With a check the engine must answer |
|---|---:|---:|
| Nothing shown as running | 0 of 3 | 3 of 3 |
| Requests shown as running | 3 of 3 | 3 of 3 |
| No traffic | 0 of 3 | 3 of 3 |
| Stuck for only 35 seconds | 0 of 3 | 3 of 3 |

The last row was 1 of 3 until this test exposed a bug: the agent dropped metrics when a service had no history.

**A fixed rule does as well here.** Four lines, written after the cases were known, also get 11 of 11 with the same signals. These cases show which signal to connect, not that a model is needed. See the [method, all cases and limits](./notes/reports/vllm-fault-eval.md).

**On simulated faults**, with DeepSeek: on 2026-12-19 I stored ten simulated faults in real Prometheus and Loki servers and ran each up to three times:

| Version | Right cause ranked first | Median time | Estimated cost per run |
|---|---:|---:|---:|
| This agent | 24 of 29 | 9.7 s | $0.0082 |
| One model call with all the evidence | 24 of 30 | 4.0 s | $0.0023 |

**The agent did not beat a single call.** On this small test it was slower and cost more. An agent may help when the evidence is too large for one prompt, but this test does not show that. No run of either version marked any cause as `supported`, right or wrong. See the [method, failures and limits](./notes/reports/live-fault-eval.md).

## Quick start

Requires Node.js 22 or later.

```bash
git clone https://github.com/YanpengQi7/ai-reliability-copilot.git
cd ai-reliability-copilot
npm ci
npm run dev
```

Open [localhost:3000/investigate](http://localhost:3000/investigate) and choose **View recorded run**. This works without an API key.

To investigate your own incidents, run `cp .env.local.example .env.local`, add a `DEEPSEEK_API_KEY` and restart. To use OpenAI, Anthropic or a local Ollama model instead, see [choose a model](./docs/self-hosting.md#choose-a-model). Saving incidents also needs Supabase; see [self-hosting](./docs/self-hosting.md).

## Connect live telemetry

The samples and the public demo use built-in data. Your own incidents can use live data.

Custom investigations can read Prometheus metrics, Loki logs and, [if you add a query for it](./docs/self-hosting.md#deploy-history), the deploy history:

1. Copy `telemetry.config.example.json` to `telemetry.config.json` and adapt the queries to your labels. The example uses OpenTelemetry HTTP metric names. Every query must select one service with an exact match such as `service_name="$service"`.
2. In `.env.local`, set `TELEMETRY_CONFIG=telemetry.config.json` with `PROMETHEUS_URL`, `LOKI_URL`, or both.
3. Check the connection without spending model tokens: `npm run telemetry:check -- --service checkout`
4. Open **Investigate**, choose **Custom incident**, and enter the same service name.
5. For a production server (`npm run build && npm start`, or a hosted deployment), also set `INCIDENT_ACCESS_TOKEN`, for example to the output of `openssl rand -hex 32`. Enter the same value in **Access token** on the Investigate page. `npm run dev` does not need it.

Running vLLM? [This guide](./docs/vllm.md#connect-it-to-the-investigator) has ready-made queries and a check that notices a stuck engine.

The model can only pick from the metrics you list and supply literal search text; it never writes PromQL or LogQL. Each metric is compared with an earlier baseline, similar log lines are grouped, and supported credential patterns are redacted before evidence reaches the model provider. Failed queries and unconnected sources are recorded in the trace. Without the right token, a production server does not read telemetry: the run continues without live data, and the result says so. [How access works](./docs/self-hosting.md#access-to-live-telemetry). Metric values and log excerpts are sent to your configured model provider, so confirm that is allowed for your data.

## Use it from your terminal (CLI)

The [`sre-copilot-cli`](https://www.npmjs.com/package/sre-copilot-cli) package on npm provides the `sre` command. It needs Node.js 20.12 or later:

```bash
npm install -g sre-copilot-cli   # or run it once with `npx sre-copilot-cli`
```

Or build it from a clone of this repo:

```bash
npm ci && npm run build:cli
(cd cli && npm link)           # puts `sre` on your PATH; or run `node cli/bin/sre.mjs` instead
```

**Check a vLLM server.** `sre vllm http://localhost:8000` is the [check from the top of this page](#run-vllm-check-it-now). It needs no key and no settings.

**Investigate live telemetry.** This runs the same agent on your computer, without the web app or Supabase. It uses the settings from [Connect live telemetry](#connect-live-telemetry) and your model key:

```bash
sre investigate --env-file .env.local --service checkout --symptoms "p99 is 8s since 14:02 UTC"
```

It prints the diagnosis with its evidence, or JSON with `--json`. The exit code tells a diagnosis from a failed run; see the [CLI README](./cli/README.md).

**Analyze pasted text.** This is one model call on a copilot server. It reads no metrics or logs:

```bash
pbpaste | sre analyze          # macOS — paste a Datadog/PagerDuty alert from clipboard
sre analyze < alert.json       # pipe a file
echo "checkout p99 8s" | sre analyze   # free-form

sre analyze --json | jq        # raw analysis JSON for scripting
# With your own server (SRE_COPILOT_URL), incidents are saved and get a web page:
sre analyze --no-wait          # submit and exit, print URL only
sre analyze --open             # also open the web view in browser
```

By default `sre analyze` uses the public demo, which returns the analysis without saving it; do not send it confidential data. Set `SRE_COPILOT_URL` to use your own server, plus `SRE_COPILOT_SECRET` if it requires one. Your server recognizes Datadog, PagerDuty and Sentry alerts, saves the incident and gives you a link.

## Use it from an MCP client

There are two MCP servers.

**Metrics and logs, on your computer.** `sre mcp` lets Claude Code or another MCP client read the metrics and logs you configured. Your client's model does the investigation, so no other model key is needed. [Install the CLI](#use-it-from-your-terminal-cli), then run this in the folder with your [two settings files](./cli/README.md#settings-for-investigate-check-and-mcp):

```bash
claude mcp add sre-copilot -- sre mcp --env-file "$PWD/.env.local" --config "$PWD/telemetry.config.json"
```

The tools are `list_sources`, `get_metrics` and `get_logs`. They accept a service name and literal search text, never PromQL or LogQL. If a model key is set, there is also `investigate`, which runs this repo's agent.

**Incident data, from the web app.** This server exposes incident data, knowledge search, alert parsing, output guidance, and persistence tools. **Your MCP client’s model generates the analysis**; the server does not provide an `analyze_incident` model call. Search may use configured embeddings, and saved results use the configured database, so operating costs depend on your provider and deployment setup.

```bash
# Local development after running `npm run dev`
claude mcp add --transport http ai-reliability http://localhost:3000/api/mcp
```

Hosted production and preview deployments require `MCP_AUTH_TOKEN` unless the owner explicitly enables public machine API access. If a token is configured, pass the owner-provided token as an Authorization bearer header in your MCP client. Treat incident context and knowledge-base content as sensitive; only connect a deployment you trust. The server exposes seven tools: `search_kb`, `find_similar_incidents`, `list_scenarios`, `get_scenario`, `parse_alert_json`, `get_output_schema`, and `save_incident_analysis`. See [USAGE.md](./USAGE.md#工作流-d-bis在自己的-claude-code-里用mcp-模式--推荐给团队内部) for the full setup.

## When to use something else

- **[HolmesGPT](https://github.com/HolmesGPT/holmesgpt)** connects to many more systems, such as Kubernetes, Datadog and cloud providers, and can run all the time and write to Slack. Use it if you want one agent for all of your infrastructure. This project reads only Prometheus and Loki.
- **[vLLM Doctor](https://github.com/vllm-doctor/vllm-doctor)** explains queueing, KV cache pressure and latency from a server's metrics, and suggests settings. Use it to tune a server that works. [Both on the same broken servers](./docs/vllm.md#compared-with-vllm-doctor).
- **A plain model call** did as well as this agent [in one of the tests above](#does-it-find-the-cause), and a fixed rule in the other.

What you get here: the model cannot write queries or choose a URL, code checks each citation and copied number before you see the diagnosis, and the tests are published with their failures.

## Known limitations

- **Distributed rate limiting is optional** (`src/lib/rateLimit.ts`) — configure Upstash REST credentials in production; without them the app deliberately falls back to per-instance memory counters and reports the capability as disabled in `/api/healthz`.
- **Judge ≠ ground truth** — same model family judges the analyzer. I guessed "~10–20% optimistic bias"; then I measured it. `npm run evals:crossjudge` holds each analysis fixed and re-scores it with an independent vendor (Claude Sonnet 4.6). Result over 20 analyses: the same-family judge scores **+0.24 higher on overall** (4.48 vs 4.24, ~5% — the guess was an overestimate), worst on `actionability`/`completeness` (−0.40 each), zero bias on `safety` (90% exact agreement). Pearson r 0.59, 70% within ±0.5. So: the bias is real but ~5%, not 10–20%, and it's concentrated, not uniform. No human scores have been recorded yet (see [EVALUATION.md](./EVALUATION.md)).
- **Limited repeats** — the default eval batch uses 3 repeats per cell, but this is still too small for narrow confidence intervals.
- **No results from a real incident yet** — live diagnosis is tested on two sets that I made. On 10 simulated fault cases read from real Prometheus and Loki servers, the agent ranked the injected cause first in 24 of 29 runs, up from 16 of 29 before two fixes this test led to. A single call with all the evidence did about as well (24 of 30) at about a quarter of the cost ([method, failures and limits](./notes/reports/live-fault-eval.md)). The other set is 11 cases from 10 recordings of a real vLLM server with a very small model, most of them faults I caused on purpose ([report](./notes/reports/vllm-fault-eval.md)). None of these tests had a deploy history.
- **5 scenarios is narrow** — real production has long tails.

## Documentation

- [Features in detail](./docs/features.md): evidence review, reports, knowledge base, incident archive and handoffs
- [Self-hosting](./docs/self-hosting.md): architecture, database and security settings
- [Evaluation v2](./EVAL-V2.md), [methodology](./EVALUATION.md) and [prompt results](./docs/prompt-evaluation.md)
- [Usage guide (中文)](./USAGE.md)
- [Claude Code skill](./skills/README.md): investigate with your own MCP tools, without this app
- [Contributing](./CONTRIBUTING.md) and [security](./SECURITY.md)

## Related

- [inference-outage-lab](https://github.com/YanpengQi7/inference-outage-lab) breaks real vLLM servers and records what clients and metrics show. The stuck-engine cases above come from it.
- [outage-proof](https://github.com/YanpengQi7/outage-proof) breaks your Node.js app's dependencies on purpose and shows what goes down with them.

## License

[MIT](./LICENSE)
