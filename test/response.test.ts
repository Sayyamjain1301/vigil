import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness } from './helpers.js';

const api = (orgId: string, p: string) => `/api/v1/orgs/${orgId}${p}`;

test('catalog: services, dependency graph, cycles, blast radius and inherited health', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const mk = async (name: string, tier = 3) => (await h.inject('POST', api(o, '/services'), { token: t, body: { name, tier } })).json;
    const db = await mk('db', 1), api_ = await mk('api', 2), web = await mk('web', 3);
    assert.equal((await h.inject('POST', api(o, '/services'), { token: t, body: { name: 'db' } })).status, 409);
    await h.inject('PUT', api(o, `/services/${api_.id}/dependencies/${db.id}`), { token: t });
    await h.inject('PUT', api(o, `/services/${web.id}/dependencies/${api_.id}`), { token: t });
    const cyc = await h.inject('PUT', api(o, `/services/${db.id}/dependencies/${web.id}`), { token: t });
    assert.equal(cyc.status, 400, 'cycle rejected');
    assert.equal((await h.inject('PUT', api(o, `/services/${db.id}/dependencies/${db.id}`), { token: t })).status, 400);
    const blast = (await h.inject('GET', api(o, `/services/${db.id}/blast-radius`), { token: t })).json;
    assert.equal(blast.count, 2); assert.deepEqual(blast.affected.map((a: any) => a.name), ['api', 'web']);
    assert.equal((await h.inject('GET', api(o, `/services/${web.id}/upstream`), { token: t })).json.length, 2);
    const mmd = await h.inject('GET', api(o, '/catalog/graph.mmd'), { token: t });
    assert.match(mmd.text, /graph LR/); assert.match(mmd.text, /-->/);
    assert.match((await h.inject('GET', api(o, '/catalog/graph.dot'), { token: t })).text, /digraph services/);

    // an incident on db makes web "impacted by dependency" while its own status stays operational
    await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'db down', severity: 'critical', serviceId: db.id } });
    const hw = (await h.inject('GET', api(o, `/services/${web.id}/health`), { token: t })).json;
    assert.equal(hw.status, 'operational'); assert.equal(hw.impactedByDependency, true);
    assert.equal(hw.upstreamIssues[0].name, 'db');
    const ov = (await h.inject('GET', api(o, '/catalog/overview'), { token: t })).json;
    assert.equal(ov.outage, 1); assert.equal(ov.impacted, 2);

    // a new incident on web is annotated with the suspected upstream cause
    const inc = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'web 500s', severity: 'major', serviceId: web.id } })).json;
    const d = (await h.inject('GET', api(o, `/incidents/${inc.id}/detail`), { token: t })).json;
    assert.ok(d.labels.includes('upstream-suspect'));
    assert.ok(d.updates.some((x: any) => /Possible upstream cause: .*db/.test(x.message)));
    assert.equal(d.upstreamIssues.length > 0, true);
    assert.equal((await h.inject('DELETE', api(o, `/services/${web.id}`), { token: t })).status, 204);
  } finally { await h.close(); }
});

test('teams own services and supply the escalation policy', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const ch = (await h.inject('POST', api(o, '/channels'), { token: t, body: { name: 'c', type: 'webhook', config: { url: 'http://127.0.0.1:9/x' } } })).json;
    const pol = (await h.inject('POST', api(o, '/policies'), { token: t, body: { name: 'p', steps: [{ delayS: 0, channelIds: [ch.id] }] } })).json;
    const team = (await h.inject('POST', api(o, '/teams'), { token: t, body: { name: 'Payments', policyId: pol.id, memberIds: [u.userId] } })).json;
    assert.equal(team.members.length, 1);
    assert.equal((await h.inject('POST', api(o, '/teams'), { token: t, body: { name: 'Payments' } })).status, 409);
    const svc = (await h.inject('POST', api(o, '/services'), { token: t, body: { name: 'checkout', teamId: team.id } })).json;
    const inc = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'checkout slow', serviceId: svc.id } })).json;
    await new Promise((r) => setTimeout(r, 120));
    const esc = h.app.db.get('SELECT policy_id FROM escalation_runs WHERE incident_id = ?', inc.id);
    assert.equal(esc?.policy_id, pol.id, 'service -> team -> policy resolves the escalation');
    const bad = await h.inject('POST', api(o, '/teams'), { token: t, body: { name: 'X', memberIds: ['usr_nobody'] } });
    assert.equal(bad.status, 400);
  } finally { await h.close(); }
});

test('incident workflow: roles, checklist, playbooks, internal notes, action items', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const pb = (await h.inject('POST', api(o, '/playbooks'), { token: t, body: { name: 'Sev1 basics', steps: ['Page the commander', 'Open war room', 'Post first update'], severities: ['critical'], autoApply: true } })).json;
    const inc = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Total outage', severity: 'critical', labels: ['customer-facing'] } })).json;
    let tasks = (await h.inject('GET', api(o, `/incidents/${inc.id}/tasks`), { token: t })).json;
    assert.equal(tasks.length, 3, 'auto-apply playbook attached its steps');
    tasks = (await h.inject('PATCH', api(o, `/incidents/${inc.id}/tasks/${tasks[0].id}`), { token: t, body: { done: true } })).json;
    assert.ok(tasks[0].doneAt); assert.equal(tasks[0].doneBy, u.userId);
    const minor = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Minor', severity: 'minor' } })).json;
    assert.equal((await h.inject('GET', api(o, `/incidents/${minor.id}/tasks`), { token: t })).json.length, 0, 'severity filter respected');
    await h.inject('POST', api(o, `/incidents/${minor.id}/playbook`), { token: t, body: { playbookId: pb.id } });
    assert.equal((await h.inject('GET', api(o, `/incidents/${minor.id}/tasks`), { token: t })).json.length, 3);

    const patched = await h.inject('PATCH', api(o, `/incidents/${inc.id}`), { token: t, body: { roles: { commander: u.userId }, conferenceUrl: 'https://meet.example.com/war', labels: ['customer-facing', 'db'], publicState: 'identified' } });
    assert.equal(patched.json.roles.commander, u.userId); assert.equal(patched.json.publicState, 'identified'); assert.deepEqual(patched.json.labels, ['customer-facing', 'db']);
    assert.equal((await h.inject('PATCH', api(o, `/incidents/${inc.id}`), { token: t, body: { roles: { commander: 'usr_stranger' } } })).status, 400);
    assert.equal((await h.inject('PATCH', api(o, `/incidents/${inc.id}`), { token: t, body: { conferenceUrl: 'not a url' } })).status, 400);

    await h.inject('POST', api(o, `/incidents/${inc.id}/internal-notes`), { token: t, body: { message: 'SECRET root cause guess' } });
    await h.inject('POST', api(o, `/incidents/${inc.id}/updates`), { token: t, body: { message: 'We are investigating' } });
    const filtered = (await h.inject('GET', api(o, '/incidents?label=db'), { token: t })).json;
    assert.equal(filtered.items.length, 1);
    assert.equal((await h.inject('GET', api(o, '/incidents?q=outage'), { token: t })).json.items.length, 1);

    // status page shows public updates only
    const mon = (await h.inject('POST', api(o, '/monitors'), { token: t, body: { name: 'm', type: 'http', target: 'http://127.0.0.1:9/', intervalS: 60 } })).json;
    const page = (await h.inject('POST', api(o, '/status-pages'), { token: t, body: { title: 'S', slug: 'resp-test', components: [{ name: 'm', monitorId: mon.id }] } })).json;
    assert.ok(page.id);
    const open = h.app.incidents.open({ orgId: o, monitorId: mon.id, title: 'Visible', severity: 'major', source: 'manual', actor: 'x' }).incident;
    h.app.incidents.addUpdate(o, open.id, 'x', 'note', 'public words');
    h.app.incidents.addUpdate(o, open.id, 'x', 'note', 'internal words', true);
    const pub = (await h.inject('GET', '/api/v1/public/status/resp-test')).json;
    const text = JSON.stringify(pub);
    assert.ok(text.includes('public words')); assert.ok(!text.includes('internal words')); assert.ok(!text.includes('SECRET'));

    const ai = (await h.inject('POST', api(o, `/incidents/${inc.id}/action-items`), { token: t, body: { title: 'Add DB failover test', ownerId: u.userId, dueAt: Date.now() - 1000 } })).json;
    assert.equal(ai.overdue, true);
    assert.equal((await h.inject('GET', api(o, '/action-items?overdue=true'), { token: t })).json.length, 1);
    const done = (await h.inject('PATCH', api(o, `/action-items/${ai.id}`), { token: t, body: { done: true } })).json;
    assert.ok(done.doneAt); assert.equal(done.overdue, false);
    assert.equal((await h.inject('GET', api(o, '/action-items?open=true'), { token: t })).json.length, 0);
  } finally { await h.close(); }
});

test('merge, similar incidents, templates, runbooks, exports', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const svc = (await h.inject('POST', api(o, '/services'), { token: t, body: { name: 'search' } })).json;
    const a = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Search latency high', severity: 'minor', serviceId: svc.id } })).json;
    const b = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Search latency spike on EU', severity: 'critical', serviceId: svc.id } })).json;
    await h.inject('POST', api(o, `/incidents/${a.id}/updates`), { token: t, body: { message: 'seeing slow queries' } });
    h.app.db.run('UPDATE alerts SET incident_id = ? WHERE 0', a.id);
    const merged = await h.inject('POST', api(o, `/incidents/${a.id}/merge`), { token: t, body: { intoId: b.id } });
    assert.equal(merged.status, 200); assert.equal(merged.json.id, b.id);
    const src = (await h.inject('GET', api(o, `/incidents/${a.id}`), { token: t })).json;
    assert.equal(src.status, 'resolved'); assert.equal(src.mergedInto, b.id);
    const dst = (await h.inject('GET', api(o, `/incidents/${b.id}`), { token: t })).json;
    assert.ok(dst.updates.some((x: any) => x.message.includes('seeing slow queries') && x.message.includes(a.id)));
    assert.equal((await h.inject('POST', api(o, `/incidents/${a.id}/merge`), { token: t, body: { intoId: a.id } })).status, 400);
    assert.equal((await h.inject('POST', api(o, `/incidents/${b.id}/merge`), { token: t, body: { intoId: a.id } })).status, 400, 'cannot merge into a resolved incident');

    const past = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Search latency regression', severity: 'major', serviceId: svc.id } })).json;
    await h.inject('POST', api(o, `/incidents/${past.id}/resolve`), { token: t, body: { message: 'Rolled back deploy 41' } });
    const cur = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Search latency again', severity: 'major', serviceId: svc.id } })).json;
    const sim = (await h.inject('GET', api(o, `/incidents/${cur.id}/similar`), { token: t })).json;
    const hit = sim.find((x: any) => x.id === past.id);
    assert.ok(hit); assert.equal(hit.resolution, 'Rolled back deploy 41'); assert.ok(hit.score >= 0.3);

    const tpl = (await h.inject('POST', api(o, '/incident-templates'), { token: t, body: { name: 'DB failover', title: 'DB failover in {{region}}', severity: 'major', message: 'Failover started in {{region}}', labels: ['database'], serviceId: svc.id } })).json;
    const dec = (await h.inject('POST', api(o, `/incident-templates/${tpl.id}/declare`), { token: t, body: { vars: { region: 'eu-west-1' } } })).json;
    assert.equal(dec.title, 'DB failover in eu-west-1'); assert.deepEqual(dec.labels, ['database']); assert.equal(dec.serviceId, svc.id);

    await h.inject('POST', api(o, '/runbooks'), { token: t, body: { title: 'Search playbook', body: '1. Check shards', serviceId: svc.id } });
    await h.inject('POST', api(o, '/runbooks'), { token: t, body: { title: 'Critical generic', body: 'escalate', match: ['severity=critical'] } });
    await h.inject('POST', api(o, '/runbooks'), { token: t, body: { title: 'Unrelated', body: 'x', match: ['severity=minor'] } });
    const rb = (await h.inject('GET', api(o, `/incidents/${b.id}/runbooks`), { token: t })).json.map((x: any) => x.title).sort();
    assert.deepEqual(rb, ['Critical generic', 'Search playbook']);
    assert.equal((await h.inject('GET', api(o, '/runbooks?q=shards'), { token: t })).json.length, 1);

    await h.inject('POST', api(o, `/incidents/${b.id}/updates`), { token: t, body: { message: '=HYPERLINK("http://evil","x")' } });
    const csv = await h.inject('GET', api(o, `/incidents/${b.id}/timeline.csv`), { token: t });
    assert.match(csv.text, /^timestamp,author,kind,visibility,message/);
    assert.ok(csv.text.includes(`'=HYPERLINK`), 'formula injection neutralised');
    await h.inject('POST', api(o, `/incidents/${b.id}/resolve`), { token: t, body: {} });
    assert.equal((await h.inject('PUT', api(o, `/incidents/${b.id}/postmortem`), { token: t, body: { text: 'Root cause: bad index.' } })).status, 200);
    const md = (await h.inject('GET', api(o, `/incidents/${b.id}/postmortem.md`), { token: t })).text;
    assert.match(md, /^# Post-mortem: Search latency spike on EU/); assert.match(md, /Root cause: bad index\./); assert.match(md, /## Timeline/); assert.match(md, /Action items/);
  } finally { await h.close(); }
});

test('severity auto-escalation raises unacknowledged incidents; acknowledged ones are left alone', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    assert.equal((await h.inject('PUT', api(o, '/settings'), { token: t, body: { autoEscalateMin: 5 } })).status, 200);
    const a = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'ignored', severity: 'minor' } })).json;
    const b = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'acked', severity: 'minor' } })).json;
    await h.inject('POST', api(o, `/incidents/${b.id}/acknowledge`), { token: t });
    h.app.db.run('UPDATE incidents SET created_at = ?', Date.now() - 6 * 60_000);
    h.app.response.sweepSeverityBumps();
    assert.equal((await h.inject('GET', api(o, `/incidents/${a.id}`), { token: t })).json.severity, 'major');
    assert.equal((await h.inject('GET', api(o, `/incidents/${b.id}`), { token: t })).json.severity, 'minor');
    h.app.db.run('UPDATE incidents SET last_bump_at = ?', Date.now() - 6 * 60_000);
    h.app.response.sweepSeverityBumps();
    assert.equal((await h.inject('GET', api(o, `/incidents/${a.id}`), { token: t })).json.severity, 'critical');
  } finally { await h.close(); }
});

test('reliability: deploy markers, DORA, event SLOs, burn-rate paging, error-budget freeze, scorecard', async () => {
  const h = await harness();
  try {
    const u = await h.register(); const o = u.orgId, t = u.token;
    const team = (await h.inject('POST', api(o, '/teams'), { token: t, body: { name: 'Core' } })).json;
    const svc = (await h.inject('POST', api(o, '/services'), { token: t, body: { name: 'billing', teamId: team.id, runbookUrl: 'https://wiki.example.com/billing' } })).json;
    const d1 = await h.inject('POST', api(o, '/deployments'), { token: t, body: { service: 'billing', version: 'v1.2.0', meta: { committedAt: Date.now() - 3_600_000 } } });
    assert.equal(d1.status, 201); assert.equal(d1.json.serviceId, svc.id);
    await h.inject('POST', api(o, '/deployments'), { token: t, body: { service: 'billing', version: 'v1.2.1' } });
    await h.inject('POST', api(o, '/deployments'), { token: t, body: { service: 'billing', version: 'v1.3.0-rc', environment: 'staging' } });
    const inc = (await h.inject('POST', api(o, '/incidents'), { token: t, body: { title: 'Billing errors', severity: 'major', serviceId: svc.id } })).json;
    const det = (await h.inject('GET', api(o, `/incidents/${inc.id}/detail`), { token: t })).json;
    assert.equal(det.recentDeployments.length, 3, 'deploys shortly before the incident are shown as suspects');
    const dora = (await h.inject('GET', api(o, '/dora?days=30'), { token: t })).json;
    assert.equal(dora.deployments, 2, 'only production deploys count');
    assert.equal(dora.changeFailureRate.failedDeployments, 2, 'a major incident within an hour of a deploy counts as a change failure');
    assert.equal(dora.changeFailureRate.pct, 100);
    assert.ok(dora.leadTimeForChangesMs.median > 0);
    assert.equal((await h.inject('GET', api(o, `/deployments?serviceId=${svc.id}&environment=staging`), { token: t })).json.length, 1);

    // event SLO fed by pushed counts
    const slo = (await h.inject('POST', api(o, '/event-slos'), { token: t, body: { name: 'Checkout success', target: 99, windowDays: 7, serviceId: svc.id } })).json;
    assert.ok(slo.token.startsWith('vgs_'));
    assert.equal((await h.inject('POST', `/api/v1/sli/${slo.token}`, { body: { good: 990, total: 1000 } })).status, 202);
    assert.equal((await h.inject('POST', `/api/v1/sli/${slo.token}`, { body: { good: 5, total: 2 } })).status, 400);
    assert.equal((await h.inject('POST', '/api/v1/sli/vgs_bogus', { body: { good: 1, total: 1 } })).status, 404);
    let st = (await h.inject('GET', api(o, `/event-slos/${slo.id}`), { token: t })).json;
    assert.equal(st.actualPct, 99); assert.equal(st.state, 'at_risk', 'exactly on target means the whole budget is spent'); assert.equal(st.errorBudget.consumedPct, 100);
    // a bad burst burns the budget fast and pages
    await h.inject('POST', `/api/v1/sli/${slo.token}`, { body: { good: 500, total: 1000 } });
    st = (await h.inject('GET', api(o, `/event-slos/${slo.id}`), { token: t })).json;
    assert.equal(st.state, 'breached');
    h.app.reliability['lastBurn'] = 0;
    h.app.reliability.sweepBurn();
    const burn = (await h.inject('GET', api(o, '/incidents?status=active&label=slo'), { token: t })).json.items;
    assert.equal(burn.length, 1); assert.equal(burn[0].severity, 'critical'); assert.match(burn[0].title, /SLO burn \(fast\)/);
    h.app.reliability['lastBurn'] = 0; h.app.reliability.sweepBurn();
    assert.equal((await h.inject('GET', api(o, '/incidents?status=active&label=slo'), { token: t })).json.items.length, 1, 'no duplicate paging');
    const fr = (await h.inject('GET', api(o, `/services/${svc.id}/error-budget`), { token: t })).json;
    assert.equal(fr.frozen, true); assert.equal(fr.reasons[0].slo, 'Checkout success');
    h.app.db.run('DELETE FROM sli_events');
    h.app.reliability['lastBurn'] = 0; h.app.reliability.sweepBurn();
    assert.equal((await h.inject('GET', api(o, '/incidents?status=active&label=slo'), { token: t })).json.items.length, 0, 'burn incident resolves itself');

    const sc = (await h.inject('GET', api(o, `/services/${svc.id}/scorecard`), { token: t })).json;
    assert.equal(sc.hygiene.hasOwner, true); assert.equal(sc.hygiene.hasRunbook, true); assert.equal(sc.hygiene.hasSlo, true); assert.equal(sc.hygiene.hasOnCallPolicy, false);
    assert.ok(sc.readinessScore > 0 && sc.readinessScore < 100); assert.match(sc.grade, /^[A-D]$/);
    const ops = (await h.inject('GET', api(o, '/reports/ops?days=7'), { token: t })).json;
    assert.ok(ops.incidents.total >= 1); assert.ok(ops.dora && ops.catalog);
    const md = await h.inject('GET', api(o, '/reports/ops.md'), { token: t });
    assert.match(md.text, /# Operations review/);
  } finally { await h.close(); }
});
