# Architecture Discovery

Use this reference when the user asks to understand a service, map a service, onboard to a system, or debug a service whose architecture is unclear.

## Discovery Order

1. Local repo context:
   - `CLAUDE.md`
   - `README.md`
   - `docs/architecture*`
   - `docs/runbook*`
   - `docs/oncall*`
   - deployment manifests, service config, infra config, or package metadata
2. MCP sources, if available:
   - docs or wiki
   - service catalog
   - source control
   - dashboards
   - metrics
   - logs
   - traces
   - deploy/change history
   - tickets/incidents
3. User-provided context:
   - service name
   - symptom
   - environment
   - time window
   - suspected dependency

## What To Discover

- Ownership: team, on-call path, repo, runbook.
- Runtime: platform, cluster, namespace, region, deploy method.
- Traffic: upstream callers, ingress, routing, critical endpoints.
- Dependencies: downstream services, databases, caches, queues, streams, third-party APIs.
- Data path: primary tables, topics, queues, cache keys, consistency expectations.
- Observability: dashboards, metrics, logs, traces, alerts, SLOs.
- Change surface: deploys, feature flags, config changes, migrations, dependency changes.
- Common failure modes: deploy regression, dependency timeout, saturation, data issue, traffic spike, auth/cert/DNS/network issue.

## Rules

- Mark unknown fields as unknown. Do not fill gaps with guesses.
- Cite where each key fact came from: file, MCP tool, dashboard, runbook, or user input.
- If sources disagree, record the conflict and recommend the next source to check.
- Build the service map before making root-cause claims when architecture is unclear.

