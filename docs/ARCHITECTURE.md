# Architecture

```
            ┌────────────────────────────── Fastify HTTP layer ──────────────────────────────┐
 clients ─▶ │ Router: rate-limit → authenticate (JWT | API key) → org + role check → zod parse │
            └───────────────┬─────────────────────────────────────────────────────────────────┘
                            ▼
   ┌───────────────────────────────────── App (composition root) ─────────────────────────────┐
   │ AccountService   MonitorService   IncidentService   AlertService   StatusPageService      │
   │ OnCallService    AnalyticsService Notifier          Scheduler      Retention / Transfer   │
   └───────────┬───────────────────────────────┬───────────────────────────────┬──────────────┘
               ▼                               ▼                               ▼
        DB (node:sqlite, WAL)            EventBus (in-process)          checkers.ts (http/tcp/dns/tls)
```

## Request path
`Router.mount()` wraps every declared `RouteSpec`. Declaring a route once yields: the Fastify handler, validation, RBAC enforcement and the OpenAPI entry (`/api/v1/openapi.json`).

## Monitoring loop
1. `Scheduler.tick()` (every second) selects monitors whose `last_checked_at + interval` has elapsed, bounded by `MAX_CONCURRENT_CHECKS`.
2. `runCheck()` executes the protocol check and returns `up | degraded | down` with latency.
3. `processResult()` stores the sample, applies the retry debounce (`consecutive_failures > retries`), honours maintenance windows, records the state transition and emits `monitor.down`, `monitor.recovered`, `monitor.degraded`.
4. Heartbeat monitors are passive: pings update `heartbeat_last_at`; the tick declares them down when the deadline plus grace passes.

## Incident → alert pipeline
`monitor.down` → `IncidentService.open()` (deduplicated per monitor or `dedupeKey`) → emits `incident.opened` → `AlertService`:
- flapping monitors (≥ `FLAP_THRESHOLD` state changes in `FLAP_WINDOW_MINUTES`) are annotated but not paged;
- with an escalation policy, an `escalation_runs` row is created and executed by `processEscalations()`. The run is stored in the database, so a restart never loses a pending escalation; acknowledging or resolving cancels it;
- without a policy, all enabled default channels are notified.

`Notifier.deliver()` retries with the configured backoff and writes every attempt outcome to `alert_log`.

## Data
SQLite in WAL mode with versioned migrations (`PRAGMA user_version`). Time series live in `check_results`; `RETENTION_DAYS` bounds growth. Daily uptime buckets are computed in SQL.

## Why these choices
- **SQLite**: single-binary deployment, zero ops, and ample throughput for tens of thousands of checks per minute; the `DB` wrapper is the only place that would change for Postgres.
- **In-process event bus**: keeps services decoupled without a broker; for horizontal scale the bus and scheduler lease are the two seams to externalise.
- **No ORM**: queries are explicit and indexed; rows are mapped to DTOs at the service boundary.

## Known limits
Single-node scheduler (run one replica per database). Email goes through a minimal plain-text SMTP relay (put a local MTA in front for TLS/auth).
