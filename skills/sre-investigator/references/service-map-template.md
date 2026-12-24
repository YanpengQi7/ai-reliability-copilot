# Service Map Template

Use this shape when building or updating a service map.

## Service

- Name:
- Purpose:
- Environment:
- Criticality:

## Ownership

- Owner team:
- On-call path:
- Repo:
- Runbook:
- Escalation:

## Runtime

- Platform:
- Cluster / namespace / region:
- Deploy method:
- Release cadence:
- Feature flags / config source:

## Traffic Flow

- Upstream callers:
- Ingress / routing:
- Critical endpoints or jobs:
- Downstream services:
- External dependencies:

## Data Stores

- Primary database:
- Important tables / collections:
- Cache:
- Queue / stream:
- Data consistency notes:

## Observability

- Metrics:
- Logs:
- Traces:
- Dashboards:
- Alerts:
- SLOs:

## Change History

- Recent deploys:
- Recent config changes:
- Recent migrations:
- Recent dependency changes:

## Common Failure Modes

- 
- 
- 

## First Debug Checklist

1. Check user impact and severity.
2. Check recent deploys and config changes.
3. Check service error rate, latency, saturation, and traffic.
4. Check dependency errors, latency, and saturation.
5. Check logs/traces for dominant error signatures.
6. Check data stores, queues, and caches if symptoms point downstream.

## Evidence Sources Used

| Fact | Source | Freshness |
|---|---|---|
|  |  |  |

