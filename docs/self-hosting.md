# Self-hosting

Architecture, database setup and settings for your own deployment.

## Architecture

```
   ┌───────────────────┐      ┌───────────────────┐      ┌──────────────────┐
   │   Browser (RSC)   │◀────▶│  Next.js 16 App   │◀────▶│  Model provider  │
   │   experimental_   │      │  Router on Vercel │      │  (AI SDK), e.g.  │
   │   useObject hook  │      │  (Fluid Compute)  │      │     DeepSeek     │
   └───────────────────┘      └─────────┬─────────┘      └──────────────────┘
                                        │
                                        ▼
                              ┌───────────────────┐
                              │   Supabase (PG)   │
                              │  incidents /      │
                              │  analyses /       │
                              │  scenarios /      │
                              │  evaluations      │
                              └───────────────────┘
```

- **Next.js 16** App Router, RSC for read-heavy pages (incident list/detail, evals dashboard); client components only where needed (streaming form, copy buttons)
- **AI SDK** with `streamObject` + Zod schema for guaranteed structured output
- **DeepSeek** by default; OpenAI, Anthropic and Ollama can be selected with `ANALYSIS_MODEL`
- **Supabase Postgres** for persistence; service-role client server-side only
- **Vercel** auto-deploys on push to `main`

## Run locally

```bash
git clone https://github.com/YanpengQi7/ai-reliability-copilot
cd ai-reliability-copilot
npm install

# env: create .env.local with
#   DEEPSEEK_API_KEY=
#   NEXT_PUBLIC_SUPABASE_URL=
#   NEXT_PUBLIC_SUPABASE_ANON_KEY=
#   SUPABASE_SERVICE_ROLE_KEY=
# Public deployments should also set:
#   WEBHOOK_SECRET=
#   MCP_AUTH_TOKEN=

# DB: in Supabase SQL editor, run supabase/schema.sql
# The schema enables RLS and grants data/RPC access only to service_role.

# seed the scenario library
npm run seed:scenarios

# dev
npm run dev   # → http://localhost:3000

# run the eval batch (writes to your Supabase)
npm run evals:run
```

## Choose a model

Set `ANALYSIS_MODEL` to `provider:model` in `.env.local` and restart. It covers investigations, analyses, scenario runs and webhooks.

| `ANALYSIS_MODEL` | Also needed |
|---|---|
| `deepseek:deepseek-flash` (default) | `DEEPSEEK_API_KEY` |
| `openai:gpt-4.1-mini` | `OPENAI_API_KEY` |
| `anthropic:claude-sonnet-5-6` | `ANTHROPIC_API_KEY`; use Claude 4.5 or later |
| `ollama:qwen3:8b` | Ollama running with that model pulled |

**DeepSeek is the only hosted provider whose diagnoses and analyses were tested with real calls through this app's own API path.**

- **DeepSeek:** the [simulated-fault results](../notes/reports/live-fault-eval.md) and the [prompt results](./prompt-evaluation.md) come from it.
- **Claude:** the [vLLM results](../notes/reports/vllm-fault-eval.md) come from Opus 5.6 and Haiku 5.5, called through Claude Code (`claude -p`). Those runs used this app's investigator, prompts and checks, but not its Anthropic API path. The only real Anthropic API calls recorded in this repo are from June 2026, when Sonnet 4.6 [scored 20 analyses as a second judge](../EVALUATION.md#cross-model-judge-results-measuring-same-family-bias).
- **Not tested:** diagnoses and analyses through this app's own OpenAI or Anthropic API path. Automated tests only check the requests it would send.

**`qwen3:8b` runs, but is too weak for investigations.** We ran the five sample scenarios once each with its thinking on and once with it off (2026-12-22, Apple M5 Pro, 41 to 92 seconds per run). In all ten runs it concluded without getting any tool evidence, and it never confirmed a cause. Six runs returned no diagnosis because the answer failed the evidence checks. Use it to try the app offline, and a larger model for real incidents.

For Ollama:

- The default address is `http://localhost:11434/v1`. Change it with `OLLAMA_BASE_URL`. Any server with an OpenAI-compatible API works.
- Raise the context size, for example `OLLAMA_CONTEXT_LENGTH=32768 ollama serve`. With a small context, Ollama can cut off the evidence without an error.
- A deployment on Vercel cannot reach Ollama on your computer.
- An investigation has a limit of 4 minutes, so slow models may need fewer steps.

Some parts do not follow this setting. Image analysis and semantic search always use OpenAI. The scoring page uses DeepSeek when `DEEPSEEK_API_KEY` is set and the analysis model otherwise. The eval scripts ignore it: most always use DeepSeek so that results stay comparable, `evals:v2` takes its model as a flag, and `evals:vllm` uses Claude Code. `npm run agent` follows the setting.

The app shows the cost as unknown when it has no list price for the model.

## Production settings

Vercel production deployments fail closed for MCP and webhook traffic when
these tokens are missing. Set `ALLOW_PUBLIC_MACHINE_API=true` only for an
intentionally public deployment.

### Deploy history

Without this setting, an investigation has no deploy history and says so. To
connect it, add a `deploys` query to your telemetry config. It is read from the
Prometheus server in `PROMETHEUS_URL`, so it needs no other credentials.

```json
"deploys": {
  "query": "count by (version) (app_build_info{service=\"$service\"})",
  "lookback_minutes": 1440
}
```

The query must return one series for each version, with a label that names the
version. A version counts as present while its value is above 0. Choose one that
fits your metrics:

| You have | Query |
|---|---|
| A build info metric in your app | `count by (version) (app_build_info{service="$service"})` |
| kube-state-metrics | `count by (image_spec) (kube_pod_container_info{namespace="shop",container="$service"})` |
| OpenTelemetry resource attributes | `count by (service_version) (target_info{job="$service"})` |

For kube-state-metrics, the container must have the name of the service. If
your Prometheus renames the label, use `exported_container`. Do not use the
`image` label: it can change while a pod starts, from `nginx:1.29` to
`docker.io/library/nginx:1.29`, and scaling would then look like a deploy.
`image_spec` needs kube-state-metrics 2.3 or later.

Then run `npm run telemetry:check -- --service checkout`, or `sre check`. It
shows the versions and the times between which each new one was first seen.

- **Do not keep the `pod` or `instance` label.** Scaling would then look like a
  deploy, so such a query is refused.
- **What it cannot see:** configuration changes, feature flags, and a new
  deploy under the same version name, such as `latest`. The evidence says this.
- `lookback_minutes` can be 10 to 10080 (7 days). The default is one day. Up to
  one day, versions are compared every minute; for 7 days, every 7 minutes.
- If the query fails, the investigation records a failed check. If no version
  has samples, it says that the deploy history is unknown.

### Access to live telemetry

A production server treats live telemetry as private. This covers `npm start`
on your own machine as well as Vercel. `npm run dev` is open.

Set `INCIDENT_ACCESS_TOKEN` to a long random value and restart. If it is empty,
the server uses `WEBHOOK_SECRET` instead. If both are empty, nobody can read
telemetry in production.

- **On the Investigate page:** choose **Custom incident** and enter the token in
  **Access token**. The page keeps it in memory and forgets it when you reload
  or leave. It is sent as a request header, never in the URL.
- **From a script:** send `x-incident-access-token: <token>` or
  `Authorization: Bearer <token>` to `/api/investigate`.

The token also gives access to saved incidents and the knowledge base through
the API, so share it only with people who may see those.

Other computers need HTTPS to use a production server. Over plain HTTP, the
pages work only on `localhost`, because the security headers make the browser
load scripts over HTTPS.

If telemetry was set up but not read, the run still finishes. The response then
has a `telemetry_skipped` field, and the page and the exported report say so:

| `telemetry_skipped` | Meaning |
|---|---|
| `access_required` | The token was missing or wrong. |
| `service_required` | No service name was given. |

`ALLOW_PUBLIC_INCIDENT_DATA=true` turns this protection off for everyone who can
reach the server. Use it only for sample data.

### Client addresses and health checks

Vercel-provided client IP headers are used for rate limiting. Self-hosted
deployments ignore forwarded IP headers by default; set
`TRUST_PROXY_HEADERS=true` only when a trusted reverse proxy overwrites
`X-Forwarded-For` before traffic reaches the app.

Health endpoints: `/api/livez` is a dependency-free liveness probe;
`/api/healthz` is readiness and verifies required configuration plus Supabase.
It does not call the model provider, so an account without credit still reports "ok".
Hosted deployments expose only status/version publicly; set `HEALTHCHECK_TOKEN`
and send it as a Bearer token to retrieve detailed dependency diagnostics.

## Tech stack

- Next.js 16 (App Router, RSC, Turbopack), TypeScript, Tailwind v4
- Vercel AI SDK 6 (`streamObject`, `generateObject`, `experimental_useObject`)
- DeepSeek API by default (analyzer + judge)
- Supabase (Postgres, service-role client on server)
- Zod (schemas everywhere — DB inserts, LLM outputs, API inputs)
- react-markdown + `@tailwindcss/typography` for postmortem rendering
