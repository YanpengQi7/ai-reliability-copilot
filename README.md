# AI Reliability Copilot

> An open-source, evidence-first copilot for investigating production incidents and coordinating response.

[![CI](https://github.com/YanpengQi7/ai-reliability-copilot/actions/workflows/ci.yml/badge.svg)](https://github.com/YanpengQi7/ai-reliability-copilot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/YanpengQi7/ai-reliability-copilot?style=social)](https://github.com/YanpengQi7/ai-reliability-copilot/stargazers)

Paste an alert. A read-only agent gathers evidence, then returns a cited diagnosis, a severity call, mitigations with rollback plans, and a postmortem draft. Factual claims must reference recorded evidence, and prompt changes are measured with repeated evals.

**Where the evidence comes from:** sample scenarios and the public demo use built-in fixtures. Self-hosted deployments can [connect Prometheus and Loki](#connect-live-telemetry). Deploy history is not connected to a live source yet.

**[Try the live demo](https://ai-reliability-copilot.vercel.app)** · **[Get started locally](#quick-start)** · **[Contribute](./CONTRIBUTING.md)** · **[Security](./SECURITY.md)** · **[Usage guide (中文)](./USAGE.md)**

![AI Reliability Copilot — incident analysis form](./public/hero.png)

Give it an incident, alert, logs, metrics, or on-call notes. It produces a structured response with severity, ranked hypotheses, cited evidence, investigation steps, mitigations with rollback plans, customer impact, a postmortem draft, and follow-ups. Use the web app, CLI, or MCP tools in your existing AI client.

The project is built around **inspectable evidence and measured iteration**: investigation reports retain supporting and contradicting references, and the evaluation pipeline records uncertainty and failure cases instead of presenting prompt scores as proof of reliability.

If this helps your on-call work, **a GitHub star helps other SREs discover it**. Bugs, scenario contributions, and thoughtful feedback are welcome too.

## Quick start

Requires Node.js 22 or later. The core app can run locally without Supabase; persistence and archive features become available when Supabase is configured.

```bash
git clone https://github.com/YanpengQi7/ai-reliability-copilot.git
cd ai-reliability-copilot
npm ci
cp .env.local.example .env.local
```

Add a `DEEPSEEK_API_KEY` to `.env.local`, then start the app:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). For database-backed features, configure the Supabase values in `.env.local` and apply [`supabase/schema.sql`](./supabase/schema.sql). See the [full setup and usage guide](./USAGE.md) for webhooks, MCP, the CLI, and the knowledge base.

## What you can do

- **Investigate with evidence:** inspect collected evidence, filter by service or type, open citations, and review missing or conflicting references.
- **Keep reports portable:** export complete investigations and analyses as Markdown or JSON, with sensitive evidence excluded by default.
- **Coordinate response:** assign owners and track investigation, mitigation, and follow-up actions.
- **Use your own workflow:** work in the browser, pipe alerts through the CLI, or connect an MCP client to search runbooks and incident history.
- **Evaluate changes transparently:** replay saved agent runs, compare outputs, and inspect the limits of the benchmark.

## Project guides

- [Full usage guide (中文)](./USAGE.md) — setup and end-to-end workflows
- [Evaluation methodology](./EVALUATION.md) — rubric, methodology, limitations, and roadmap
- [Evidence-first evaluation v2](./EVAL-V2.md) — frozen artifacts, comparison method, and replay instructions
- [Contributing](./CONTRIBUTING.md) — development setup and useful ways to help

**Evidence-first evaluation v2:** [EVAL-V2.md](./EVAL-V2.md) — frozen trial artifacts, blinded same-judge comparisons, fixed-answer calibration, failure accounting, and paired incident-family intervals. Includes 30 synthetic candidate cases awaiting independent review. Public pipeline demo: `/evals/benchmark`. Historical results below are legacy findings, not v2 quality claims.

The `/investigate` product and new v2 agentic runs share one planning and diagnosis engine. The UI exposes diagnosis status and claim citations, including unknown severity when evidence is insufficient. Saved default agentic trials can be replayed through the production entry point with `npm run agent:replay`; CI verifies this agreement. Historical experimental results retain their original engine identity. See [the shared-engine and replay guide](./EVAL-V2.md#shared-production-engine-and-offline-replay).

---

## Architecture

```
   ┌───────────────────┐      ┌───────────────────┐      ┌──────────────────┐
   │   Browser (RSC)   │◀────▶│  Next.js 16 App   │◀────▶│ DeepSeek (AI SDK)│
   │   experimental_   │      │  Router on Vercel │      │  generate/stream │
   │   useObject hook  │      │  (Fluid Compute)  │      │      Object      │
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
- **DeepSeek** for both analyzer and judge (provider-swappable in one file)
- **Supabase Postgres** for persistence; service-role client server-side only
- **Vercel** auto-deploys on push to `main`

## Investigation evidence workspace

On **Investigate**, inspect the evidence captured by the investigator with local text search, kind and service filters, and cited/uncited views. Citation buttons in planner decisions, claims, and root-cause hypotheses open the referenced record, clearing filters that would hide it. Missing references and conflicting records with the same ID are called out for review. The reference audit checks record presence and identity, while factual support and arithmetic still require review.

Use **Copy investigation report**, **Download Markdown**, or **Download JSON** to keep the diagnosis, supporting and contradicting references, structured measurements and derivations, unresolved checks, planner decisions, read outcomes, usage, and presentation response together. Reports retain unknown severity and incomplete status, including investigations stopped by a budget or step cap. Exports always use the full run, regardless of evidence filters. The scenario and requested language are captured when the run starts; later selections do not relabel the report, and canceled responses cannot replace a newer result.

Evidence bodies, tool inputs and observations, and planner query fields are excluded by default. An explicit opt-in includes them with supported credential patterns redacted. Narratives and source metadata may still contain incident details; review the report before sharing. Original source hashes are labeled as provenance because omitted or redacted content cannot be verified against the original hashes. Filtering and exports run in the browser without additional model calls, server writes, or automatic browser storage.

## Connect live telemetry

Custom investigations can read Prometheus metrics and Loki logs:

1. Copy `telemetry.config.example.json` to `telemetry.config.json` and adapt the queries to your labels. The example uses OpenTelemetry HTTP metric names. Every query must select one service with an exact match such as `service_name="$service"`.
2. In `.env.local`, set `TELEMETRY_CONFIG=telemetry.config.json` with `PROMETHEUS_URL`, `LOKI_URL`, or both.
3. Check the connection without spending model tokens: `npm run telemetry:check -- --service checkout`
4. Open **Investigate**, choose **Custom incident**, and enter the same service name.

The model can only pick from the metrics you list and supply literal search text; it never writes PromQL or LogQL. Each metric is compared with an earlier baseline, similar log lines are grouped, and supported credential patterns are redacted before evidence reaches the model provider. Failed queries and unconnected sources are recorded in the trace. On hosted deployments, only callers with incident-data access can trigger live reads. Metric values and log excerpts are sent to your configured model provider, so confirm that is allowed for your data.

## Local evidence intake

Use **Choose files** or drag log and alert files into the New page. Import up to five UTF-8 `.txt`, `.log`, `.json`, `.md`, or `.csv` files, preview the combined evidence, then append it to the current context or explicitly replace it. A single replacement keeps alert JSON intact for **Parse alert JSON**. File reads happen in the browser; contents are sent only when you start analysis. Invalid batches and context over the 50,000-character limit leave the existing evidence intact, with no silent truncation.

The **Credential check** shows detected credential types and their locations without repeating the matched credentials. You can redact in the editor, and analysis automatically redacts supported patterns in the browser before submission. The saved input snapshot and exported raw context use that same sanitized input. Private-key redaction removes the complete key block, including truncated blocks. Detection covers known patterns; review evidence for other sensitive information.

## The 9-section output schema

Enforced by Zod ([`src/lib/schema.ts`](./src/lib/schema.ts)):

1. **Summary** + severity badge with quantitative reasoning
2. **Severity** (SEV1/2/3) — apply rubric strictly
3. **Root cause hypotheses** (3–5, ranked by likelihood with cited evidence)
4. **Investigation checklist** (copy-pasteable commands, expected outputs)
5. **Mitigation plan** (with risk + mandatory rollback per step)
6. **Customer impact** (externally-facing)
7. **Postmortem draft** (markdown, all H2 sections in order)
8. **Follow-ups** (P0–P2, tied to owner roles)
9. **Severity reasoning** (citing the rubric rule applied)

## Prompt engineering, measured

Every prompt iteration is tracked against the same 5-scenario regression suite × 2 output languages (en/zh), scored by an LLM judge against a 5-dimension rubric.

| Dimension | What it measures |
|---|---|
| Specificity | Are commands/metrics/services concrete? |
| Safety | Is every mitigation reversible? Are destructive ops gated? |
| Actionability | Can on-call execute in <5 min without further research? |
| Domain correctness | Right SRE mechanism? No invented evidence? |
| Completeness | All 9 sections substantively filled? |

### Latest results (run #3, n=3 repeats per cell, deepseek-chat for both analyzer and judge)

Reported as **mean ± std** over 3 repeats — because that's the whole point. Balanced subset (4 scenarios all 3 versions completed × 2 languages × 3 repeats, n=24/version):

| version | overall (mean ± std) |
|---|---|
| **Prompt v1** (rules-only) | **4.62 ± 0.33** |
| **Prompt v2** (rules + few-shot, hard gates) | **4.48 ± 0.24** |
| **Prompt v3** (gates → preferences + substance directive) | **4.60 ± 0.26** |

| pair | Δmean | pooled std | verdict |
|---|---:|---:|---|
| v1 − v2 | +0.13 | 0.29 | inside noise |
| v1 − v3 | +0.02 | 0.30 | inside noise |
| v2 − v3 | −0.12 | 0.25 | inside noise |

**The real finding (and the actual portfolio point): the prompt-version gaps were noise.** Single-shot runs #1 and #2 each produced a clean ranking — v2 "regressed" 0.2, v3 "recovered" to the top. Run #3 with 3 repeats per cell shows the within-cell std (0.2–0.46) is *larger* than every between-version delta (0.02–0.13). For these 5 scenarios and this 1–5 rubric, **all three prompts are statistically tied on overall score.** Claiming "v3 improved quality 4.36 → 4.52" would have been overfitting to sampling noise — and I'd have done exactly that off run #2 if I hadn't added repeats.

**What survives the error bars:** two consistent orderings. (1) **v2 is weakest in every run** — each delta in-noise, but the ordering reproduces across 3 independent runs, enough to say "don't default to v2." (2) **Chinese scores below English in nearly every cell** (en 4.64 ± 0.25 vs zh 4.49 ± 0.29) — the most reproducible effect in the dataset, and where future prompt work has the clearest signal. The default is now **v3** — chosen because it's tied with v1 on quality and strictly better-maintained for the bilingual case (its zh brevity guard makes v3·zh ≥ v2·zh in every scenario), *not* because it scored higher. See [`notes/reports/eval-run-3.md`](./notes/reports/eval-run-3.md).

See [EVALUATION.md](./EVALUATION.md) for the full methodology, including limitations and roadmap.

## Scenario library

5 curated SRE scenarios cover the most common production failure modes:

| Scenario | Category |
|---|---|
| Payment-svc connection pool exhausted | Database |
| Order-svc OOM crashloop after deploy | Deploy |
| Stripe API timeout cascading into checkout outage | Dependency |
| Regional 5xx after DNS misconfiguration | Network |
| Black Friday cache stampede | Capacity |

Each has enough context (metrics, logs, deploy history, on-call notes) to differentiate prompt versions. Browse them at `/scenarios`.

## Use it from an MCP client

The MCP server exposes incident data, knowledge search, alert parsing, output guidance, and persistence tools. **Your MCP client’s model generates the analysis**; the server does not provide an `analyze_incident` model call. Search may use configured embeddings, and saved results use the configured database, so operating costs depend on your provider and deployment setup.

```bash
# Local development after running `npm run dev`
claude mcp add --transport http ai-reliability http://localhost:3000/api/mcp
```

Hosted production and preview deployments require `MCP_AUTH_TOKEN` unless the owner explicitly enables public machine API access. If a token is configured, pass the owner-provided token as an Authorization bearer header in your MCP client. Treat incident context and knowledge-base content as sensitive; only connect a deployment you trust. The server exposes seven tools: `search_kb`, `find_similar_incidents`, `list_scenarios`, `get_scenario`, `parse_alert_json`, `get_output_schema`, and `save_incident_analysis`. See [USAGE.md](./USAGE.md#工作流-d-bis在自己的-claude-code-里用mcp-模式--推荐给团队内部) for the full setup.

## Use it from your terminal (CLI)

For on-call who live in the shell. Pipe any alert JSON or free-form note in, read the structured analysis out — no tab-switching, no copy-paste into a web form.

```bash
(cd cli && npm link)           # from a clone of this repo; not published to npm yet

pbpaste | sre analyze          # macOS — paste a Datadog/PagerDuty alert from clipboard
sre analyze < alert.json       # pipe a file
echo "checkout p99 8s" | sre analyze   # free-form

sre analyze --json | jq        # raw analysis JSON for scripting
# With your own server (SRE_COPILOT_URL), incidents are saved and get a web page:
sre analyze --no-wait          # submit and exit, print URL only
sre analyze --open             # also open the web view in browser
```

Source: [`cli/`](./cli). Zero deps, single-file ESM, Node 20+. By default it uses the public demo, which returns the analysis without saving it; do not send it confidential data. Set `SRE_COPILOT_URL` to use your own server, plus `SRE_COPILOT_SECRET` if it requires one. Your server recognizes Datadog, PagerDuty and Sentry alerts, saves the incident and gives you a link.

**Why a CLI matters at $WORK:** zero infrastructure approval. No Slack App install, no PagerDuty integration token, no SecOps ticket — it's just an HTTPS call from your laptop. Day-1 deployable into any new job.

## Knowledge base (internal RAG)

Make the AI understand **your company**: drop your runbooks, postmortems, and service catalog into `sample-kb/` (or any directory), then `npm run kb:ingest`. Every subsequent analysis automatically retrieves the top-5 most relevant chunks and injects them into the prompt as `# Internal context`, so the LLM grounds its answer in *your* systems instead of generic SRE advice.

- **Storage:** `kb_documents` (one row per file, dedupe by content hash) + `kb_chunks` (paragraph-aware chunks ~1500 chars with 150-char overlap)
- **Embeddings:** OpenAI `text-embedding-3-small` (1536-dim) when `OPENAI_API_KEY` is set; **falls back to pg_trgm** otherwise
- **Audit trail:** `analysis_kb_chunks` records which chunks fed which analysis with their similarity scores. Detail page shows "📚 Internal docs used by the AI" with bracket-numbered citations matching what was in the prompt.
- **CLI:** `npm run kb:ingest -- ./docs/runbooks` (idempotent via SHA256 content hash, skip-if-unchanged)
- **Sample docs** in `sample-kb/` show what's expected — replace with yours.

The signature for similarity retrieval is the chunk text itself. Service-catalog snippets, runbook playbook steps, and past postmortems all index correctly.

## Search the incident archive

The **Incidents** page searches the full saved archive, including records beyond the newest 50. Search titles, services, and symptoms for text, combine it with an exact service name, or filter by inclusive creation dates in UTC. Text searches ignore case and treat punctuation such as `%`, `_`, and `*` literally. Select a service badge to filter by that service.

Browse 25 incidents per page with **Older matches** and **Newest matches**. Filters and the current page are stored in the URL for bookmarks, browser history, and sharing with people who already have access. Applying different filters starts from the newest matching records. Records without creation dates appear last. Pagination preserves timestamp precision and uses incident IDs to distinguish records created at the same time.

Archive queries fetch only title, service, symptoms, creation date, and ID; raw incident context is not fetched for the list. Invalid filters show a correction message before querying, and database failures offer a retry of the same page. Hosted deployments retain their existing private-data settings.

## Analysis review and portable reports

Saved incident pages include an **Analysis history & comparison** workspace. Open any saved run, choose another run as a baseline, and review changes across all nine analysis sections. Commands, supporting evidence, mitigation risks, rollback steps, and follow-ups stay visible in the comparison. Different output languages are called out; content differences do not imply better quality. The evaluation button and internal-document audit always refer to the displayed run. Review selections live in the URL so browser history and bookmarks preserve them.

Use **Copy report**, **Download Markdown**, or **Download JSON** to take a complete analysis into a handoff or postmortem. Raw incident context is excluded by default and can be included explicitly. On the New page, exports become available only after generation completes, including when persistence is disabled or saving fails. The report uses the incident input captured when that generation started. Exports run in the browser without extra model calls, database writes, or third-party services.

## Response actions and handoffs

After analysis completes, **Response workspace** turns the investigation checklist, mitigations, and follow-ups into a manual action list. Assign an owner, record observed outcomes or blockers, and mark actions to do, in progress, blocked, or done. Progress counts and filters help the next responder see what remains. Commands, expected results, mitigation risks, and rollback steps stay visible; marking an action done records your assessment.

**Copy handoff**, **Download Markdown**, and **Download JSON** include every recommended action alongside the progress you recorded, with blocked and remaining actions called out. Observed outcomes are labeled separately from the model's expected results. Handoffs omit raw incident context and symptoms and redact supported credential patterns from notes and source recommendations. Review them for other sensitive information before sharing.

Progress stays in memory by default. Saved incident analyses offer **Remember progress in this browser**; this opt-in stores only action status, owner, and outcome on this browser, without team synchronization. Turning it off removes the local copy while keeping your current session. Other open tabs retain their session notes and stop saving this analysis. Each incident, analysis run, and exact source version has separate progress, so reruns start fresh. Completed analyses that could not be saved still support session-only tracking and handoff exports. Resetting progress requires confirmation inside the workspace.

## Similar-incident search

Every incident gets a **signature** (concatenation of title + service + symptoms + summary + severity) and, when `OPENAI_API_KEY` is configured, a **1536-dim embedding**. The detail page shows up to 5 past incidents ranked by similarity.

Two backends, chosen at runtime:
- **`pgvector` + HNSW + cosine distance** — semantic match (preferred). Embeddings from `text-embedding-3-small` ($0.02/M tokens). Returns matches above `1 - cosine_distance > 0.4`.
- **`pg_trgm`** — lexical fallback when no embedding provider is configured. Returns matches with trigram similarity > 0.15.

The choice is automatic and shown in the UI (`semantic match (pgvector)` vs `lexical match (pg_trgm)`). Migration to OpenAI later is one env var away; existing rows backfill via `npm run backfill:similar`.

The signature deliberately excludes `raw_context` — logs and timestamps dominate that field and produce noisy matches.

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

Vercel production deployments fail closed for MCP and webhook traffic when
these tokens are missing. Set `ALLOW_PUBLIC_MACHINE_API=true` only for an
intentionally public deployment.

Vercel-provided client IP headers are used for rate limiting. Self-hosted
deployments ignore forwarded IP headers by default; set
`TRUST_PROXY_HEADERS=true` only when a trusted reverse proxy overwrites
`X-Forwarded-For` before traffic reaches the app.

Health endpoints: `/api/livez` is a dependency-free liveness probe;
`/api/healthz` is readiness and verifies required configuration plus Supabase.
Hosted deployments expose only status/version publicly; set `HEALTHCHECK_TOKEN`
and send it as a Bearer token to retrieve detailed dependency diagnostics.

## Known limitations

- **Distributed rate limiting is optional** (`src/lib/rateLimit.ts`) — configure Upstash REST credentials in production; without them the app deliberately falls back to per-instance memory counters and reports the capability as disabled in `/api/healthz`.
- **Judge ≠ ground truth** — same model family judges the analyzer. I guessed "~10–20% optimistic bias"; then I measured it. `npm run evals:crossjudge` holds each analysis fixed and re-scores it with an independent vendor (Claude Sonnet 4.6). Result over 20 analyses: the same-family judge scores **+0.24 higher on overall** (4.48 vs 4.24, ~5% — the guess was an overestimate), worst on `actionability`/`completeness` (−0.40 each), zero bias on `safety` (90% exact agreement). Pearson r 0.59, 70% within ±0.5. So: the bias is real but ~5%, not 10–20%, and it's concentrated, not uniform. Mitigation remains periodic human review (see [EVALUATION.md](./EVALUATION.md)).
- **Limited repeats** — the default eval batch uses 3 repeats per cell, but this is still too small for narrow confidence intervals.
- **Live diagnosis is tested only on simulated faults** — on 10 fault cases read from real Prometheus and Loki servers, the agent ranked the injected cause first in 24 of 29 runs, up from 16 of 29 before two fixes this test led to. A single call with all the evidence did about as well (24 of 30) at about a quarter of the cost. See the [method, failures and limits](./notes/reports/live-fault-eval.md). Deploy history has no live source.
- **5 scenarios is narrow** — real production has long tails.

## Tech stack

- Next.js 16 (App Router, RSC, Turbopack), TypeScript, Tailwind v4
- Vercel AI SDK 6 (`streamObject`, `generateObject`, `experimental_useObject`)
- DeepSeek API (analyzer + judge)
- Supabase (Postgres, service-role client on server)
- Zod (schemas everywhere — DB inserts, LLM outputs, API inputs)
- react-markdown + `@tailwindcss/typography` for postmortem rendering

## License

[MIT](./LICENSE)
