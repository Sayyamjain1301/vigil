import type { App } from '../app.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { ipAllowed } from '../matchers.js';
import { assertPublicHost } from '../net-guard.js';
import { hashPassword, hmacHex, newId, now, parseJson, randomKey, sha256 } from '../util.js';
import type { Role } from './accounts.js';

const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

export interface ApplySpec {
  teams?: Array<{ name: string; description?: string; policy?: string }>;
  services?: Array<{ name: string; description?: string; tier?: number; team?: string; runbookUrl?: string; repoUrl?: string; tags?: string[]; links?: Array<{ label: string; url: string }>; dependsOn?: string[] }>;
  channels?: Array<{ name: string; type: string; config: Record<string, any>; enabled?: boolean; isDefault?: boolean }>;
  monitors?: Array<Record<string, any> & { name: string }>;
  runbooks?: Array<{ title: string; body: string; service?: string; match?: string[]; tags?: string[] }>;
  playbooks?: Array<{ name: string; steps: string[]; severities?: string[]; service?: string; autoApply?: boolean }>;
  alertRules?: Array<{ name: string; kind: 'enrich' | 'group' | 'inhibit' | 'route'; spec: any; position?: number; enabled?: boolean }>;
}
export interface PlanItem { kind: string; name: string; action: 'create' | 'update' | 'unchanged' | 'delete' | 'error'; detail?: string }

/** Everything that is not monitoring or incidents: org settings, outbound events, invitations, config-as-code, search. */
export class PlatformService {
  constructor(private app: App) {
    app.bus.on((e) => { void this.dispatch(e.orgId, e.type, e.ts, e.data).catch(() => undefined); });
  }
  private get db() { return this.app.db; }

  // ---- org settings ---------------------------------------------------------------------------------
  settings(orgId: string) {
    const r = this.db.get('SELECT * FROM org_settings WHERE org_id = ?', orgId);
    return { ipAllowlist: parseJson<string[]>(r?.ip_allowlist, []), autoEscalateMin: (r?.auto_escalate_min as number) ?? 0, freezeBurnPct: (r?.freeze_burn_pct as number) ?? 100 };
  }
  updateSettings(orgId: string, i: { ipAllowlist?: string[]; autoEscalateMin?: number; freezeBurnPct?: number }, actorIp?: string) {
    const cur = this.settings(orgId);
    const next = { ...cur, ...Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined)) } as typeof cur;
    for (const e of next.ipAllowlist) if (!/^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?|[0-9a-fA-F:]+)$/.test(e)) throw badRequest(`Invalid allow-list entry "${e}"`);
    if (actorIp && next.ipAllowlist.length && !ipAllowed(actorIp, next.ipAllowlist)) throw badRequest(`This change would lock you out: your address ${actorIp} is not on the allow-list`);
    this.db.run('INSERT INTO org_settings (org_id,ip_allowlist,auto_escalate_min,freeze_burn_pct) VALUES (?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET ip_allowlist=excluded.ip_allowlist, auto_escalate_min=excluded.auto_escalate_min, freeze_burn_pct=excluded.freeze_burn_pct',
      orgId, JSON.stringify(next.ipAllowlist), next.autoEscalateMin, next.freezeBurnPct);
    return this.settings(orgId);
  }
  assertIpAllowed(orgId: string, ip: string) {
    const list = parseJson<string[]>(this.db.get('SELECT ip_allowlist FROM org_settings WHERE org_id = ?', orgId)?.ip_allowlist, []);
    if (list.length && !ipAllowed(ip, list)) throw forbidden('Your IP address is not allowed to access this organisation');
  }

  // ---- outbound event subscriptions (generic webhooks for every Vigil event) ---------------------------
  private toSub(r: any, reveal = false) { return { id: r.id as string, url: r.url as string, events: parseJson<string[]>(r.events, ['*']), enabled: !!r.enabled, hasSecret: !!r.secret, ...(reveal ? { secret: r.secret as string | null } : {}), lastStatus: r.last_status as string | null, lastAt: r.last_at as number | null, failures: r.failures as number }; }
  createSubscription(orgId: string, i: { url: string; events?: string[]; secret?: string }) {
    const secret = i.secret ?? `whsec_${randomKey(18)}`;
    const id = newId('sub');
    this.db.run('INSERT INTO event_subscriptions (id,org_id,url,secret,events,created_at) VALUES (?,?,?,?,?,?)', id, orgId, i.url, secret, JSON.stringify(i.events?.length ? i.events : ['*']), now());
    return this.toSub(this.db.get('SELECT * FROM event_subscriptions WHERE id = ?', id)!, true);
  }
  listSubscriptions(orgId: string) { return this.db.all('SELECT * FROM event_subscriptions WHERE org_id = ? ORDER BY created_at', orgId).map((r) => this.toSub(r)); }
  updateSubscription(orgId: string, id: string, i: { url?: string; events?: string[]; enabled?: boolean }) {
    const r = this.db.get('SELECT * FROM event_subscriptions WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Subscription');
    this.db.run('UPDATE event_subscriptions SET url=?, events=?, enabled=?, failures = CASE WHEN ? = 1 THEN 0 ELSE failures END WHERE id=?', i.url ?? r.url, JSON.stringify(i.events ?? parseJson(r.events, ['*'])), i.enabled ?? r.enabled, i.enabled ? 1 : 0, id);
    return this.toSub(this.db.get('SELECT * FROM event_subscriptions WHERE id = ?', id)!);
  }
  deleteSubscription(orgId: string, id: string) { if (!this.db.run('DELETE FROM event_subscriptions WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Subscription'); }
  private eventMatches(patterns: string[], type: string) { return patterns.some((p) => p === '*' || p === type || (p.endsWith('.*') && type.startsWith(p.slice(0, -1)))); }
  private async dispatch(orgId: string, type: string, ts: number, data: Record<string, unknown>) {
    const subs = this.db.all('SELECT * FROM event_subscriptions WHERE org_id = ? AND enabled = 1', orgId).filter((s) => this.eventMatches(parseJson<string[]>(s.events, ['*']), type));
    await Promise.all(subs.map((s) => this.send(s, { id: newId('evt'), type, orgId, ts, data })));
  }
  private async send(s: any, payload: Record<string, unknown>) {
    const body = JSON.stringify(payload);
    const stamp = String(Math.floor(Date.now() / 1000));
    let status = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await assertPublicHost(new URL(s.url).hostname, this.app.config.allowPrivateTargets);
        const res = await fetch(s.url, { method: 'POST', body, signal: AbortSignal.timeout(6000),
          headers: { 'content-type': 'application/json', 'user-agent': 'Vigil-Events/1.0', 'x-vigil-event': String(payload.type), 'x-vigil-timestamp': stamp, ...(s.secret ? { 'x-vigil-signature': `sha256=${hmacHex(s.secret, `${stamp}.${body}`)}` } : {}) } });
        status = String(res.status);
        if (res.ok) break;
      } catch (e: any) { status = e?.name === 'TimeoutError' ? 'timeout' : (e?.message ?? 'error'); }
    }
    const ok = /^2\d\d$/.test(status);
    this.db.run('UPDATE event_subscriptions SET last_status = ?, last_at = ?, failures = CASE WHEN ? THEN 0 ELSE failures + 1 END, enabled = CASE WHEN ? = 0 AND failures + 1 >= 20 THEN 0 ELSE enabled END WHERE id = ?', status, now(), ok, ok, s.id);
    return { ok, status };
  }
  async testSubscription(orgId: string, id: string) {
    const s = this.db.get('SELECT * FROM event_subscriptions WHERE id = ? AND org_id = ?', id, orgId);
    if (!s) throw notFound('Subscription');
    return this.send(s, { id: newId('evt'), type: 'test', orgId, ts: now(), data: { message: 'Vigil event subscription test' } });
  }

  // ---- invitations ------------------------------------------------------------------------------------------
  async invite(orgId: string, email: string, role: Role, invitedBy: string) {
    email = email.toLowerCase();
    const existingUser = this.db.get('SELECT id FROM users WHERE email = ?', email);
    if (existingUser && this.app.accounts.roleOf(orgId, existingUser.id)) throw conflict('This person is already a member');
    this.db.run('DELETE FROM invitations WHERE org_id = ? AND email = ? AND accepted_at IS NULL', orgId, email);
    const token = randomKey(24); const id = newId('inv');
    this.db.run('INSERT INTO invitations (id,org_id,email,role,token_hash,invited_by,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?)', id, orgId, email, role, sha256(token), invitedBy, now() + 7 * 86_400_000, now());
    const org = this.app.accounts.getOrg(orgId);
    await this.app.notifier.email(orgId, email, `You're invited to ${org.name} on Vigil`, `You have been invited as ${role}.\nAccept: ${this.app.config.publicUrl}/#invite/${token}\n(or POST the token to /api/v1/invitations/accept)\nThis invitation expires in 7 days.`);
    return { id, email, role, expiresAt: now() + 7 * 86_400_000 };
  }
  listInvitations(orgId: string) { return this.db.all('SELECT id, email, role, expires_at AS expiresAt, accepted_at AS acceptedAt, created_at AS createdAt FROM invitations WHERE org_id = ? ORDER BY created_at DESC', orgId); }
  revokeInvitation(orgId: string, id: string) { if (!this.db.run('DELETE FROM invitations WHERE id = ? AND org_id = ? AND accepted_at IS NULL', id, orgId).changes) throw notFound('Invitation'); }
  acceptInvitation(token: string, userId: string) {
    const inv = this.db.get('SELECT * FROM invitations WHERE token_hash = ?', sha256(token));
    if (!inv || inv.accepted_at || inv.expires_at < now()) throw notFound('Invitation (invalid, used or expired)');
    const user = this.app.accounts.getUser(userId)!;
    if (user.email !== inv.email) throw forbidden('This invitation was issued to a different email address');
    if (!this.app.accounts.roleOf(inv.org_id, userId)) this.db.run('INSERT INTO memberships (org_id,user_id,role,created_at) VALUES (?,?,?,?)', inv.org_id, userId, inv.role, now());
    this.db.run('UPDATE invitations SET accepted_at = ? WHERE id = ?', now(), inv.id);
    this.app.audit.record(inv.org_id, userId, 'member.join', 'user', userId, { role: inv.role });
    return { orgId: inv.org_id as string, role: inv.role as Role };
  }

  // ---- password reset ----------------------------------------------------------------------------------------
  async forgotPassword(email: string) {
    const u = this.db.get('SELECT id, email FROM users WHERE email = ?', email.toLowerCase());
    if (!u) return; // never reveal whether an account exists
    const token = randomKey(24);
    this.db.run('INSERT INTO password_resets (token_hash,user_id,expires_at) VALUES (?,?,?)', sha256(token), u.id, now() + 3_600_000);
    await this.app.notifier.email(null, u.email, 'Reset your Vigil password', `Reset link (valid for 1 hour): ${this.app.config.publicUrl}/#reset/${token}\nIf you did not request this, ignore this email.`);
  }
  async resetPassword(token: string, password: string) {
    const r = this.db.get('SELECT * FROM password_resets WHERE token_hash = ?', sha256(token));
    if (!r || r.used_at || r.expires_at < now()) throw badRequest('Reset link is invalid or has expired');
    this.db.tx(() => {
      this.db.run('UPDATE users SET token_version = token_version + 1, failed_attempts = 0, locked_until = NULL WHERE id = ?', r.user_id);
      this.db.run('UPDATE password_resets SET used_at = ? WHERE token_hash = ?', now(), r.token_hash);
    });
    this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(password), r.user_id);
  }

  // ---- search & usage ----------------------------------------------------------------------------------------
  search(orgId: string, q: string, limit = 5) {
    const like = `%${q}%`;
    return {
      query: q,
      monitors: this.db.all('SELECT id, name, target, status FROM monitors WHERE org_id = ? AND (name LIKE ? OR target LIKE ?) LIMIT ?', orgId, like, like, limit),
      services: this.db.all('SELECT id, name, tier FROM services WHERE org_id = ? AND (name LIKE ? OR description LIKE ?) LIMIT ?', orgId, like, like, limit),
      incidents: this.db.all('SELECT id, title, status, severity FROM incidents WHERE org_id = ? AND title LIKE ? ORDER BY created_at DESC LIMIT ?', orgId, like, limit),
      alerts: this.db.all('SELECT id, title, status, severity FROM alerts WHERE org_id = ? AND title LIKE ? ORDER BY last_at DESC LIMIT ?', orgId, like, limit),
      runbooks: this.db.all('SELECT id, title FROM runbooks WHERE org_id = ? AND (title LIKE ? OR body LIKE ?) LIMIT ?', orgId, like, like, limit),
      teams: this.db.all('SELECT id, name FROM teams WHERE org_id = ? AND name LIKE ? LIMIT ?', orgId, like, limit),
    };
  }
  usage(orgId: string) {
    const n = (sql: string) => this.db.get(sql, orgId)!.n as number;
    return {
      monitors: n('SELECT COUNT(*) AS n FROM monitors WHERE org_id = ?'), services: n('SELECT COUNT(*) AS n FROM services WHERE org_id = ?'), teams: n('SELECT COUNT(*) AS n FROM teams WHERE org_id = ?'),
      integrations: n('SELECT COUNT(*) AS n FROM integrations WHERE org_id = ?'), channels: n('SELECT COUNT(*) AS n FROM channels WHERE org_id = ?'), schedules: n('SELECT COUNT(*) AS n FROM schedules WHERE org_id = ?'),
      incidents: n('SELECT COUNT(*) AS n FROM incidents WHERE org_id = ?'), alerts: n('SELECT COUNT(*) AS n FROM alerts WHERE org_id = ?'), runbooks: n('SELECT COUNT(*) AS n FROM runbooks WHERE org_id = ?'),
      members: n('SELECT COUNT(*) AS n FROM memberships WHERE org_id = ?'), apiKeys: n('SELECT COUNT(*) AS n FROM api_keys WHERE org_id = ? AND revoked_at IS NULL'),
      checks24h: this.db.get('SELECT COUNT(*) AS n FROM check_results WHERE ts >= ? AND monitor_id IN (SELECT id FROM monitors WHERE org_id = ?)', now() - 86_400_000, orgId)!.n as number,
      quota: { monitors: this.app.config.maxMonitorsPerOrg },
    };
  }

  // ---- config as code ---------------------------------------------------------------------------------------
  exportSpec(orgId: string): ApplySpec {
    const svcName = (id: string | null) => (id ? this.app.catalog.getAny(id)?.name : undefined);
    const polName = (id: string | null) => (id ? this.db.get('SELECT name FROM policies WHERE id = ?', id)?.name : undefined);
    return {
      teams: this.app.catalog.listTeams(orgId).map((t) => ({ name: t.name, description: t.description, policy: polName(t.policyId) })),
      services: this.app.catalog.list(orgId).map((s) => ({ name: s.name, description: s.description, tier: s.tier, team: s.teamId ? this.app.catalog.getTeam(orgId, s.teamId).name : undefined, runbookUrl: s.runbookUrl ?? undefined, repoUrl: s.repoUrl ?? undefined, tags: s.tags, links: s.links, dependsOn: s.dependsOn.map((d) => svcName(d)!).filter(Boolean) })),
      channels: this.app.alerts.listChannels(orgId).map((c) => ({ name: c.name, type: c.type, config: c.config, enabled: c.enabled, isDefault: c.isDefault })),
      monitors: this.app.monitors.list(orgId, { limit: 200 }).items.map((m) => ({ name: m.name, type: m.type, target: m.target, config: m.config, intervalS: m.intervalS, timeoutMs: m.timeoutMs, retries: m.retries, severity: m.severity, tags: m.tags, group: m.group ?? undefined, service: svcName(m.serviceId), policy: polName(m.policyId) })),
      runbooks: this.app.response.listRunbooks(orgId).map((r) => ({ title: r.title, body: r.body, service: svcName(r.serviceId), match: r.match, tags: r.tags })),
      playbooks: this.app.response.listPlaybooks(orgId).map((p) => ({ name: p.name, steps: p.steps, severities: p.severities, service: svcName(p.serviceId), autoApply: p.autoApply })),
      alertRules: this.app.signals.listRules(orgId).map((r) => ({ name: r.name, kind: r.kind, spec: r.spec, position: r.position, enabled: r.enabled })),
    };
  }

  /** Idempotent, name-keyed reconciliation of the organisation against a declarative spec. */
  async apply(orgId: string, spec: ApplySpec, opts: { dryRun: boolean; prune: boolean }): Promise<{ dryRun: boolean; plan: PlanItem[]; summary: Record<string, number> }> {
    const plan: PlanItem[] = [];
    const push = (kind: string, name: string, action: PlanItem['action'], detail?: string) => plan.push({ kind, name, action, detail });
    const dry = opts.dryRun;
    const guard = async (kind: string, name: string, action: 'create' | 'update', fn: () => unknown | Promise<unknown>) => {
      if (dry) return push(kind, name, action);
      try { await fn(); push(kind, name, action); } catch (e: any) { push(kind, name, 'error', e?.message ?? String(e)); }
    };
    const same = (cur: Record<string, any>, want: Record<string, any>) => Object.entries(want).every(([k, v]) => v === undefined || stable(cur[k]) === stable(v));
    const teamId = (n?: string) => (n ? this.app.catalog.listTeams(orgId).find((t) => t.name === n)?.id ?? null : null);
    const svcId = (n?: string) => (n ? this.app.catalog.byName(orgId, n)?.id ?? null : null);
    const polId = (n?: string) => (n ? (this.db.get('SELECT id FROM policies WHERE org_id = ? AND name = ?', orgId, n)?.id as string | undefined) ?? null : null);

    for (const t of spec.teams ?? []) {
      const cur = this.app.catalog.listTeams(orgId).find((x) => x.name === t.name);
      const want = { description: t.description ?? '', policyId: polId(t.policy) };
      if (!cur) await guard('team', t.name, 'create', () => this.app.catalog.createTeam(orgId, { name: t.name, ...want }));
      else if (!same(cur, want)) await guard('team', t.name, 'update', () => this.app.catalog.updateTeam(orgId, cur.id, want));
      else push('team', t.name, 'unchanged');
    }
    for (const s of spec.services ?? []) {
      const cur = this.app.catalog.byName(orgId, s.name);
      const want = { description: s.description ?? '', tier: s.tier ?? 3, teamId: teamId(s.team), runbookUrl: s.runbookUrl ?? null, repoUrl: s.repoUrl ?? null, tags: s.tags ?? [], links: s.links ?? [] };
      if (!cur) await guard('service', s.name, 'create', () => this.app.catalog.create(orgId, { name: s.name, ...want }));
      else if (!same(cur, want)) await guard('service', s.name, 'update', () => this.app.catalog.update(orgId, cur.id, want));
      else push('service', s.name, 'unchanged');
    }
    if (!dry) for (const s of spec.services ?? []) for (const dep of s.dependsOn ?? []) { const a = svcId(s.name), b = svcId(dep); if (a && b) try { this.app.catalog.addDependency(orgId, a, b); } catch (e: any) { push('dependency', `${s.name}->${dep}`, 'error', e.message); } }
    for (const c of spec.channels ?? []) {
      const cur = this.app.alerts.listChannels(orgId).find((x) => x.name === c.name);
      const want = { type: c.type, config: c.config, enabled: c.enabled ?? true, isDefault: c.isDefault ?? false };
      if (!cur) await guard('channel', c.name, 'create', () => this.app.alerts.createChannel(orgId, { name: c.name, ...want }));
      else if (!same(cur, { ...want, config: undefined }) || stable(cur.config) !== stable(Object.fromEntries(Object.entries(want.config).map(([k, v]) => [k, v === '********' ? cur.config[k] : v])))) await guard('channel', c.name, 'update', () => this.app.alerts.updateChannel(orgId, cur.id, { config: want.config, enabled: want.enabled, isDefault: want.isDefault }));
      else push('channel', c.name, 'unchanged');
    }
    for (const m of spec.monitors ?? []) {
      const cur = this.app.monitors.list(orgId, { limit: 200 }).items.find((x) => x.name === m.name);
      const { service, policy, ...rest } = m;
      const want: Record<string, any> = { ...rest, serviceId: service ? svcId(service) : undefined, policyId: policy ? polId(policy) : undefined };
      if (!cur) await guard('monitor', m.name, 'create', () => this.app.monitors.create(orgId, { type: 'http', target: '', config: {}, intervalS: 60, timeoutMs: 10_000, retries: 1, severity: 'major', tags: [], paused: false, ...want } as any));
      else if (!same(cur as any, { ...want, type: undefined })) await guard('monitor', m.name, 'update', () => this.app.monitors.update(orgId, cur.id, Object.fromEntries(Object.entries(want).filter(([k, v]) => v !== undefined && k !== 'name' && k !== 'type')) as any));
      else push('monitor', m.name, 'unchanged');
    }
    for (const r of spec.runbooks ?? []) {
      const cur = this.app.response.listRunbooks(orgId).find((x) => x.title === r.title);
      const want = { body: r.body, serviceId: svcId(r.service), match: r.match ?? [], tags: r.tags ?? [] };
      if (!cur) await guard('runbook', r.title, 'create', () => this.app.response.createRunbook(orgId, { title: r.title, ...want }));
      else if (!same(cur, want)) await guard('runbook', r.title, 'update', () => this.app.response.updateRunbook(orgId, cur.id, want));
      else push('runbook', r.title, 'unchanged');
    }
    for (const p of spec.playbooks ?? []) {
      const cur = this.app.response.listPlaybooks(orgId).find((x) => x.name === p.name);
      const want = { steps: p.steps, severities: p.severities ?? [], serviceId: svcId(p.service), autoApply: p.autoApply ?? false };
      if (!cur) await guard('playbook', p.name, 'create', () => this.app.response.createPlaybook(orgId, { name: p.name, ...want }));
      else if (!same(cur, want)) await guard('playbook', p.name, 'update', () => { this.app.response.deletePlaybook(orgId, cur.id); this.app.response.createPlaybook(orgId, { name: p.name, ...want }); });
      else push('playbook', p.name, 'unchanged');
    }
    for (const r of spec.alertRules ?? []) {
      const cur = this.app.signals.listRules(orgId).find((x) => x.name === r.name && x.kind === r.kind);
      if (!cur) await guard('alertRule', r.name, 'create', () => this.app.signals.createRule(orgId, r));
      else if (stable(cur.spec) !== stable(r.spec) || cur.enabled !== (r.enabled ?? true) || cur.position !== (r.position ?? 0)) await guard('alertRule', r.name, 'update', () => this.app.signals.updateRule(orgId, cur.id, { spec: r.spec, enabled: r.enabled ?? true, position: r.position ?? 0 }));
      else push('alertRule', r.name, 'unchanged');
    }
    if (opts.prune) {
      const prune = async (kind: string, wanted: string[] | undefined, current: Array<{ id: string; name: string }>, del: (id: string) => unknown) => {
        if (!wanted) return;
        for (const c of current.filter((x) => !wanted.includes(x.name))) { if (dry) push(kind, c.name, 'delete'); else { try { await del(c.id); push(kind, c.name, 'delete'); } catch (e: any) { push(kind, c.name, 'error', e.message); } } }
      };
      await prune('monitor', spec.monitors?.map((m) => m.name), this.app.monitors.list(orgId, { limit: 200 }).items, (id) => this.app.monitors.delete(orgId, id));
      await prune('channel', spec.channels?.map((c) => c.name), this.app.alerts.listChannels(orgId), (id) => this.app.alerts.deleteChannel(orgId, id));
      await prune('service', spec.services?.map((s) => s.name), this.app.catalog.list(orgId), (id) => this.app.catalog.delete(orgId, id));
      await prune('team', spec.teams?.map((t) => t.name), this.app.catalog.listTeams(orgId), (id) => this.app.catalog.deleteTeam(orgId, id));
    }
    const summary: Record<string, number> = {};
    for (const p of plan) summary[p.action] = (summary[p.action] ?? 0) + 1;
    return { dryRun: dry, plan, summary };
  }
}
