import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchLabels, parseMatcher, ipAllowed } from '../src/matchers.js';
import { normalize } from '../src/services/signals.js';
import { harness, type Harness } from './helpers.js';

const api = (orgId: string, p: string) => `/api/v1/orgs/${orgId}${p}`;

async function setup(h: Harness, kind = 'generic', extra: Record<string, unknown> = {}) {
  const u = await h.register();
  const res = await h.inject('POST', api(u.orgId, '/integrations'), { token: u.token, body: { name: `${kind} hook`, kind, ...extra } });
  assert.equal(res.status, 201);
  const path = `/api/v1/ingest/${res.json.token}`;
  return { ...u, integ: res.json, path, post: (body: unknown) => h.inject('POST', path, { body }) };
}

test('matchers: operators, regex anchoring and CIDR allow-lists', () => {
  assert.ok(matchLabels([parseMatcher('severity=critical')], { severity: 'critical' }));
  assert.ok(matchLabels([parseMatcher('env!=dev')], { env: 'prod' }));
  assert.ok(matchLabels([parseMatcher('service=~api-.*')], { service: 'api-gateway' }));
  assert.ok(!matchLabels([parseMatcher('service=~api')], { service: 'api-gateway' }), 'regex is fully anchored');
  assert.ok(matchLabels([parseMatcher('team!~(a|b)')], { team: 'c' }));
  assert.throws(() => parseMatcher('nonsense'));
  assert.throws(() => parseMatcher('x=~('));
  assert.ok(ipAllowed('10.1.2.3', ['10.0.0.0/8']));
  assert.ok(!ipAllowed('11.1.2.3', ['10.0.0.0/8']));
  assert.ok(ipAllowed('1.2.3.4', []));
});

test('normalizers translate nine monitoring dialects', () => {
  const am = normalize('alertmanager', { alerts: [{ status: 'firing', labels: { alertname: 'HighCPU', severity: 'warning', service: 'api' }, annotations: { summary: 'cpu > 90%' }, fingerprint: 'abc' }, { status: 'resolved', labels: { alertname: 'Old' } }] });
  assert.equal(am.length, 2); assert.equal(am[0]!.severity, 'major'); assert.equal(am[0]!.fingerprint, 'abc'); assert.equal(am[1]!.status, 'resolved');
  assert.equal(normalize('grafana', { state: 'alerting', ruleName: 'Disk', ruleId: 7 })[0]!.status, 'firing');
  assert.equal(normalize('grafana', { state: 'ok', ruleName: 'Disk', ruleId: 7 })[0]!.status, 'resolved');
  assert.equal(normalize('grafana', { state: 'no_data', ruleName: 'x' }).length, 0);
  const dd = normalize('datadog', { alert_id: 9, title: 'DB slow', alert_transition: 'Triggered', tags: 'env:prod,service:db', priority: 'P1' })[0]!;
  assert.equal(dd.labels.env, 'prod'); assert.equal(dd.severity, 'critical');
  assert.equal(normalize('datadog', { alert_id: 9, title: 'DB slow', alert_transition: 'Recovered' })[0]!.status, 'resolved');
  const cw = normalize('cloudwatch', { Type: 'Notification', Message: JSON.stringify({ AlarmName: 'HighLatency', NewStateValue: 'ALARM', Region: 'us-east-1', Trigger: { Namespace: 'AWS/ELB', Dimensions: [{ name: 'LoadBalancer', value: 'lb1' }] } }) })[0]!;
  assert.equal(cw.labels.LoadBalancer, 'lb1'); assert.equal(cw.status, 'firing');
  assert.equal(normalize('cloudwatch', { Type: 'Notification', Message: JSON.stringify({ AlarmName: 'x', NewStateValue: 'INSUFFICIENT_DATA' }) }).length, 0);
  assert.equal(normalize('sentry', { action: 'triggered', data: { issue: { id: '5', title: 'TypeError', level: 'error' } } })[0]!.severity, 'major');
  const gh = normalize('github', { workflow_run: { name: 'CI', conclusion: 'failure', head_branch: 'main', html_url: 'u' }, repository: { full_name: 'acme/shop' } })[0]!;
  assert.equal(gh.labels.service, 'shop');
  assert.equal(normalize('github', { workflow_run: { name: 'CI', conclusion: 'success', head_branch: 'main' }, repository: { full_name: 'acme/shop' } })[0]!.status, 'resolved');
  assert.equal(normalize('uptimerobot', { monitorID: '1', monitorFriendlyName: 'Site', alertType: '1' })[0]!.status, 'firing');
  assert.equal(normalize('kuma', { monitor: { name: 'Site' }, heartbeat: { status: 1 } })[0]!.status, 'resolved');
  assert.equal(normalize('generic', { title: 'x', status: 'recovered' })[0]!.status, 'resolved');
  assert.throws(() => normalize('generic', { nothing: true }));
});

test('ingest: alert opens one incident, repeats dedupe, resolve closes it', async () => {
  const h = await harness();
  try {
    const s = await setup(h);
    const a = await s.post({ title: 'Disk almost full', severity: 'major', fingerprint: 'disk-1', labels: { host: 'db1' } });
    assert.equal(a.status, 202);
    const incidentId = a.json.alerts[0].incidentId;
    assert.ok(incidentId);
    const b = await s.post({ title: 'Disk almost full', fingerprint: 'disk-1' });
    assert.equal(b.json.alerts[0].deduped, true);
    assert.equal(b.json.alerts[0].count, 2);
    assert.equal(b.json.alerts[0].incidentId, incidentId);
    const list = await h.inject('GET', api(s.orgId, '/incidents?status=active'), { token: s.token });
    assert.equal(list.json.items.length, 1);
    await s.post({ title: 'Disk almost full', fingerprint: 'disk-1', status: 'resolved' });
    const inc = await h.inject('GET', api(s.orgId, `/incidents/${incidentId}`), { token: s.token });
    assert.equal(inc.json.status, 'resolved');
    const unknown = await h.inject('POST', '/api/v1/ingest/vgi_nope', { body: { title: 'x' } });
    assert.equal(unknown.status, 404);
  } finally { await h.close(); }
});

test('ingest accepts form-encoded (UptimeRobot) and text/plain (SNS) bodies', async () => {
  const h = await harness();
  try {
    const ur = await setup(h, 'uptimerobot');
    const r = await h.inject('POST', ur.path, { body: 'monitorID=7&monitorFriendlyName=Shop&alertType=1&alertDetails=timeout', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 202);
    assert.equal(r.json.alerts[0].status, 'firing');
    const up = await h.inject('POST', ur.path, { body: 'monitorID=7&monitorFriendlyName=Shop&alertType=2', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(up.json.alerts[0].status, 'resolved');
    const cw = await setup(h, 'cloudwatch');
    const sns = await h.inject('POST', cw.path, { body: JSON.stringify({ Type: 'Notification', Message: JSON.stringify({ AlarmName: 'HighCPU', NewStateValue: 'ALARM', Region: 'eu-west-1' }) }), headers: { 'content-type': 'text/plain; charset=UTF-8' } });
    assert.equal(sns.status, 202);
    assert.equal(sns.json.alerts[0].status, 'firing');
    const confirm = await h.inject('POST', cw.path, { body: JSON.stringify({ Type: 'SubscriptionConfirmation', SubscribeURL: 'https://evil.example.com/confirm' }), headers: { 'content-type': 'text/plain' } });
    assert.equal(confirm.status, 400, 'only amazonaws.com confirmation URLs are fetched');
  } finally { await h.close(); }
});

test('alertmanager batch: severity mapping, grouping rule joins alerts into one incident', async () => {
  const h = await harness();
  try {
    const s = await setup(h, 'alertmanager');
    const rule = await h.inject('POST', api(s.orgId, '/alert-rules'), { token: s.token, body: { name: 'by cluster', kind: 'group', spec: { match: ['alertname=~Pod.*'], by: ['cluster'], title: 'Pods unhealthy in {{cluster}}' } } });
    assert.equal(rule.status, 201);
    const res = await s.post({ alerts: [
      { status: 'firing', labels: { alertname: 'PodCrashLooping', cluster: 'eu1', pod: 'a', severity: 'warning' }, fingerprint: 'p1' },
      { status: 'firing', labels: { alertname: 'PodNotReady', cluster: 'eu1', pod: 'b', severity: 'critical' }, fingerprint: 'p2' },
      { status: 'firing', labels: { alertname: 'PodCrashLooping', cluster: 'us1', pod: 'c', severity: 'warning' }, fingerprint: 'p3' },
    ] });
    assert.equal(res.json.accepted, 3);
    const ids = new Set(res.json.alerts.map((a: any) => a.incidentId));
    assert.equal(ids.size, 2, 'eu1 alerts share an incident, us1 has its own');
    const eu = res.json.alerts[0].incidentId;
    const inc = (await h.inject('GET', api(s.orgId, `/incidents/${eu}`), { token: s.token })).json;
    assert.equal(inc.title, 'Pods unhealthy in eu1');
    assert.equal(inc.severity, 'critical', 'incident takes the highest severity of its alerts');
    // resolving one alert keeps the incident open; resolving both closes it
    await s.post({ alerts: [{ status: 'resolved', labels: { alertname: 'PodCrashLooping', cluster: 'eu1' }, fingerprint: 'p1' }] });
    assert.notEqual((await h.inject('GET', api(s.orgId, `/incidents/${eu}`), { token: s.token })).json.status, 'resolved');
    await s.post({ alerts: [{ status: 'resolved', labels: { alertname: 'PodNotReady', cluster: 'eu1' }, fingerprint: 'p2' }] });
    assert.equal((await h.inject('GET', api(s.orgId, `/incidents/${eu}`), { token: s.token })).json.status, 'resolved');
    const stats = await h.inject('GET', api(s.orgId, '/alert-stats'), { token: s.token });
    assert.equal(stats.json.alerts, 3); assert.equal(stats.json.incidents, 2); assert.ok(stats.json.noiseReductionPct > 30);
  } finally { await h.close(); }
});

test('silences, inhibition and ignore rules suppress without paging', async () => {
  const h = await harness();
  try {
    const s = await setup(h);
    const sil = await h.inject('POST', api(s.orgId, '/silences'), { token: s.token, body: { matchers: ['env=staging', 'team=~web.*'], durationMin: 30, comment: 'planned' } });
    assert.equal(sil.status, 201); assert.equal(sil.json.state, 'active');
    const a = await s.post({ title: 'Staging down', fingerprint: 's1', labels: { env: 'staging', team: 'web-ui' } });
    assert.equal(a.json.alerts[0].status, 'suppressed'); assert.equal(a.json.alerts[0].incidentId, null);
    const prod = await s.post({ title: 'Prod down', fingerprint: 'p1', labels: { env: 'prod', team: 'web-ui' } });
    assert.equal(prod.json.alerts[0].status, 'firing');
    assert.equal((await h.inject('DELETE', api(s.orgId, `/silences/${sil.json.id}`), { token: s.token })).status, 204);
    // after expiry the next event for the suppressed alert promotes it to a real incident
    const again = await s.post({ title: 'Staging down', fingerprint: 's1', labels: { env: 'staging', team: 'web-ui' } });
    assert.equal(again.json.alerts[0].status, 'firing'); assert.ok(again.json.alerts[0].incidentId);

    await h.inject('POST', api(s.orgId, '/alert-rules'), { token: s.token, body: { name: 'node down inhibits pods', kind: 'inhibit', spec: { source: ['alertname=NodeDown'], target: ['alertname=PodDown'], equal: ['node'] } } });
    await s.post({ title: 'Node down', fingerprint: 'n1', labels: { alertname: 'NodeDown', node: 'n7' } });
    const pod = await s.post({ title: 'Pod down', fingerprint: 'pd1', labels: { alertname: 'PodDown', node: 'n7' } });
    assert.equal(pod.json.alerts[0].status, 'suppressed');
    const other = await s.post({ title: 'Pod down elsewhere', fingerprint: 'pd2', labels: { alertname: 'PodDown', node: 'n8' } });
    assert.equal(other.json.alerts[0].status, 'firing', 'different node is not inhibited');

    await h.inject('POST', api(s.orgId, '/alert-rules'), { token: s.token, body: { name: 'drop noise', kind: 'route', spec: { match: ['alertname=Heartbeat'], action: 'ignore' } } });
    const hb = await s.post({ title: 'Heartbeat', fingerprint: 'hb', labels: { alertname: 'Heartbeat' } });
    assert.equal(hb.json.alerts[0].status, 'suppressed');
    const sup = await h.inject('GET', api(s.orgId, '/alerts?status=suppressed'), { token: s.token });
    assert.ok(sup.json.items.length >= 2);
  } finally { await h.close(); }
});

test('enrich + route rules, service resolution, simulate and label search', async () => {
  const h = await harness();
  try {
    const s = await setup(h);
    const o = s.orgId, t = s.token;
    const ch = (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'c', type: 'slack', config: { url: 'http://127.0.0.1:9/x' } } })).json;
    const pol = (await h.inject('POST', api(o, '/policies'), { token: t, body: { name: 'db-pol', steps: [{ delayS: 0, channelIds: [ch.id] }] } })).json;
    const team = (await h.inject('POST', api(o, '/teams'), { token: t, body: { name: 'DBA', policyId: pol.id } })).json;
    const svc = (await h.inject('POST', api(o, '/services'), { token: t, body: { name: 'orders-db', tier: 1, teamId: team.id } })).json;
    await h.inject('POST', api(o, '/alert-rules'), { token: t, body: { name: 'prod is critical', kind: 'enrich', spec: { match: ['env=prod'], set: { severity: 'critical', titlePrefix: '[PROD] ' } } } });
    await h.inject('POST', api(o, '/alert-rules'), { token: t, body: { name: 'db to dba', kind: 'route', spec: { match: ['service=orders-db'], teamId: team.id } } });
    const r = await s.post({ title: 'Replication lag', fingerprint: 'r1', severity: 'minor', labels: { env: 'prod', service: 'orders-db' } });
    const inc = (await h.inject('GET', api(o, `/incidents/${r.json.alerts[0].incidentId}`), { token: t })).json;
    assert.equal(inc.title, '[PROD] Replication lag'); assert.equal(inc.severity, 'critical');
    assert.equal(inc.serviceId, svc.id); assert.equal(inc.policyId, pol.id);
    const sim = await h.inject('POST', api(o, '/alert-rules/simulate'), { token: t, body: { labels: { env: 'prod', service: 'orders-db' } } });
    assert.equal(sim.json.policyId, pol.id); assert.deepEqual(sim.json.matchedEnrichRules, ['prod is critical']);
    const found = await h.inject('GET', api(o, `/alerts?match=${encodeURIComponent('env=prod')}&match=${encodeURIComponent('service=~orders.*')}`), { token: t });
    assert.equal(found.json.items.length, 1);
    const bad = await h.inject('GET', api(o, `/alerts?match=${encodeURIComponent('broken')}`), { token: t });
    assert.equal(bad.status, 400);
    const badRule = await h.inject('POST', api(o, '/alert-rules'), { token: t, body: { name: 'x', kind: 'group', spec: { by: [] } } });
    assert.equal(badRule.status, 400);
  } finally { await h.close(); }
});

test('stale alerts auto-resolve; integration tokens rotate, disable and respect RBAC', async () => {
  const h = await harness();
  try {
    const s = await setup(h, 'generic', { staleAfterMin: 5 });
    const a = await s.post({ title: 'Flaky job', fingerprint: 'job-1' });
    const id = a.json.alerts[0].alertId;
    h.app.db.run('UPDATE alerts SET last_at = ? WHERE id = ?', Date.now() - 10 * 60_000, id);
    h.app.signals.sweepStale();
    assert.equal((await h.inject('GET', api(s.orgId, `/alerts/${id}`), { token: s.token })).json.status, 'resolved');
    assert.equal((await h.inject('GET', api(s.orgId, `/incidents/${a.json.alerts[0].incidentId}`), { token: s.token })).json.status, 'resolved');

    const rot = await h.inject('POST', api(s.orgId, `/integrations/${s.integ.id}/rotate-token`), { token: s.token });
    assert.equal(rot.status, 200);
    assert.equal((await s.post({ title: 'old token' })).status, 404, 'old token no longer works');
    assert.equal((await h.inject('POST', `/api/v1/ingest/${rot.json.token}`, { body: { title: 'new token' } })).status, 202);
    await h.inject('PATCH', api(s.orgId, `/integrations/${s.integ.id}`), { token: s.token, body: { enabled: false } });
    assert.equal((await h.inject('POST', `/api/v1/ingest/${rot.json.token}`, { body: { title: 'x' } })).status, 404);

    const viewer = await h.register();
    assert.equal((await h.inject('GET', api(s.orgId, '/integrations'), { token: viewer.token })).status, 403, 'other orgs are isolated');
    const listed = (await h.inject('GET', api(s.orgId, '/integrations'), { token: s.token })).json;
    assert.ok(!JSON.stringify(listed).includes('vgi_' + rot.json.token.slice(4, 12) + 'XXXX'));
    assert.ok(listed[0].tokenPrefix.startsWith('vgi_'));
    assert.equal(listed[0].token, undefined, 'the full token is never listed again');
  } finally { await h.close(); }
});
