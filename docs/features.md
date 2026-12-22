# Features in detail

What each part of the app does. For setup, see the [README](../README.md).

## Investigation evidence workspace

On **Investigate**, inspect the evidence captured by the investigator with local text search, kind and service filters, and cited/uncited views. Citation buttons in planner decisions, claims, and root-cause hypotheses open the referenced record, clearing filters that would hide it. Missing references and conflicting records with the same ID are called out for review. The reference audit checks record presence and identity, while factual support and arithmetic still require review.

Use **Copy investigation report**, **Download Markdown**, or **Download JSON** to keep the diagnosis, supporting and contradicting references, structured measurements and derivations, unresolved checks, planner decisions, read outcomes, usage, and presentation response together. Reports retain unknown severity and incomplete status, including investigations stopped by a budget or step cap. Exports always use the full run, regardless of evidence filters. The scenario and requested language are captured when the run starts; later selections do not relabel the report, and canceled responses cannot replace a newer result.

Evidence bodies, tool inputs and observations, and planner query fields are excluded by default. An explicit opt-in includes them with supported credential patterns redacted. Narratives and source metadata may still contain incident details; review the report before sharing. Original source hashes are labeled as provenance because omitted or redacted content cannot be verified against the original hashes. Filtering and exports run in the browser without additional model calls, server writes, or automatic browser storage.

## Local evidence intake

Use **Choose files** or drag log and alert files into the New page. Import up to five UTF-8 `.txt`, `.log`, `.json`, `.md`, or `.csv` files, preview the combined evidence, then append it to the current context or explicitly replace it. A single replacement keeps alert JSON intact for **Parse alert JSON**. File reads happen in the browser; contents are sent only when you start analysis. Invalid batches and context over the 50,000-character limit leave the existing evidence intact, with no silent truncation.

The **Credential check** shows detected credential types and their locations without repeating the matched credentials. You can redact in the editor, and analysis automatically redacts supported patterns in the browser before submission. The saved input snapshot and exported raw context use that same sanitized input. Private-key redaction removes the complete key block, including truncated blocks. Detection covers known patterns; review evidence for other sensitive information.

## The 9-section output schema

Enforced by Zod ([`src/lib/schema.ts`](../src/lib/schema.ts)):

1. **Summary** + severity badge with quantitative reasoning
2. **Severity** (SEV1/2/3) — apply rubric strictly
3. **Root cause hypotheses** (3–5, ranked by likelihood with cited evidence)
4. **Investigation checklist** (copy-pasteable commands, expected outputs)
5. **Mitigation plan** (with risk + mandatory rollback per step)
6. **Customer impact** (externally-facing)
7. **Postmortem draft** (markdown, all H2 sections in order)
8. **Follow-ups** (P0–P2, tied to owner roles)
9. **Severity reasoning** (citing the rubric rule applied)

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

## Knowledge base (internal RAG)

Make the AI understand **your company**: drop your runbooks, postmortems, and service catalog into `sample-kb/` (or any directory), then `npm run kb:ingest`. Every subsequent analysis automatically retrieves the top-5 most relevant chunks and injects them into the prompt as `# Internal context`, so the LLM grounds its answer in *your* systems instead of generic SRE advice.

- **Storage:** `kb_documents` (one row per file, dedupe by content hash) + `kb_chunks` (paragraph-aware chunks ~1500 chars with 150-char overlap)
- **Embeddings:** OpenAI `text-embedding-3-small` (1536-dim) when `OPENAI_API_KEY` is set; **falls back to pg_trgm** otherwise
- **Audit trail:** `analysis_kb_chunks` records which chunks fed which analysis with their similarity scores. Detail page shows "📚 Internal docs used by the AI" with bracket-numbered citations matching what was in the prompt.
- **CLI:** `npm run kb:ingest -- ./docs/runbooks` (idempotent via SHA256 content hash, skip-if-unchanged)
- **Sample docs** in `sample-kb/` show what's expected — replace with yours.

The signature for similarity retrieval is the chunk text itself. Service-catalog snippets, runbook playbook steps, and past postmortems all index correctly.

## Similar-incident search

Every incident gets a **signature** (concatenation of title + service + symptoms + summary + severity) and, when `OPENAI_API_KEY` is configured, a **1536-dim embedding**. The detail page shows up to 5 past incidents ranked by similarity.

Two backends, chosen at runtime:
- **`pgvector` + HNSW + cosine distance** — semantic match (preferred). Embeddings from `text-embedding-3-small` ($0.02/M tokens). Returns matches above `1 - cosine_distance > 0.4`.
- **`pg_trgm`** — lexical fallback when no embedding provider is configured. Returns matches with trigram similarity > 0.15.

The choice is automatic and shown in the UI (`semantic match (pgvector)` vs `lexical match (pg_trgm)`). Migration to OpenAI later is one env var away; existing rows backfill via `npm run backfill:similar`.

The signature deliberately excludes `raw_context` — logs and timestamps dominate that field and produce noisy matches.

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
