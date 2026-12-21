import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { restrictionActive, resolveOnCall } from '../src/services/oncall.js';
import { harness, receiver, waitFor, type Harness } from './helpers.js';

const api = (orgId: string, p: string) => `/api/v1/orgs/${orgId}${p}`;

async function twoUsers(h: Harness) {
  const a = await h.register('alice@example.com', 'Acme');
  const b = await h.register('bob@example.com', 'Bobs');
  const add = await h.inject('POST', api(a.orgId, '/members'), { token: a.token, body: { email: 'bob@example.com', role: 'member' } });
  assert.equal(add.status, 201);
  return { a, b };
}

test('new notification channels speak each vendor API', async () => {
  const h = await harness();
  const rx = await receiver();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const mk = async (type: string, config: Record<string, unknown>) => (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: type, type, config } })).json;
    const pd = await mk('pagerduty', { routingKey: 'R0UTINGKEY123', apiUrl: `${rx.url}/pd` });
    const og = await mk('opsgenie', { apiKey: 'GENIEKEY12345', apiUrl: rx.url });
    const tw = await mk('twilio', { accountSid: 'ACtestsid123', authToken: 'authtoken1234', from: '+15550001', to: ['+15551234567'], apiUrl: rx.url });
    const nt = await mk('ntfy', { topic: 'ops-alerts', server: rx.url });
    const po = await mk('pushover', { token: 'pushtoken1234', user: 'pushuser1234', apiUrl: `${rx.url}/po` });
    const gc = await mk('googlechat', { url: `${rx.url}/gc` });
    const mm = await mk('mattermost', { url: `${rx.url}/mm` });
    for (const c of [pd, og, tw, nt, po, gc, mm]) assert.ok(c.id, `channel created: ${JSON.stringify(c)}`);
    assert.equal(pd.config.routingKey, '********', 'secrets are masked');
    assert.equal(tw.config.authToken, '********');
    assert.equal(og.config.apiKey, '********');
    for (const c of [pd, og, tw, nt, po, gc, mm]) {
      const r = await h.inject('POST', api(o, `/channels/${c.id}/test`), { token: t });
      assert.equal(r.json.ok, true, `${c.name} delivered: ${JSON.stringify(r.json)}`);
    }
    const by = (frag: string) => rx.requests.find((r) => (r as any).url?.includes(frag)) ?? null; void by;
    assert.equal(rx.requests.length, 7);
    const bodies = rx.requests.map((r) => r.body);
    const pdReq = JSON.parse(bodies.find((b) => b.includes('routing_key'))!);
    assert.equal(pdReq.routing_key, 'R0UTINGKEY123'); assert.equal(pdReq.event_action, 'trigger');
    const ogReq = rx.requests.find((r) => r.headers.authorization === 'GenieKey GENIEKEY12345');
    assert.ok(ogReq);
    const twReq = rx.requests.find((r) => r.headers.authorization?.startsWith('Basic '));
    assert.ok(twReq); assert.match(twReq.body, /To=%2B15551234567/); assert.match(twReq.body, /From=%2B15550001/);
    assert.ok(rx.requests.find((r) => r.headers.title === 'Vigil test notification' && r.headers.priority));
    assert.ok(bodies.some((b) => b.startsWith('token=pushtoken1234')));
    // unknown secret placeholder is preserved on update
    const upd = await h.inject('PATCH', api(o, `/channels/${pd.id}`), { token: t, body: { config: { routingKey: '********', apiUrl: `${rx.url}/pd` } } });
    assert.equal(upd.status, 200);
    assert.equal(h.app.alerts.getChannel(o, pd.id, true).config.routingKey, 'R0UTINGKEY123');
    const bad = await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'x', type: 'twilio', config: { accountSid: 'AC1234567', authToken: 'abcdefgh', from: '+1', to: ['not-a-number'] } } });
    assert.equal(bad.status, 400);
  } finally { await rx.close(); await h.close(); }
});

test('incident lifecycle maps onto PagerDuty and Opsgenie trigger / acknowledge / resolve', async () => {
  const h = await harness();
  const rx = await receiver();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const pd = (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'pd', type: 'pagerduty', isDefault: true, config: { routingKey: 'R0UTINGKEY123', apiUrl: `${rx.url}/pd` } } })).json;
    const og = (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'og', type: 'opsgenie', isDefault: true, config: { apiKey: 'GENIEKEY12345', apiUrl: rx.url } } })).json;
    assert.ok(pd.id && og.id);
    const inc = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'DB down', severity: 'critical' } })).json;
    await waitFor(() => rx.requests.length >= 2);
    await h.inject('POST', api(o, `/incidents/${inc.id}/acknowledge`), { token: t });
    await waitFor(() => rx.requests.length >= 4);
    await h.inject('POST', api(o, `/incidents/${inc.id}/resolve`), { token: t, body: {} });
    await waitFor(() => rx.requests.length >= 6);
    const pdActions = rx.requests.filter((r) => r.body.includes('routing_key')).map((r) => JSON.parse(r.body));
    assert.deepEqual(pdActions.map((x) => x.event_action), ['trigger', 'acknowledge', 'resolve']);
    assert.ok(pdActions.every((x) => x.dedup_key === inc.id), 'one PagerDuty incident per Vigil incident');
    assert.equal(pdActions[0].payload.severity, 'critical');
  } finally { await rx.close(); await h.close(); }
});

test('channel filters: minimum severity, quiet hours, message templates, webhook body templates', async () => {
  const h = await harness();
  const rx = await receiver();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const minor = (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'crit only', type: 'googlechat', isDefault: true, config: { url: `${rx.url}/crit`, minSeverity: 'critical', template: '[{{severity}}] {{title}} on {{service}}' } } })).json;
    const wh = (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'custom', type: 'webhook', isDefault: true, config: { url: `${rx.url}/wh`, secret: 'hooksecret', bodyTemplate: '{"alert":"{{title}}","sev":"{{severity}}"}' } } })).json;
    assert.ok(minor.id && wh.id);
    await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Small "quoted" thing', severity: 'minor' } });
    await waitFor(() => rx.requests.length >= 1);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(rx.requests.length, 1, 'only the unfiltered webhook fired');
    const body = JSON.parse(rx.requests[0]!.body);
    assert.equal(body.alert, 'Small "quoted" thing', 'template values are JSON-escaped');
    assert.match(rx.requests[0]!.headers['x-vigil-signature'] as string, /^sha256=[0-9a-f]{64}$/);
    const skipped = h.app.db.get("SELECT status FROM alert_log WHERE channel_id = ? ORDER BY id DESC LIMIT 1", minor.id);
    assert.equal(skipped?.status, 'skipped');
    await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Big one', severity: 'critical' } });
    await waitFor(() => rx.requests.length >= 3);
    const chat = rx.requests.map((r) => r.body).find((b) => b.includes('[critical] Big one'));
    assert.ok(chat, 'template rendered');

    const now = new Date();
    const q = (off: number) => `${String((now.getUTCHours() + off + 24) % 24).padStart(2, '0')}:00`;
    const quiet = (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'quiet', type: 'mattermost', config: { url: `${rx.url}/mm`, quietHours: { from: q(-1), to: q(2) } } } })).json;
    const before = rx.requests.length;
    assert.equal((await h.inject('POST', api(o, `/channels/${quiet.id}/test`), { token: t })).json.ok, true);
    assert.equal(rx.requests.length, before + 1, 'test messages bypass filters');
    const n = { event: 'incident.opened', orgId: o, title: 'x', severity: 'minor', message: 'm' };
    const res = await h.app.notifier.deliver({ id: quiet.id, type: 'mattermost', config: { url: `${rx.url}/mm`, quietHours: { from: q(-1), to: q(2) } } }, n);
    assert.match(res.detail, /quiet hours/);
    const crit = await h.app.notifier.deliver({ id: quiet.id, type: 'mattermost', config: { url: `${rx.url}/mm`, quietHours: { from: q(-1), to: q(2) } } }, { ...n, severity: 'critical' });
    assert.equal(crit.detail, 'ok', 'critical breaks through quiet hours');
  } finally { await rx.close(); await h.close(); }
});

test('event subscriptions deliver signed webhooks and auto-track failures', async () => {
  const h = await harness();
  const rx = await receiver();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const sub = (await h.inject('POST', api(o, '/event-subscriptions'), { token: t, body: { url: `${rx.url}/events`, events: ['incident.*', 'deployment.recorded'] } })).json;
    assert.ok(sub.secret.startsWith('whsec_'));
    assert.equal((await h.inject('GET', api(o, '/event-subscriptions'), { token: t })).json[0].secret, undefined, 'secret not listed again');
    await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Evt', severity: 'minor' } });
    await h.inject('POST', api(o, '/deployments'), { token: t, body: { service: 'x', version: '1' } });
    await waitFor(() => rx.requests.length >= 2);
    const types = rx.requests.map((r) => JSON.parse(r.body).type);
    assert.ok(types.includes('incident.opened')); assert.ok(types.includes('deployment.recorded'));
    assert.ok(!types.includes('alert.firing'));
    const first = rx.requests[0]!;
    const { createHmac } = await import('node:crypto');
    const expect = createHmac('sha256', sub.secret).update(`${first.headers['x-vigil-timestamp']}.${first.body}`).digest('hex');
    assert.equal(first.headers['x-vigil-signature'], `sha256=${expect}`);
    const test = await h.inject('POST', api(o, `/event-subscriptions/${sub.id}/test`), { token: t });
    assert.equal(test.json.ok, true);
    const dead = (await h.inject('POST', api(o, '/event-subscriptions'), { token: t, body: { url: 'http://127.0.0.1:9/dead' } })).json;
    const r = await h.inject('POST', api(o, `/event-subscriptions/${dead.id}/test`), { token: t });
    assert.equal(r.json.ok, false);
    assert.equal(h.app.db.get('SELECT failures FROM event_subscriptions WHERE id = ?', dead.id)?.failures, 1);
  } finally { await rx.close(); await h.close(); }
});

test('account recovery and invitations', async () => {
  const h = await harness();
  try {
    const owner = await h.register('owner@example.com', 'Org');
    const inv = await h.inject('POST', api(owner.orgId, '/invitations'), { token: owner.token, body: { email: 'newbie@example.com', role: 'member' } });
    assert.equal(inv.status, 201);
    const mail = h.app.db.get("SELECT body FROM outbox WHERE to_addr = 'newbie@example.com'")!;
    const token = /#invite\/(\S+)/.exec(mail.body)![1]!;
    const stranger = await h.register('someoneelse@example.com');
    assert.equal((await h.inject('POST', '/api/v1/invitations/accept', { token: stranger.token, body: { token } })).status, 403, 'bound to the invited address');
    const newbie = await h.register('newbie@example.com', 'Newbies');
    const acc = await h.inject('POST', '/api/v1/invitations/accept', { token: newbie.token, body: { token } });
    assert.equal(acc.status, 200); assert.equal(acc.json.role, 'member');
    assert.equal(h.app.accounts.roleOf(owner.orgId, newbie.userId), 'member');
    assert.equal((await h.inject('POST', '/api/v1/invitations/accept', { token: newbie.token, body: { token } })).status, 404, 'single use');
    assert.equal((await h.inject('POST', api(owner.orgId, '/invitations'), { token: owner.token, body: { email: 'newbie@example.com' } })).status, 409, 'already a member');
    assert.equal((await h.inject('POST', api(owner.orgId, '/invitations'), { token: newbie.token, body: { email: 'x@example.com' } })).status, 403);
    assert.equal((await h.inject('POST', api(owner.orgId, '/invitations'), { token: owner.token, body: { email: 'ex@example.com' } })).status, 201);
    const pending = (await h.inject('GET', api(owner.orgId, '/invitations'), { token: owner.token })).json;
    assert.equal((await h.inject('DELETE', api(owner.orgId, `/invitations/${pending.find((p: any) => p.email === 'ex@example.com').id}`), { token: owner.token })).status, 204);

    // password reset
    assert.equal((await h.inject('POST', '/api/v1/auth/forgot', { body: { email: 'ghost@example.com' } })).status, 202, 'does not reveal unknown accounts');
    assert.equal(h.app.db.get("SELECT COUNT(*) AS n FROM outbox WHERE to_addr = 'ghost@example.com'")!.n, 0);
    assert.equal((await h.inject('POST', '/api/v1/auth/forgot', { body: { email: 'owner@example.com' } })).status, 202);
    const rm = h.app.db.get("SELECT body FROM outbox WHERE subject LIKE 'Reset your%' AND to_addr = 'owner@example.com'")!;
    const rt = /#reset\/(\S+)/.exec(rm.body)![1]!;
    assert.equal((await h.inject('POST', '/api/v1/auth/reset', { body: { token: rt, password: 'short' } })).status, 400);
    assert.equal((await h.inject('POST', '/api/v1/auth/reset', { body: { token: rt, password: 'BrandNewPassw0rd!' } })).status, 200);
    assert.equal((await h.inject('POST', '/api/v1/auth/reset', { body: { token: rt, password: 'AnotherPassw0rd!' } })).status, 400, 'single use');
    assert.equal((await h.inject('GET', '/api/v1/me', { token: owner.token })).status, 401, 'old sessions revoked');
    assert.equal((await h.inject('POST', '/api/v1/auth/login', { body: { email: 'owner@example.com', password: 'BrandNewPassw0rd!' } })).status, 200);
  } finally { await h.close(); }
});

test('IP allow-list is enforced and refuses to lock the caller out', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    // fastify.inject callers appear as 127.0.0.1
    const lock = await h.inject('PUT', api(o, '/settings'), { token: t, body: { ipAllowlist: ['203.0.113.0/24'] } });
    assert.equal(lock.status, 400); assert.match(lock.json.error.message, /lock you out/);
    assert.equal((await h.inject('PUT', api(o, '/settings'), { token: t, body: { ipAllowlist: ['nonsense'] } })).status, 400);
    assert.equal((await h.inject('PUT', api(o, '/settings'), { token: t, body: { ipAllowlist: ['127.0.0.0/8'], freezeBurnPct: 80 } })).status, 200);
    assert.equal((await h.inject('GET', api(o, '/monitors'), { token: t })).status, 200);
    h.app.db.run("UPDATE org_settings SET ip_allowlist = '[\"203.0.113.9\"]' WHERE org_id = ?", o);
    const denied = await h.inject('GET', api(o, '/monitors'), { token: t });
    assert.equal(denied.status, 403); assert.match(denied.json.error.message, /IP address/);
    const key = h.app.accounts.createApiKey(o, 'k', ['admin'], 'x');
    assert.equal((await h.inject('GET', api(o, '/monitors'), { key: key.key })).status, 403, 'API keys are subject to it too');
  } finally { await h.close(); }
});

test('config as code: dry-run plan, apply, idempotency, drift update, prune, export round-trip', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const spec = {
      teams: [{ name: 'Platform' }],
      services: [{ name: 'gateway', tier: 1, team: 'Platform', tags: ['edge'] }, { name: 'auth', tier: 1, team: 'Platform', dependsOn: ['gateway'] }],
      channels: [{ name: 'ops-slack', type: 'slack', config: { url: 'http://127.0.0.1:9/slack' }, isDefault: true }],
      monitors: [{ name: 'gateway health', type: 'http', target: 'http://127.0.0.1:9/health', intervalS: 60, service: 'gateway', tags: ['prod'] }],
      runbooks: [{ title: 'Gateway 5xx', body: 'Check upstreams', service: 'gateway' }],
      playbooks: [{ name: 'Basics', steps: ['Ack', 'Triage'] }],
      alertRules: [{ name: 'sev from label', kind: 'enrich', spec: { match: ['env=prod'], set: { severity: 'critical' } } }],
    };
    const dry = await h.inject('POST', api(o, '/config/apply'), { token: t, body: spec });
    assert.equal(dry.json.dryRun, true); assert.ok(dry.json.plan.every((p: any) => p.action === 'create'));
    assert.equal((await h.inject('GET', api(o, '/services'), { token: t })).json.length, 0, 'dry run changes nothing');
    const real = await h.inject('POST', api(o, '/config/apply?dryRun=false'), { token: t, body: spec });
    assert.equal(real.json.summary.error, undefined, JSON.stringify(real.json.plan.filter((p: any) => p.action === 'error')));
    assert.equal(real.json.summary.create, 8);
    const svcs = (await h.inject('GET', api(o, '/services'), { token: t })).json;
    assert.equal(svcs.length, 2);
    const auth = svcs.find((s: any) => s.name === 'auth');
    assert.equal(auth.dependsOn.length, 1);
    const mon = (await h.inject('GET', api(o, '/monitors'), { token: t })).json.items[0];
    assert.equal(mon.serviceId, svcs.find((s: any) => s.name === 'gateway').id);
    const again = await h.inject('POST', api(o, '/config/apply?dryRun=false'), { token: t, body: spec });
    assert.equal(again.json.summary.create, undefined); assert.equal(again.json.summary.update, undefined, JSON.stringify(again.json.plan.filter((p: any) => p.action !== 'unchanged')));
    assert.equal(again.json.summary.unchanged, 8, 'second apply is a no-op');

    const drift = JSON.parse(JSON.stringify(spec)); drift.monitors[0].intervalS = 120; drift.services[0].tier = 2;
    const d = await h.inject('POST', api(o, '/config/apply?dryRun=false'), { token: t, body: drift });
    assert.deepEqual(d.json.plan.filter((p: any) => p.action === 'update').map((p: any) => p.name).sort(), ['gateway', 'gateway health']);
    assert.equal((await h.inject('GET', api(o, '/monitors'), { token: t })).json.items[0].intervalS, 120);

    const exp = (await h.inject('GET', api(o, '/config/export'), { token: t })).json;
    assert.equal(exp.services.length, 2); assert.equal(exp.monitors[0].service, 'gateway'); assert.deepEqual(exp.services.find((s: any) => s.name === 'auth').dependsOn, ['gateway']);
    const rt = await h.inject('POST', api(o, '/config/apply'), { token: t, body: exp });
    assert.ok(rt.json.plan.every((p: any) => p.action === 'unchanged'), `export re-applies cleanly: ${JSON.stringify(rt.json.plan.filter((p: any) => p.action !== 'unchanged'))}`);

    const slim = { monitors: [], services: [{ name: 'gateway' }] };
    const pr = await h.inject('POST', api(o, '/config/apply?dryRun=true&prune=true'), { token: t, body: slim });
    assert.ok(pr.json.plan.some((p: any) => p.kind === 'monitor' && p.action === 'delete'));
    assert.ok(pr.json.plan.some((p: any) => p.kind === 'service' && p.name === 'auth' && p.action === 'delete'));
    assert.equal((await h.inject('GET', api(o, '/services'), { token: t })).json.length, 2, 'dry-run prune deletes nothing');
    await h.inject('POST', api(o, '/config/apply?dryRun=false&prune=true'), { token: t, body: slim });
    assert.equal((await h.inject('GET', api(o, '/services'), { token: t })).json.length, 1);
    assert.equal((await h.inject('GET', api(o, '/monitors'), { token: t })).json.items.length, 0);
    assert.equal((await h.inject('POST', api(o, '/config/apply'), { token: (await h.register()).token, body: spec })).status, 403);
  } finally { await h.close(); }
});

test('on-call: layers and restrictions, coverage gaps, swaps, hand-offs, ICS, load, personal contacts', async () => {
  const mon9to5 = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17 };
  assert.ok(restrictionActive(mon9to5, Date.UTC(2026, 0, 5, 10)), 'Monday 10:00');
  assert.ok(!restrictionActive(mon9to5, Date.UTC(2026, 0, 4, 10)), 'Sunday');
  assert.ok(!restrictionActive(mon9to5, Date.UTC(2026, 0, 5, 18)), 'after hours');
  assert.ok(restrictionActive({ startHour: 22, endHour: 6 }, Date.UTC(2026, 0, 5, 23)), 'overnight window');
  assert.ok(restrictionActive({ startHour: 22, endHour: 6 }, Date.UTC(2026, 0, 5, 3)));
  assert.ok(!restrictionActive({ startHour: 22, endHour: 6 }, Date.UTC(2026, 0, 5, 12)));
  assert.ok(restrictionActive({ utcOffsetMin: 330, startHour: 9, endHour: 10 }, Date.UTC(2026, 0, 5, 3, 45)), 'IST offset applied');
  const base = { startAt: 0, shiftHours: 24, userIds: ['A', 'B'] };
  const day = { startAt: 0, shiftHours: 24 * 365, userIds: ['D'] };
  assert.equal(resolveOnCall(base, [{ name: 'day', rotation: day, restrictions: mon9to5 }], [], Date.UTC(2026, 0, 5, 10)), 'D', 'higher layer wins while active');
  assert.notEqual(resolveOnCall(base, [{ name: 'day', rotation: day, restrictions: mon9to5 }], [], Date.UTC(2026, 0, 5, 20)), 'D');
  assert.equal(resolveOnCall(base, [{ name: 'day', rotation: day }], [{ userId: 'O', from: 0, to: Date.UTC(2100, 0, 1) }], 5), 'O', 'override beats layers');

  const h = await harness();
  try {
    const { a, b } = await twoUsers(h); const o = a.orgId, t = a.token;
    const start = Date.now() - 3_600_000;
    const sch = (await h.inject('POST', api(o, '/schedules'), { token: t, body: { name: 'Primary', rotation: { startAt: start, shiftHours: 24, userIds: [a.userId, b.userId] } } })).json;
    assert.equal(sch.onCallNow, a.userId);
    assert.equal((await h.inject('GET', api(o, `/schedules/${sch.id}/gaps`), { token: t })).json.gaps.length, 0);
    const lay = await h.inject('PUT', api(o, `/schedules/${sch.id}/layers`), { token: t, body: { layers: [{ name: 'bob always', rotation: { startAt: start, shiftHours: 24, userIds: [b.userId] } }] } });
    assert.equal(lay.json.onCallNow, b.userId, 'top layer takes over');
    assert.equal((await h.inject('PUT', api(o, `/schedules/${sch.id}/layers`), { token: t, body: { layers: [{ name: 'x', rotation: { startAt: 0, shiftHours: 1, userIds: ['usr_ghost'] } }] } })).status, 400);
    const up = (await h.inject('GET', api(o, `/schedules/${sch.id}/upcoming?count=3`), { token: t })).json;
    assert.ok(up.length >= 1 && up[0].userId === b.userId);

    // business-hours-only schedule has overnight gaps
    const bh = (await h.inject('POST', api(o, '/schedules'), { token: t, body: { name: 'Business hours', rotation: { startAt: start, shiftHours: 24, userIds: [a.userId], restrictions: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17 } } } })).json;
    const gaps = (await h.inject('GET', api(o, `/schedules/${bh.id}/gaps?days=14`), { token: t })).json;
    assert.ok(gaps.gaps.length >= 10, 'nights and weekends are uncovered'); assert.ok(gaps.coveredPct < 40 && gaps.coveredPct > 15);

    // swaps
    const from = Date.now() + 3_600_000, to = from + 7_200_000;
    h.app.db.run('UPDATE schedules SET layers = ? WHERE id = ?', '[]', sch.id);
    h.app.db.run('UPDATE schedules SET rotation = ? WHERE id = ?', JSON.stringify({ startAt: start, shiftHours: 24 * 30, userIds: [a.userId, b.userId] }), sch.id);
    assert.equal((await h.inject('POST', api(o, `/schedules/${sch.id}/swaps`), { token: b.token, body: { startsAt: from, endsAt: to } })).status, 400, 'bob is not on call then');
    const sw = await h.inject('POST', api(o, `/schedules/${sch.id}/swaps`), { token: t, body: { toUser: b.userId, startsAt: from, endsAt: to, note: 'dentist' } });
    assert.equal(sw.status, 201); assert.equal(sw.json.status, 'pending');
    assert.equal((await h.inject('POST', api(o, `/swaps/${sw.json.id}/accept`), { token: t })).status, 403, 'offered to someone else');
    const ok = await h.inject('POST', api(o, `/swaps/${sw.json.id}/accept`), { token: b.token });
    assert.equal(ok.json.status, 'accepted');
    const sched = (await h.inject('GET', api(o, `/schedules/${sch.id}`), { token: t })).json;
    assert.equal(sched.overrides.length, 1); assert.equal(sched.overrides[0].userId, b.userId);
    assert.equal((await h.inject('POST', api(o, `/swaps/${sw.json.id}/decline`), { token: b.token })).status, 400, 'already decided');
    const open = (await h.inject('POST', api(o, `/schedules/${sch.id}/swaps`), { token: t, body: { startsAt: from + 10_800_000, endsAt: to + 10_800_000 } })).json;
    assert.equal((await h.inject('POST', api(o, `/swaps/${open.id}/accept`), { token: t })).status, 400, 'cannot accept your own open request');
    assert.equal((await h.inject('POST', api(o, `/swaps/${open.id}/cancel`), { token: b.token })).status, 403, 'only the requester cancels');
    assert.equal((await h.inject('POST', api(o, `/swaps/${open.id}/cancel`), { token: t })).json.status, 'cancelled');
    assert.equal((await h.inject('GET', api(o, '/swaps?status=accepted'), { token: t })).json.length, 1);

    // hand-off notes + who's on call
    await h.inject('POST', api(o, `/schedules/${sch.id}/handoffs`), { token: t, body: { message: 'Watch the nightly batch' } });
    const now = (await h.inject('GET', api(o, '/oncall/now'), { token: t })).json;
    const row = now.find((x: any) => x.scheduleId === sch.id);
    assert.equal(row.user.id, a.userId); assert.equal(row.handoffNote.message, 'Watch the nightly batch'); assert.ok(row.until > Date.now());

    // ICS
    const ics = await h.inject('GET', api(o, `/schedules/${sch.id}/calendar.ics?days=10`), { token: t });
    assert.match(ics.text, /^BEGIN:VCALENDAR/); assert.match(ics.text, /BEGIN:VEVENT/); assert.match(ics.text, /SUMMARY:On call: Tester/); assert.match(ics.text, /END:VCALENDAR\r\n$/);
    assert.match(String(ics.headers['content-type']), /text\/calendar/);

    // paging records load and uses personal contact methods
    const rx = await receiver();
    const mine = await h.inject('POST', '/api/v1/me/contacts', { token: t, body: { kind: 'webhook', target: `${rx.url}/mine` } });
    assert.equal(mine.status, 201);
    assert.equal((await h.inject('POST', '/api/v1/me/contacts', { token: t, body: { kind: 'webhook', target: 'ftp://x' } })).status, 400);
    const ch = (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'c', type: 'webhook', config: { url: `${rx.url}/c` } } })).json;
    const pol = (await h.inject('POST', api(o, '/policies'), { token: t, body: { name: 'p', steps: [{ delayS: 0, channelIds: [ch.id], scheduleIds: [sch.id] }] } })).json;
    const mon = (await h.inject('POST', api(o, '/monitors'), { token: t, body: { name: 'm', type: 'http', target: 'http://127.0.0.1:9/', intervalS: 60, policyId: pol.id } })).json;
    h.app.incidents.open({ orgId: o, monitorId: mon.id, title: 'page me', severity: 'major', source: 'auto', actor: 'system' });
    await waitFor(() => rx.requests.length >= 2);
    assert.ok(rx.requests.some((r) => r.body.includes('page me')));
    const load = (await h.inject('GET', api(o, '/oncall/load?days=7'), { token: t })).json;
    const me = load.users.find((x: any) => x.userId === a.userId);
    assert.equal(me.pages, 1); assert.ok(me.shiftHours > 0); assert.ok(load.fairnessScore <= 100);
    assert.equal((await h.inject('DELETE', `/api/v1/me/contacts/${mine.json.id}`, { token: t })).status, 204);
    await rx.close();
  } finally { await h.close(); }
});

test('global search, usage and audit export', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    await h.inject('POST', api(o, '/services'), { token: t, body: { name: 'payments-api' } });
    await h.inject('POST', api(o, '/runbooks'), { token: t, body: { title: 'Payments rollback', body: 'steps' } });
    await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Payments latency' } });
    const s = (await h.inject('GET', api(o, '/search?q=payments'), { token: t })).json;
    assert.equal(s.services.length, 1); assert.equal(s.runbooks.length, 1); assert.equal(s.incidents.length, 1);
    const us = (await h.inject('GET', api(o, '/usage'), { token: t })).json;
    assert.equal(us.services, 1); assert.equal(us.runbooks, 1); assert.equal(us.incidents, 1); assert.equal(us.members, 1);
    const csv = await h.inject('GET', api(o, '/audit-log.csv'), { token: t });
    assert.match(csv.text, /^timestamp,actor,action,entity,entity_id/); assert.match(csv.text, /service\.create/);
    const other = await h.register();
    assert.equal((await h.inject('GET', api(o, '/search?q=payments'), { token: other.token })).status, 403);
    assert.equal(JSON.stringify((await h.inject('GET', api(other.orgId, '/search?q=payments'), { token: other.token })).json).includes('payments-api'), false, 'search never crosses organisations');
  } finally { await h.close(); }
});

void createServer;
