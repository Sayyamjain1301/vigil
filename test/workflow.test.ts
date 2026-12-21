import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { buildServer } from '../src/http/server.js';
import { harness, receiver, target, waitFor, type Harness, type Receiver, type Target } from './helpers.js';

let h: Harness;
let t: Target;
let rx: Receiver;
let token: string, orgId: string;
const P = () => `/api/v1/orgs/${orgId}`;
const post = (path: string, body?: unknown) => h.inject('POST', P() + path, { token, body });
const get = (path: string) => h.inject('GET', P() + path, { token });

before(async () => {
  h = await harness();
  t = await target();
  rx = await receiver();
  ({ token, orgId } = await h.register('ops@example.com', 'Ops'));
});
after(async () => { await t.close(); await rx.close(); await h.close(); });

const mkMonitor = async (over: Record<string, unknown> = {}) =>
  (await post('/monitors', { name: `m${Math.random().toString(36).slice(2, 7)}`, type: 'http', target: t.url, intervalS: 1, retries: 0, timeoutMs: 1500, ...over })).json;

test('monitor validation rejects bad input and SSRF targets', async () => {
  assert.equal((await post('/monitors', { name: 'x', type: 'http', target: 'not a url' })).status, 400);
  assert.equal((await post('/monitors', { name: 'x', type: 'tcp', target: 'nohostport' })).status, 400);
  assert.equal((await post('/monitors', { name: 'x', type: 'http', target: t.url, intervalS: 0 })).status, 400);
  const strict = await harness({ allowPrivateTargets: false });
  const u = await strict.register();
  const r = await strict.inject('POST', `/api/v1/orgs/${u.orgId}/monitors`, { token: u.token, body: { name: 'meta', type: 'http', target: 'http://169.254.169.254/latest' } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /private address/);
  await strict.close();
});

test('http check: up, then down on 500, auto-incident, auto-resolve on recovery', async () => {
  const m = await mkMonitor({ name: 'api' });
  t.setStatus(200);
  const up = (await post(`/monitors/${m.id}/check`)).json;
  assert.equal(up.status, 'up');
  assert.equal((await get(`/monitors/${m.id}`)).json.status, 'up');

  t.setStatus(500);
  assert.equal((await post(`/monitors/${m.id}/check`)).json.status, 'down');
  assert.equal((await get(`/monitors/${m.id}`)).json.status, 'down');
  const inc = (await get('/incidents?status=active')).json.items.find((i: any) => i.monitorId === m.id);
  assert.ok(inc, 'incident opened');
  assert.equal(inc.source, 'auto');

  await post(`/monitors/${m.id}/check`); // still down: must not create a duplicate
  assert.equal((await get('/incidents?status=active')).json.items.filter((i: any) => i.monitorId === m.id).length, 1);

  t.setStatus(200);
  await post(`/monitors/${m.id}/check`);
  const after = (await get(`/incidents/${inc.id}`)).json;
  assert.equal(after.status, 'resolved');
  assert.ok(after.timeToResolveMs >= 0);
  assert.ok(after.updates.some((u: any) => /recovered/i.test(u.message)));
  const hist = (await get(`/monitors/${m.id}/state-history`)).json;
  assert.deepEqual(hist.map((x: any) => x.to), ['up', 'down', 'up'].reverse());
});

test('retries debounce transient failures', async () => {
  const m = await mkMonitor({ retries: 2 });
  t.setStatus(200); await post(`/monitors/${m.id}/check`);
  t.setStatus(500);
  await post(`/monitors/${m.id}/check`); await post(`/monitors/${m.id}/check`);
  assert.equal((await get(`/monitors/${m.id}`)).json.status, 'up');
  await post(`/monitors/${m.id}/check`);
  assert.equal((await get(`/monitors/${m.id}`)).json.status, 'down');
  t.setStatus(200);
});

test('keyword, JSON-path and latency assertions', async () => {
  t.setStatus(200); t.setBody('{"status":"healthy","db":{"ok":true}}');
  const kw = await mkMonitor({ config: { keyword: 'healthy' } });
  assert.equal((await post(`/monitors/${kw.id}/check`)).json.status, 'up');
  const bad = await mkMonitor({ config: { keyword: 'zzz' } });
  const r = (await post(`/monitors/${bad.id}/check`)).json;
  assert.equal(r.status, 'down'); assert.match(r.message, /missing/);
  const jp = await mkMonitor({ config: { jsonPath: '$.db.ok', jsonExpected: true } });
  assert.equal((await post(`/monitors/${jp.id}/check`)).json.status, 'up');
  const jpBad = await mkMonitor({ config: { jsonPath: '$.status', jsonExpected: 'broken' } });
  assert.equal((await post(`/monitors/${jpBad.id}/check`)).json.status, 'down');
  t.setDelay(120);
  const slow = await mkMonitor({ config: { maxLatencyMs: 50 } });
  assert.equal((await post(`/monitors/${slow.id}/check`)).json.status, 'degraded');
  t.setDelay(0); t.setBody('ok');
});

test('tcp check and timeout handling', async () => {
  const port = new URL(t.url).port;
  const ok = await mkMonitor({ type: 'tcp', target: `127.0.0.1:${port}` });
  assert.equal((await post(`/monitors/${ok.id}/check`)).json.status, 'up');
  const closed = await mkMonitor({ type: 'tcp', target: '127.0.0.1:1' });
  assert.equal((await post(`/monitors/${closed.id}/check`)).json.status, 'down');
  t.setDelay(800);
  const slow = await mkMonitor({ timeoutMs: 200 });
  const r = (await post(`/monitors/${slow.id}/check`)).json;
  assert.equal(r.status, 'down'); assert.match(r.message, /Timed out/);
  t.setDelay(0);
});

test('heartbeat monitor: ping keeps it up, silence takes it down', async () => {
  const m = await mkMonitor({ type: 'heartbeat', target: '', intervalS: 1, config: { graceS: 0 } });
  assert.match(m.heartbeatUrl, /\/api\/v1\/heartbeat\//);
  const token_ = m.heartbeatUrl.split('/').pop();
  assert.equal((await h.inject('GET', `/api/v1/heartbeat/${token_}`)).status, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await get(`/monitors/${m.id}`)).json.status, 'up');
  h.app.db.run('UPDATE monitors SET heartbeat_last_at = ? WHERE id = ?', Date.now() - 5000, m.id);
  const r = (await post(`/monitors/${m.id}/check`)).json;
  assert.equal(r.status, 'down'); assert.match(r.message, /No heartbeat/);
  assert.equal((await h.inject('GET', '/api/v1/heartbeat/bogus')).status, 404);
});

test('scheduler tick runs due monitors only', async () => {
  const m = await mkMonitor({ intervalS: 3600 });
  const before = t.hits();
  await h.app.scheduler.tick(); await h.app.scheduler.idle();
  assert.ok(t.hits() > before);
  const mid = t.hits();
  await h.app.scheduler.tick(); await h.app.scheduler.idle();
  assert.equal(t.hits(), mid, 'interval not elapsed, no new checks');
  await post(`/monitors/${m.id}/pause`);
  h.app.db.run('UPDATE monitors SET last_checked_at = 0 WHERE id = ?', m.id);
  await h.app.scheduler.tick(); await h.app.scheduler.idle();
  assert.equal((await get(`/monitors/${m.id}`)).json.paused, true);
});

test('maintenance window suppresses outage incidents', async () => {
  const m = await mkMonitor({ name: 'maint' });
  const now = Date.now();
  assert.equal((await post('/maintenance', { name: 'db upgrade', startsAt: now - 1000, endsAt: now + 60_000, monitorIds: [m.id] })).status, 201);
  t.setStatus(503);
  await post(`/monitors/${m.id}/check`);
  assert.equal((await get(`/monitors/${m.id}`)).json.status, 'maintenance');
  assert.equal((await get('/incidents?status=active')).json.items.filter((i: any) => i.monitorId === m.id).length, 0);
  t.setStatus(200);
});

test('incident lifecycle: declare, ack, update, assign, resolve, postmortem, reopen', async () => {
  const me = (await h.inject('GET', '/api/v1/me', { token })).json.user;
  const i = (await post('/incidents', { title: 'Checkout degraded', severity: 'critical', message: 'Investigating' })).json;
  assert.equal(i.status, 'open');
  assert.equal((await post(`/incidents/${i.id}/postmortem`, { text: 'x' })).status, 404);
  assert.equal((await h.inject('PUT', `${P()}/incidents/${i.id}/postmortem`, { token, body: { text: 'too early' } })).status, 400);
  const ack = (await post(`/incidents/${i.id}/acknowledge`)).json;
  assert.equal(ack.status, 'acknowledged'); assert.equal(ack.assigneeId, me.id);
  await post(`/incidents/${i.id}/updates`, { message: 'Rolled back release 42' });
  assert.equal((await h.inject('PUT', `${P()}/incidents/${i.id}/severity`, { token, body: { severity: 'minor' } })).json.severity, 'minor');
  assert.equal((await h.inject('PUT', `${P()}/incidents/${i.id}/assignee`, { token, body: { userId: 'usr_ghost' } })).status, 400);
  const res = (await post(`/incidents/${i.id}/resolve`, { message: 'Fixed' })).json;
  assert.equal(res.status, 'resolved');
  assert.equal((await h.inject('PUT', `${P()}/incidents/${i.id}/postmortem`, { token, body: { text: 'Root cause: bad deploy' } })).json.postmortem, 'Root cause: bad deploy');
  assert.equal((await post(`/incidents/${i.id}/reopen`)).json.status, 'open');
  const full = (await get(`/incidents/${i.id}`)).json;
  assert.ok(full.updates.length >= 5);
  const stats = (await get('/incident-stats')).json;
  assert.ok(stats.total >= 1 && stats.mttrMs !== undefined);
});

test('inbound event API dedupes by key and resolves', async () => {
  const key = (await post('/api-keys', { name: 'alertmanager', scopes: ['write'] })).json.key;
  const ev = (body: object) => h.inject('POST', `${P()}/events`, { key, body });
  const a = await ev({ action: 'trigger', dedupeKey: 'disk-full-web1', title: 'Disk full on web1' });
  const b = await ev({ action: 'trigger', dedupeKey: 'disk-full-web1' });
  assert.equal(a.status, 202); assert.equal(a.json.deduped, false);
  assert.equal(b.json.deduped, true); assert.equal(b.json.incidentId, a.json.incidentId);
  assert.equal((await get(`/incidents/${a.json.incidentId}`)).json.eventCount, 2);
  assert.equal((await ev({ action: 'resolve', dedupeKey: 'disk-full-web1' })).json.resolved, true);
});

test('webhook channel delivers an HMAC-signed payload on incident', async () => {
  const ch = (await post('/channels', { name: 'hook', type: 'webhook', isDefault: true, config: { url: rx.url, secret: 's3cret' } })).json;
  assert.equal(ch.config.secret, '********');
  assert.equal((await post(`/channels/${ch.id}/test`)).json.ok, true);
  rx.requests.length = 0;
  const i = (await post('/incidents', { title: 'Signed alert test', severity: 'major' })).json;
  const req = await waitFor(() => rx.requests.find((r) => JSON.parse(r.body).incidentId === i.id));
  const ts = req.headers['x-vigil-timestamp'] as string;
  const expected = createHmac('sha256', 's3cret').update(`${ts}.${req.body}`).digest('hex');
  assert.equal(req.headers['x-vigil-signature'], `sha256=${expected}`);
  await post(`/incidents/${i.id}/resolve`, {});
  await waitFor(() => rx.requests.find((r) => JSON.parse(r.body).event === 'incident.resolved' && JSON.parse(r.body).incidentId === i.id));
  const log = (await get(`/incidents/${i.id}/alerts`)).json;
  assert.ok(log.some((l: any) => l.status === 'delivered'));
  await h.inject('PATCH', `${P()}/channels/${ch.id}`, { token, body: { isDefault: false } });
});

test('failed delivery is logged, not thrown', async () => {
  const dead = await receiver(); const url = dead.url; await dead.close();
  const ch = (await post('/channels', { name: 'dead', type: 'slack', config: { url } })).json;
  const r = (await post(`/channels/${ch.id}/test`)).json;
  assert.equal(r.ok, false);
  assert.ok((await get('/alert-log')).json.some((l: any) => l.channelId === ch.id && l.status === 'failed'));
});

test('escalation policy: step 1 immediately, step 2 after delay, ack cancels', async () => {
  const c1 = (await post('/channels', { name: 'primary', type: 'webhook', config: { url: rx.url + '/p1' } })).json;
  const c2 = (await post('/channels', { name: 'secondary', type: 'webhook', config: { url: rx.url + '/p2' } })).json;
  const owner = (await h.inject('GET', '/api/v1/me', { token })).json.user;
  const sch = (await post('/schedules', { name: 'primary on-call', rotation: { startAt: Date.now() - 1000, shiftHours: 24, userIds: [owner.id] } })).json;
  assert.equal(sch.onCallNow, owner.id);
  const pol = (await post('/policies', { name: 'prod', steps: [{ delayS: 0, channelIds: [c1.id], scheduleIds: [sch.id] }, { delayS: 600, channelIds: [c2.id] }] })).json;
  t.setStatus(500);
  const m = await mkMonitor({ name: 'esc', policyId: pol.id });
  rx.requests.length = 0;
  await post(`/monitors/${m.id}/check`);
  const inc = (await get('/incidents?status=active')).json.items.find((i: any) => i.monitorId === m.id);
  await waitFor(() => rx.requests.find((r) => JSON.parse(r.body).incidentId === inc.id));
  assert.ok(h.app.db.all("SELECT * FROM outbox WHERE subject LIKE '%On-call page%'").length >= 1, 'on-call user paged');
  assert.equal(rx.requests.filter((r) => JSON.parse(r.body).incidentId === inc.id).length, 1);
  // step 2 is due only after 600s: force it due, then acknowledge before it runs
  h.app.db.run("UPDATE escalation_runs SET next_at = ? WHERE incident_id = ?", Date.now() - 1, inc.id);
  await post(`/incidents/${inc.id}/acknowledge`);
  await h.app.alerts.processEscalations();
  assert.equal(rx.requests.filter((r) => r.body.includes(inc.id) && r.body.includes('step 2')).length, 0, 'ack cancelled escalation');

  // a second incident that is NOT acknowledged does escalate
  const m2 = await mkMonitor({ name: 'esc2', policyId: pol.id });
  await post(`/monitors/${m2.id}/check`);
  const inc2 = (await get('/incidents?status=active')).json.items.find((i: any) => i.monitorId === m2.id);
  await waitFor(() => rx.requests.find((r) => r.body.includes(inc2.id)));
  h.app.db.run("UPDATE escalation_runs SET next_at = ? WHERE incident_id = ?", Date.now() - 1, inc2.id);
  await h.app.alerts.processEscalations();
  assert.ok(rx.requests.some((r) => r.body.includes(inc2.id) && r.body.includes('step 2/2')));
  t.setStatus(200);
});

test('flapping monitors have notifications suppressed', async () => {
  const f = await harness({ flapThreshold: 3 });
  const u = await f.register();
  const base = `/api/v1/orgs/${u.orgId}`;
  await f.inject('POST', `${base}/channels`, { token: u.token, body: { name: 'hook', type: 'webhook', isDefault: true, config: { url: rx.url + '/flap' } } });
  const m = (await f.inject('POST', `${base}/monitors`, { token: u.token, body: { name: 'flappy', type: 'http', target: t.url, intervalS: 1, retries: 0 } })).json;
  for (const s of [200, 500, 200, 500]) { t.setStatus(s); await f.inject('POST', `${base}/monitors/${m.id}/check`, { token: u.token }); }
  t.setStatus(200);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(f.app.monitors.isFlapping(m.id));
  const inc = (await f.inject('GET', `${base}/incidents`, { token: u.token })).json.items[0];
  const timeline = (await f.inject('GET', `${base}/incidents/${inc.id}`, { token: u.token })).json.updates;
  assert.ok(timeline.some((x: any) => /flapping/.test(x.message)));
  await f.close();
});

test('status page: public JSON/HTML, feed, badge, subscribers', async () => {
  const m = await mkMonitor({ name: 'Website' });
  t.setStatus(200); await post(`/monitors/${m.id}/check`);
  const pg = (await post('/status-pages', { title: 'Acme Status', slug: 'acme', description: 'Live status', components: [{ name: 'Website', monitorId: m.id }] })).json;
  assert.equal((await post('/status-pages', { title: 'Dup', slug: 'acme', components: [] })).status, 409);
  const pub = await h.inject('GET', '/api/v1/public/status/acme');
  assert.equal(pub.status, 200);
  assert.equal(pub.json.status, 'operational');
  assert.equal(pub.json.components[0].history.length, 90);
  const html = await h.inject('GET', '/status/acme');
  assert.match(html.text, /Acme Status/); assert.match(html.text, /All|Operational/);
  assert.match((await h.inject('GET', '/status/acme/feed.atom')).text, /<feed/);
  const badge = await h.inject('GET', `/badge/${m.id}.svg`);
  assert.equal(badge.headers['content-type'], 'image/svg+xml'); assert.match(badge.text, /up/);
  assert.equal((await h.inject('GET', '/badge/mon_unknown.svg')).status, 404);

  t.setStatus(500); await post(`/monitors/${m.id}/check`);
  assert.equal((await h.inject('GET', '/api/v1/public/status/acme')).json.status, 'major_outage');
  t.setStatus(200);

  assert.equal((await h.inject('POST', '/api/v1/public/status/acme/subscribe', { body: { email: 'fan@example.com' } })).status, 202);
  const token_ = h.app.db.get('SELECT token FROM subscribers WHERE email = ?', 'fan@example.com')!.token;
  assert.equal((await h.inject('GET', `/api/v1/public/confirm/${token_}`)).status, 200);
  assert.equal((await get(`/status-pages/${pg.id}/subscribers`)).json[0].confirmed, 1);
  await post(`/monitors/${m.id}/check`);
  assert.equal((await h.inject('PATCH', `${P()}/status-pages/${pg.id}`, { token, body: { published: false } })).status, 200);
  assert.equal((await h.inject('GET', '/api/v1/public/status/acme')).status, 404);
  assert.equal((await h.inject('GET', '/api/v1/public/unsubscribe/' + token_)).status, 200);
});

test('analytics: uptime, percentiles, SLO error budget, Prometheus', async () => {
  const m = await mkMonitor({ name: 'slo-target' });
  for (let i = 0; i < 9; i++) await post(`/monitors/${m.id}/check`);
  t.setStatus(500); await post(`/monitors/${m.id}/check`); t.setStatus(200);
  const rep = (await get(`/monitors/${m.id}/report`)).json;
  assert.equal(rep.windows['24h'].checks, 10);
  assert.equal(rep.windows['24h'].uptimePct, 90);
  assert.ok(rep.latency.p95 >= rep.latency.p50);
  const slo = (await post('/slos', { monitorId: m.id, name: '99% availability', target: 99, windowDays: 30 })).json;
  assert.equal(slo.state, 'breached');
  assert.equal(slo.errorBudget.remainingPct, 0);
  const ok = (await post('/slos', { monitorId: m.id, name: 'lenient', target: 50, windowDays: 30 })).json;
  assert.equal(ok.state, 'healthy');
  const ts = (await get(`/monitors/${m.id}/timeseries?buckets=4`)).json;
  assert.ok(ts.length >= 1);
  const csv = await h.inject('GET', `${P()}/monitors/${m.id}/export.csv`, { token });
  assert.equal(csv.text.trim().split('\n').length, 11);
  const prom = await h.inject('GET', '/metrics');
  assert.match(prom.text, /vigil_monitor_up\{/); assert.match(prom.text, /vigil_checks_total/);
  const ov = (await get('/overview')).json;
  assert.ok(ov.monitors.total >= 5);
});

test('export / import round trip into a fresh organisation', async () => {
  const data = (await get('/export')).json;
  assert.equal(data.version, 1);
  assert.ok(data.monitors.length > 3);
  const other = await h.register();
  const out = await h.inject('POST', `/api/v1/orgs/${other.orgId}/import`, { token: other.token, body: data });
  assert.equal(out.status, 200);
  assert.ok(out.json.monitors > 3);
  // slugs are globally unique, so the only acceptable skip is the conflicting public status page
  assert.deepEqual(out.json.skipped, ['status page acme: Slug "acme" is taken']);
  const list = (await h.inject('GET', `/api/v1/orgs/${other.orgId}/monitors?limit=200`, { token: other.token })).json.items;
  assert.equal(list.length, out.json.monitors);
});

test('monitor management: filters, clone, bulk, groups, tags, quota', async () => {
  const a = await mkMonitor({ name: 'Billing API', tags: ['prod', 'billing'], group: 'Payments' });
  await mkMonitor({ name: 'Search', tags: ['staging'], group: 'Core' });
  assert.ok((await get('/monitors?tag=billing')).json.items.some((m: any) => m.id === a.id));
  assert.ok((await get('/monitors?q=Billing')).json.items.length >= 1);
  assert.ok((await get('/monitors?group=Payments')).json.items.every((m: any) => m.group === 'Payments'));
  const clone = (await post(`/monitors/${a.id}/clone`)).json;
  assert.equal(clone.paused, true); assert.match(clone.name, /copy/);
  const patched = (await h.inject('PATCH', `${P()}/monitors/${a.id}`, { token, body: { name: 'Billing API v2' } })).json;
  assert.equal(patched.name, 'Billing API v2'); assert.deepEqual(patched.tags, ['prod', 'billing']); assert.equal(patched.intervalS, 1);
  const bulk = (await post('/monitors/bulk', { action: 'pause', ids: [a.id, clone.id] })).json;
  assert.equal(bulk.affected, 2);
  assert.ok((await get('/groups')).json.length >= 2);
  assert.ok((await get('/tags')).json.some((x: any) => x.tag === 'prod'));
  const small = await harness({ maxMonitorsPerOrg: 1 });
  const u = await small.register();
  await small.inject('POST', `/api/v1/orgs/${u.orgId}/monitors`, { token: u.token, body: { name: 'one', type: 'tcp', target: '127.0.0.1:9' } });
  assert.equal((await small.inject('POST', `/api/v1/orgs/${u.orgId}/monitors`, { token: u.token, body: { name: 'two', type: 'tcp', target: '127.0.0.1:9' } })).status, 409);
  await small.close();
});

test('retention prunes old data', async () => {
  const m = await mkMonitor();
  h.app.db.run("INSERT INTO check_results (monitor_id, ts, status) VALUES (?, ?, 'up')", m.id, Date.now() - 200 * 86_400_000);
  const out = h.app.retention.prune(90);
  assert.ok(out.checkResults >= 1);
});

test('SSE stream delivers live events over HTTP', async () => {
  const srv = await buildServer(h.app);
  await srv.fastify.listen({ port: 0, host: '127.0.0.1' });
  const port = (srv.fastify.server.address() as any).port;
  const ctl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/orgs/${orgId}/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const reader = res.body!.getReader();
  let buf = '';
  const pump = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; buf += new TextDecoder().decode(value); } })().catch(() => {});
  await waitFor(() => buf.includes('event: hello'));
  await post('/incidents', { title: 'live stream probe', severity: 'minor' });
  await waitFor(() => buf.includes('event: incident.opened'));
  const other = await h.register();
  const denied = await fetch(`http://127.0.0.1:${port}/api/v1/orgs/${orgId}/stream`, { headers: { authorization: `Bearer ${other.token}` } });
  assert.equal(denied.status, 403);
  ctl.abort();
  await pump;
  await srv.fastify.close();
});
