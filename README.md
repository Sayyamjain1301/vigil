<h1 align="center">◉ Vigil</h1>
<p align="center"><b>Self-hosted incident response and reliability platform: alert noise reduction, service catalog, on-call, incident workflow, SLOs and DORA.</b></p>
<p align="center"><img alt="node" src="https://img.shields.io/badge/node-%E2%89%A524-3c873a"> <img alt="license" src="https://img.shields.io/badge/license-MIT-blue"> <img alt="tests" src="https://img.shields.io/badge/tests-61%20passing-30a46c"></p>

Vigil is what happens *after* something breaks. Alerts from Alertmanager, Grafana, Datadog, CloudWatch, Sentry, GitHub and others flow into one pipeline that de-duplicates, groups, silences and inhibits them, opens a single incident, finds the owning team through a service catalog, pages the right on-call human, and walks everyone through a checklist, runbooks and a post-mortem. Uptime checks are one small input, not the product.

```
 Alertmanager · Grafana · Datadog · CloudWatch · Sentry · GitHub · generic webhook · built-in checks
        │
        ▼  normalize → enrich → silence / inhibit / ignore → fingerprint dedupe → group → incident
 service catalog (owner team, dependency graph, blast radius) ──▶ escalation policy ──▶ on-call layers
        │                                                              │
        ▼                                                              ▼
 playbooks · runbooks · roles · war room · timeline          SMS · PagerDuty · Opsgenie · Slack · ntfy · …
        │
        ▼  post-mortem · action items · deploy markers · DORA · event SLOs with burn-rate paging
```

## Screenshots
| | |
|---|---|
| ![Overview](docs/screenshots/overview.png) | ![Alerts](docs/screenshots/alerts.png) |
| ![Incidents](docs/screenshots/incidents.png) | ![Services](docs/screenshots/services.png) |
| ![On-call](docs/screenshots/oncall.png) | ![Insights](docs/screenshots/insights.png) |

## What is new in 1.1
1. Alert ingestion with 9 source adapters
2. Label matchers (`=`, `!=`, `=~`, `!~`)
3. Fingerprint de-duplication
4. Group-by rules
5. Silences
6. Inhibition rules
7. Ignore and route rules
8. Stale-alert sweep and auto-resolve
9. Rule simulation (dry run)
10. Noise-reduction stats
11. Service catalog and teams
12. Dependency graph with cycle rejection
13. Blast radius
14. Health roll-up through dependencies
15. Mermaid and DOT export
16. Upstream-suspect detection
17. Layered on-call schedules
18. Day and hour restrictions
19. Shift swaps
20. Hand-off notes
21. Coverage-gap detection
22. ICS calendar export
23. On-call load and fairness report
24. Personal contact methods
25. Team-owned escalation policies
26. Incident roles
27. Labels
28. War-room URL
29. Public vs internal updates
30. Checklists and auto-apply playbooks
31. Runbook library with label matching
32. Action items
33. Incident templates
34. Incident merge
35. Similar incidents
36. Post-mortem Markdown
37. Timeline CSV (formula-injection safe)
38. Severity auto-escalation
39. Deploy markers
40. DORA metrics
41. Event-based SLOs
42. Multi-window burn-rate paging
43. Error-budget freeze
44. Service scorecards
45. Ops report
46. PagerDuty, Opsgenie, Twilio SMS, ntfy, Pushover, Google Chat and Mattermost channels
47. Channel message templates and severity filter
48. Channel quiet hours (critical breaks through)
49. Outbound event subscriptions (HMAC-signed)
50. Invitations and password reset
51. IP allow-list with lockout protection
52. Config-as-code export and apply (dry run, idempotent, prune)
53. Global search
54. New dashboard tabs: Alerts, Services, On-call, Insights
55. New CLI commands

See [CHANGELOG](CHANGELOG.md) for details.

## Quick start

```bash
git clone <this repo> && cd vigil
npm install && npm run build
JWT_SECRET=$(openssl rand -hex 32) npm start        # http://localhost:8080
node scripts/seed-demo.mjs                           # optional: demo org, monitors, status page
```

Docker:

```bash
export JWT_SECRET=$(openssl rand -hex 32)
docker compose up -d
```

Open <http://localhost:8080> for the web console, `/docs` for the API reference, `/status/<slug>` for a public page.

First monitor from the shell:

```bash
curl -s localhost:8080/api/v1/auth/register -H 'content-type: application/json' \
  -d '{"email":"you@example.com","name":"You","password":"Sup3rSecret!"}'          # → token + orgId
curl -s localhost:8080/api/v1/orgs/$ORG/monitors -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Website","type":"http","target":"https://example.com","intervalS":30,"retries":2}'
```

Cron jobs report in with a heartbeat (`vigil heartbeat <url>` or plain `curl`):

```bash
0 3 * * *  /usr/local/bin/backup.sh && curl -fsS $HEARTBEAT_URL
```

## Features (80+)

**Monitoring**
1. HTTP(S) checks with custom method, headers and body
2. TCP port checks
3. DNS checks (A, AAAA, CNAME, MX, TXT, NS) with expected-value assertion and custom nameserver
4. TLS certificate expiry with warning and critical thresholds
5. Heartbeat / dead-man's-switch monitors for cron jobs and workers
6. Keyword present / absent assertion
7. JSON-path assertion on response bodies
8. Status-code allow-lists with `2xx` and `200-299` range syntax
9. Latency threshold that flips a monitor to *degraded*
10. Redirect-following control
11. Per-monitor interval and timeout
12. Retries before declaring *down* (debounce)
13. Pause and resume
14. "Check now" on demand
15. Tags and groups
16. Search, filter and cursor pagination
17. Clone a monitor
18. Bulk pause / resume / delete
19. Scheduled maintenance windows (no alerts, excluded from uptime)
20. Flap detection that suppresses notification storms
21. Per-org monitor quota and minimum-interval guard

**Incident management**

22. Automatic incident on outage, automatic resolve on recovery
23. De-duplication per monitor and per external `dedupeKey`
24. Manual incident declaration
25. Acknowledge and assign
26. Full timeline of every state change and note
27. Severity levels (minor / major / critical) and re-triage
28. Post-mortems on resolved incidents
29. Reopen resolved incidents
30. Inbound event API (`trigger` / `resolve`) for Alertmanager, CI and custom systems

**Alerting and on-call**

31. HMAC-SHA256 signed webhooks
32. Slack channel
33. Discord channel
34. Microsoft Teams channel
35. Email channel with outbox and SMTP relay
36. Delivery retries with exponential-style backoff
37. Per-incident delivery log
38. One-click channel test
39. Multi-step, durable escalation policies (survive restarts)
40. Repeating escalation loops
41. Rotating on-call schedules
42. On-call overrides (shift swaps)
43. Upcoming-shift calendar
44. Default channels for monitors without a policy
45. Secrets masked in API responses

**Status pages**

46. Public, server-rendered status page
47. Machine-readable JSON status
48. 90-day uptime history bars
49. Atom feed of incidents
50. SVG status and uptime badges
51. Email subscribers with double opt-in and one-click unsubscribe
52. Incidents and maintenance shown publicly
53. Publish / unpublish toggle

**Analytics**

54. Uptime over 24h / 7d / 30d / custom windows
55. Latency percentiles (p50, p90, p95, p99), min, max, avg
56. Bucketed latency and failure time series
57. Daily uptime history
58. MTTA and MTTR
59. SLOs with error-budget and burn-rate tracking
60. CSV export of raw checks
61. Prometheus `/metrics`
62. Organisation overview

**Platform and security**

63. JWT authentication
64. scrypt password hashing
65. Account lockout after repeated failures
66. Token revocation ("log out everywhere", password change)
67. Multi-tenant organisations
68. Four-level RBAC (viewer, member, admin, owner) with last-owner protection
69. Scoped API keys (read / write / admin)
70. API-key expiry and revocation; keys stored hashed
71. Audit log of every configuration change
72. Rate limiting with standard headers
73. SSRF guard on monitors and webhooks
74. Strict schema validation on every request
75. OpenAPI 3.1 document generated from the routes
76. Live Server-Sent Events stream
77. Request IDs, security headers, CORS
78. Structured JSON logs with secret redaction
79. Liveness and readiness probes
80. Graceful shutdown
81. Retention pruning
82. Config export and import (backup / migrate)
83. Command-line client
84. Zero-build web console
85. Docker image (non-root, healthcheck) and Compose file
86. Versioned SQLite migrations, WAL mode
87. GitHub Actions CI

## Configuration
Everything is environment-driven; see [`.env.example`](.env.example). The important ones: `JWT_SECRET`, `PUBLIC_URL`, `DB_PATH`, `ALLOW_PRIVATE_TARGETS`, `RETENTION_DAYS`, `SMTP_URL`.

## CLI
```
vigil login <url> <api-key> <org-id>
vigil monitors | add <name> <type> <target> [intervalS] | check <id> | pause <id> | resume <id>
vigil incidents [--all] | ack <id> | resolve <id> | trigger <dedupe-key> <title>
vigil export > backup.json
```

## Webhook verification
```js
const expected = createHmac('sha256', secret).update(`${req.headers['x-vigil-timestamp']}.${rawBody}`).digest('hex');
const ok = req.headers['x-vigil-signature'] === `sha256=${expected}`;   // also reject old timestamps
```

## Development
```bash
npm test            # build + 38 integration and unit tests (real HTTP servers, no mocks)
npm run typecheck
```
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License
MIT
