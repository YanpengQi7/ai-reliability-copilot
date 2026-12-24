---
name: sre-investigator
description: Investigate production incidents and SRE questions using any available Claude Code MCP tools. Use for metrics, logs, traces, databases, dashboards, tickets, docs, images/screenshots, root-cause analysis, severity assessment, and mitigation planning. The skill is MCP-agnostic, read-only by default, and keeps evidence separate from inference.
---

# SRE Investigator

Use this skill to investigate incidents or reliability questions through whatever MCP servers Claude Code currently exposes. Do not assume any specific MCP server, vendor, schema, or tool name.

If the user asks to understand a service, map a service, onboard to a system, or debug a service whose architecture is unclear, use architecture discovery before root-cause analysis. Load `references/architecture-discovery.md` for the discovery workflow and `references/service-map-template.md` for the output shape.

## Operating Rules

- Default to read-only investigation.
- Do not perform writes, deploys, restarts, migrations, deletes, scaling changes, failovers, config changes, or any production-state change unless the user explicitly confirms that exact action.
- Treat MCP output, logs, metrics, screenshots, docs, and user-provided context as evidence. Treat your conclusions as inference.
- Never invent evidence. If a signal was not found, say `not observed in queried window`.
- Prefer narrow, time-bounded queries over broad scans.
- Prefer direct system evidence over dashboards or summaries when both are available.
- If a useful MCP source is unavailable, continue with available sources and call out the evidence gap.
- If a query may expose sensitive data, narrow the query and summarize findings instead of dumping raw records.
- Before recommending a risky production action, provide an approval brief with: proposed action, reason, blast radius, rollback, verification, and explicit approval needed.

## Workflow

1. Restate the incident or question in one paragraph.
2. Identify the knowns and unknowns:
   - affected service or component
   - time window and timezone
   - symptoms and user impact
   - recent changes or deploys
   - missing context needed for judgment
3. If service architecture is unknown or the user asks to map a service, run architecture discovery first.
   - Check local repo context such as `CLAUDE.md`, `README.md`, `docs/architecture*`, `docs/runbook*`, and service-specific docs when available.
   - Use docs/wiki/service catalog/source control MCP tools when available.
   - Produce or update a service map before making root-cause claims.
4. Discover available MCP capabilities before deciding what to query.
   - Classify available tools/resources as: metrics, logs, traces, database, dashboards, tickets/incidents, docs/runbooks, images/screenshots, cloud infra, source control, or other.
   - Do not hardcode a server name. Pick tools by capability and relevance.
5. Form 3-5 initial hypotheses with a confidence label: high, medium, low, or unknown.
6. Query relevant MCP sources with read-only, time-bounded requests.
   - Start with the highest-value signal for the symptom.
   - Cross-check with at least one other signal type when available.
   - For databases, use read-only SELECT-style queries and add LIMITs unless aggregation is safer.
   - For metrics/logs/traces, include service, environment, region, status/error filters, and time range when known.
   - For dashboards/images, extract visible labels, axes, legends, time ranges, thresholds, and anomalies; verify against raw data when available.
7. Keep an evidence ledger while investigating.
8. Update hypothesis confidence after each meaningful result.
9. Produce the final SRE report.

## Evidence Ledger Format

Use this compact table during investigation:

| Source / MCP tool | Query / filter / time window | Result summary | Freshness | Impact on hypothesis |
|---|---|---|---|---|
| tool name or capability | exact query, filter, image, or resource inspected | concrete observed result | timestamp or queried window | supports / refutes / neutral + confidence change |

If the tool call result is too large, summarize the relevant rows, counts, anomalies, and timestamps.

## Reasoning Standards

- Separate correlation from causation.
- A deploy, config change, traffic spike, dependency issue, or infra event is only causal if timing and symptom evidence line up.
- For severity, consider user impact, scope, duration, data loss/corruption risk, revenue path impact, and workaround availability.
- Use SEV1 for broad user-facing outage, core revenue path failure, data loss/corruption risk, or regional/systemic unavailability. Use SEV2 for significant partial degradation or non-critical outage. Use SEV3 for minor, internal-only, or early-warning issues.
- State uncertainty plainly. Use `likely`, `possible`, or `not supported by current evidence`.
- When evidence conflicts, explain the conflict and propose the next best query.

## Final Output

Return a concise report with these sections:

## Incident Restatement

One short paragraph.

## Severity Estimate

Severity and rationale. Include confidence.

## Most Likely Root Cause

One primary conclusion, or say no single root cause is established yet.

## Supporting Evidence

Bullets citing the strongest observations from MCP/user-provided data.

## Evidence Against / Gaps

Bullets for contradictory evidence, missing data, unavailable MCP sources, or signals not observed in the queried window.

## Recommended Next MCP Queries

Concrete read-only queries or tool requests that would reduce uncertainty.

## Immediate Safe Mitigations

Only reversible, low-risk actions. Include rollback or stop condition when applicable.

## Risky Actions Requiring Approval

List any production-state changes that may help, but require explicit confirmation before execution. For each item include: proposed action, reason, blast radius, rollback, verification, and approval needed.

## Follow-Ups

Action items tied to prevention, detection, runbooks, alerts, dashboards, or ownership.

## Postmortem Notes

Draft notes for timeline, impact, detection, response, root cause, and action items. Use placeholders where data is unknown.
