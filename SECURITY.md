# Security Policy

## Reporting a vulnerability
Please open a private security advisory on GitHub ("Security" tab → "Report a vulnerability"). Do not file public issues for vulnerabilities. You will receive an acknowledgement within 72 hours.

## Built-in protections
- Passwords hashed with scrypt (N=16384) and per-user salts; constant-time comparison everywhere secrets are compared.
- Account lockout after repeated failures; "log out everywhere" and password change revoke all previously issued JWTs.
- API keys are stored only as SHA-256 hashes, shown once, scoped (`read`/`write`/`admin`), optionally expiring and revocable.
- SSRF guard: monitor targets and notification URLs that resolve to loopback, private, link-local or metadata addresses are refused unless `ALLOW_PRIVATE_TARGETS=true`.
- Outgoing webhooks are HMAC-SHA256 signed (`x-vigil-signature`, `x-vigil-timestamp`).
- Strict request validation (zod), per-key/IP rate limiting, security headers, structured logs with secret redaction.
- Tenant isolation: every org-scoped query is bound to the organisation resolved from the caller's membership or key.

## Deployment checklist
1. Set a strong `JWT_SECRET` (the process warns and uses an ephemeral one otherwise).
2. Terminate TLS in front of Vigil and set `PUBLIC_URL`.
3. Set `CORS_ORIGIN` to your console origin and `METRICS_TOKEN` if `/metrics` is reachable from untrusted networks.
4. Keep `ALLOW_PRIVATE_TARGETS=false` unless you deliberately monitor internal services.
