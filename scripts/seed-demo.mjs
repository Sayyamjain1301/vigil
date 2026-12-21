#!/usr/bin/env node
// Populates a running Vigil instance with a realistic demo organisation.
//   node scripts/seed-demo.mjs [http://localhost:8080]
const base = (process.argv[2] ?? 'http://localhost:8080').replace(/\/$/, '');
const call = async (method, path, token, body) => {
  const r = await fetch(`${base}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path}: ${j.error?.message ?? r.status}`);
  return j;
};
const email = `demo+${Date.now()}@example.com`;
const { token, orgId } = await call('POST', '/auth/register', null, { email, name: 'Demo Admin', password: 'DemoPassw0rd!', orgName: 'Demo Corp' });
const o = (p) => `/orgs/${orgId}${p}`;
const targets = [['Marketing site', 'https://example.com'], ['Docs', 'https://example.org'], ['API (health)', `${base}/healthz`]];
const monitors = [];
for (const [name, target] of targets) monitors.push(await call('POST', o('/monitors'), token, { name, type: 'http', target, intervalS: 30, tags: ['demo'], group: 'Public' }));
monitors.push(await call('POST', o('/monitors'), token, { name: 'TLS: example.com', type: 'tls', target: 'example.com', intervalS: 3600 }));
monitors.push(await call('POST', o('/monitors'), token, { name: 'Nightly backup job', type: 'heartbeat', intervalS: 86400, config: { graceS: 600 } }));
const page = await call('POST', o('/status-pages'), token, { title: 'Demo Corp Status', slug: `demo-${Date.now().toString(36)}`, components: monitors.slice(0, 3).map((m) => ({ name: m.name, monitorId: m.id })) });
await call('POST', o('/slos'), token, { monitorId: monitors[0].id, name: 'Website 99.9%', target: 99.9, windowDays: 30 });
console.log(`Seeded demo org.\n  login:       ${email} / DemoPassw0rd!\n  status page: ${page.url}\n  console:     ${base}/\n  API docs:    ${base}/docs`);
