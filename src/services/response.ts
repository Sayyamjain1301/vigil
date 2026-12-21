import type { App } from '../app.js';
import { badRequest, notFound } from '../errors.js';
import { compile, matchLabels } from '../matchers.js';
import { newId, now, parseJson } from '../util.js';
import { SEV_RANK, type Severity } from './incidents.js';

const tpl = (s: string, vars: Record<string, string>) => s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => vars[k] ?? '');
const csvCell = (v: unknown) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula-injection guard
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));

/** Everything that happens between "an incident opened" and "we wrote the post-mortem". */
export class ResponseService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  /** Hook called by IncidentService right after an incident row is created. */
  afterOpen(orgId: string, incidentId: string) {
    const inc = this.app.incidents.get(orgId, incidentId);
    if (inc.serviceId) {
      const h = this.app.catalog.health(orgId, inc.serviceId);
      const bad = h.upstreamIssues.filter((u) => u.status === 'outage');
      if (bad.length) {
        this.app.incidents.addUpdate(orgId, incidentId, 'system', 'note', `Possible upstream cause: ${bad.map((b) => b.name).join(', ')} currently in outage`, true);
        this.setLabels(orgId, incidentId, [...inc.labels, 'upstream-suspect']);
      }
    }
    this.autoApply(orgId, incidentId);
  }

  /** Apply the first matching auto-apply playbook, unless the incident already has a checklist. */
  autoApply(orgId: string, incidentId: string) {
    const inc = this.app.incidents.get(orgId, incidentId);
    if (this.db.get('SELECT 1 AS x FROM incident_tasks WHERE incident_id = ?', incidentId)) return;
    const pb = this.db.all('SELECT * FROM playbooks WHERE org_id = ? AND auto_apply = 1', orgId).find((p) => {
      const sev = parseJson<string[]>(p.severities, []);
      return (!sev.length || sev.includes(inc.severity)) && (!p.service_id || p.service_id === inc.serviceId);
    });
    if (pb) this.applyPlaybook(orgId, incidentId, pb.id);
  }

  // ---- incident metadata ---------------------------------------------------------------------
  setLabels(orgId: string, id: string, labels: string[]) {
    this.app.incidents.get(orgId, id);
    this.db.run('UPDATE incidents SET labels = ? WHERE id = ?', JSON.stringify([...new Set(labels.map((l) => l.trim()).filter(Boolean))].slice(0, 30)), id);
    return this.app.incidents.get(orgId, id);
  }
  patch(orgId: string, id: string, p: { labels?: string[]; roles?: Record<string, string | null>; conferenceUrl?: string | null; publicState?: string; title?: string; public?: boolean }, actor: string) {
    const inc = this.app.incidents.get(orgId, id);
    if (p.labels) this.setLabels(orgId, id, p.labels);
    if (p.roles) {
      const roles = { ...inc.roles };
      for (const [k, v] of Object.entries(p.roles)) {
        if (v === null) delete roles[k];
        else { if (!this.app.accounts.roleOf(orgId, v)) throw badRequest(`${k}: user is not a member of this organisation`); roles[k] = v; }
      }
      this.db.run('UPDATE incidents SET roles = ? WHERE id = ?', JSON.stringify(roles), id);
      this.app.incidents.addUpdate(orgId, id, actor, 'note', `Roles updated: ${Object.entries(roles).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`, true);
    }
    if (p.conferenceUrl !== undefined) {
      this.db.run('UPDATE incidents SET conference_url = ? WHERE id = ?', p.conferenceUrl, id);
      if (p.conferenceUrl) this.app.incidents.addUpdate(orgId, id, actor, 'note', `War room: ${p.conferenceUrl}`, true);
    }
    if (p.publicState) {
      this.db.run('UPDATE incidents SET public_state = ? WHERE id = ?', p.publicState, id);
      this.app.incidents.addUpdate(orgId, id, actor, 'status', `Status: ${p.publicState}`);
    }
    if (p.title) this.db.run('UPDATE incidents SET title = ? WHERE id = ?', p.title, id);
    if (p.public !== undefined) this.db.run('UPDATE incidents SET public = ? WHERE id = ?', p.public, id);
    return this.app.incidents.get(orgId, id);
  }

  // ---- checklists & playbooks ------------------------------------------------------------------
  createPlaybook(orgId: string, i: { name: string; steps: string[]; severities?: string[]; serviceId?: string | null; autoApply?: boolean }) {
    if (i.serviceId) this.app.catalog.get(orgId, i.serviceId);
    const id = newId('pbk');
    this.db.run('INSERT INTO playbooks (id,org_id,name,steps,severities,service_id,auto_apply,created_at) VALUES (?,?,?,?,?,?,?,?)', id, orgId, i.name, JSON.stringify(i.steps), JSON.stringify(i.severities ?? []), i.serviceId ?? null, i.autoApply ?? false, now());
    return this.getPlaybook(orgId, id);
  }
  private toPlaybook(r: any) { return { id: r.id as string, name: r.name as string, steps: parseJson<string[]>(r.steps, []), severities: parseJson<string[]>(r.severities, []), serviceId: r.service_id as string | null, autoApply: !!r.auto_apply }; }
  getPlaybook(orgId: string, id: string) { const r = this.db.get('SELECT * FROM playbooks WHERE id = ? AND org_id = ?', id, orgId); if (!r) throw notFound('Playbook'); return this.toPlaybook(r); }
  listPlaybooks(orgId: string) { return this.db.all('SELECT * FROM playbooks WHERE org_id = ? ORDER BY name', orgId).map((r) => this.toPlaybook(r)); }
  deletePlaybook(orgId: string, id: string) { if (!this.db.run('DELETE FROM playbooks WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Playbook'); }
  applyPlaybook(orgId: string, incidentId: string, playbookId: string) {
    this.app.incidents.get(orgId, incidentId);
    const pb = this.getPlaybook(orgId, playbookId);
    const base = this.db.get('SELECT COALESCE(MAX(position), -1) AS p FROM incident_tasks WHERE incident_id = ?', incidentId)!.p as number;
    pb.steps.forEach((s, i) => this.db.run('INSERT INTO incident_tasks (id,incident_id,title,position) VALUES (?,?,?,?)', newId('tsk'), incidentId, s, base + 1 + i));
    this.app.incidents.addUpdate(orgId, incidentId, 'system', 'note', `Playbook "${pb.name}" applied (${pb.steps.length} steps)`, true);
    return this.tasks(orgId, incidentId);
  }
  tasks(orgId: string, incidentId: string) {
    this.app.incidents.get(orgId, incidentId);
    return this.db.all('SELECT id, title, position, done_at AS doneAt, done_by AS doneBy FROM incident_tasks WHERE incident_id = ? ORDER BY position', incidentId);
  }
  addTask(orgId: string, incidentId: string, title: string) {
    this.app.incidents.get(orgId, incidentId);
    const pos = (this.db.get('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM incident_tasks WHERE incident_id = ?', incidentId)!.p as number);
    this.db.run('INSERT INTO incident_tasks (id,incident_id,title,position) VALUES (?,?,?,?)', newId('tsk'), incidentId, title, pos);
    return this.tasks(orgId, incidentId);
  }
  setTaskDone(orgId: string, incidentId: string, taskId: string, done: boolean, actor: string) {
    this.app.incidents.get(orgId, incidentId);
    if (!this.db.run('UPDATE incident_tasks SET done_at = ?, done_by = ? WHERE id = ? AND incident_id = ?', done ? now() : null, done ? actor : null, taskId, incidentId).changes) throw notFound('Task');
    return this.tasks(orgId, incidentId);
  }

  // ---- action items (follow-ups) ---------------------------------------------------------------
  private toAction(r: any) { return { id: r.id as string, incidentId: r.incident_id as string, title: r.title as string, ownerId: r.owner_id as string | null, dueAt: r.due_at as number | null, doneAt: r.done_at as number | null, overdue: !r.done_at && !!r.due_at && r.due_at < now(), createdAt: r.created_at as number }; }
  addAction(orgId: string, incidentId: string, i: { title: string; ownerId?: string | null; dueAt?: number | null }, actor: string) {
    this.app.incidents.get(orgId, incidentId);
    if (i.ownerId && !this.app.accounts.roleOf(orgId, i.ownerId)) throw badRequest('Owner must be a member of the organisation');
    const id = newId('act');
    this.db.run('INSERT INTO action_items (id,org_id,incident_id,title,owner_id,due_at,created_at) VALUES (?,?,?,?,?,?,?)', id, orgId, incidentId, i.title, i.ownerId ?? null, i.dueAt ?? null, now());
    this.app.incidents.addUpdate(orgId, incidentId, actor, 'note', `Action item added: ${i.title}`, true);
    return this.toAction(this.db.get('SELECT * FROM action_items WHERE id = ?', id)!);
  }
  updateAction(orgId: string, id: string, i: { title?: string; ownerId?: string | null; dueAt?: number | null; done?: boolean }) {
    const r = this.db.get('SELECT * FROM action_items WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Action item');
    if (i.ownerId && !this.app.accounts.roleOf(orgId, i.ownerId)) throw badRequest('Owner must be a member of the organisation');
    this.db.run('UPDATE action_items SET title=?, owner_id=?, due_at=?, done_at=? WHERE id=?', i.title ?? r.title, i.ownerId === undefined ? r.owner_id : i.ownerId,
      i.dueAt === undefined ? r.due_at : i.dueAt, i.done === undefined ? r.done_at : i.done ? r.done_at ?? now() : null, id);
    return this.toAction(this.db.get('SELECT * FROM action_items WHERE id = ?', id)!);
  }
  deleteAction(orgId: string, id: string) { if (!this.db.run('DELETE FROM action_items WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Action item'); }
  listActions(orgId: string, f: { incidentId?: string; ownerId?: string; open?: boolean; overdue?: boolean }) {
    const where = ['org_id = ?']; const p: unknown[] = [orgId];
    if (f.incidentId) (where.push('incident_id = ?'), p.push(f.incidentId));
    if (f.ownerId) (where.push('owner_id = ?'), p.push(f.ownerId));
    if (f.open) where.push('done_at IS NULL');
    if (f.overdue) (where.push('done_at IS NULL AND due_at IS NOT NULL AND due_at < ?'), p.push(now()));
    return this.db.all(`SELECT * FROM action_items WHERE ${where.join(' AND ')} ORDER BY COALESCE(due_at, 9e15), created_at`, ...p).map((r) => this.toAction(r));
  }

  // ---- incident templates ----------------------------------------------------------------------
  createTemplate(orgId: string, i: { name: string; title: string; severity: Severity; message?: string; labels?: string[]; serviceId?: string | null; playbookId?: string | null; public?: boolean }) {
    if (i.serviceId) this.app.catalog.get(orgId, i.serviceId);
    if (i.playbookId) this.getPlaybook(orgId, i.playbookId);
    const id = newId('itp');
    this.db.run('INSERT INTO incident_templates (id,org_id,name,title,severity,message,labels,service_id,playbook_id,public,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', id, orgId, i.name, i.title, i.severity, i.message ?? '', JSON.stringify(i.labels ?? []), i.serviceId ?? null, i.playbookId ?? null, i.public ?? true, now());
    return this.getTemplate(orgId, id);
  }
  private toTemplate(r: any) { return { id: r.id as string, name: r.name as string, title: r.title as string, severity: r.severity as Severity, message: r.message as string, labels: parseJson<string[]>(r.labels, []), serviceId: r.service_id as string | null, playbookId: r.playbook_id as string | null, public: !!r.public }; }
  getTemplate(orgId: string, id: string) { const r = this.db.get('SELECT * FROM incident_templates WHERE id = ? AND org_id = ?', id, orgId); if (!r) throw notFound('Incident template'); return this.toTemplate(r); }
  listTemplates(orgId: string) { return this.db.all('SELECT * FROM incident_templates WHERE org_id = ? ORDER BY name', orgId).map((r) => this.toTemplate(r)); }
  deleteTemplate(orgId: string, id: string) { if (!this.db.run('DELETE FROM incident_templates WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Incident template'); }
  declareFromTemplate(orgId: string, id: string, vars: Record<string, string>, actor: string) {
    const t = this.getTemplate(orgId, id);
    const res = this.app.incidents.open({ orgId, title: tpl(t.title, vars), severity: t.severity, source: 'manual', message: tpl(t.message, vars) || undefined, actor, public: t.public, serviceId: t.serviceId, labels: t.labels });
    if (t.playbookId) this.applyPlaybook(orgId, res.incident.id, t.playbookId);
    return this.app.incidents.get(orgId, res.incident.id);
  }

  // ---- runbook library ---------------------------------------------------------------------------
  createRunbook(orgId: string, i: { title: string; body: string; serviceId?: string | null; match?: string[]; tags?: string[] }) {
    if (i.serviceId) this.app.catalog.get(orgId, i.serviceId);
    const id = newId('rbk'); const t = now();
    this.db.run('INSERT INTO runbooks (id,org_id,title,body,service_id,match,tags,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)', id, orgId, i.title, i.body, i.serviceId ?? null, JSON.stringify(i.match ?? []), JSON.stringify(i.tags ?? []), t, t);
    return this.getRunbook(orgId, id);
  }
  private toRunbook(r: any) { return { id: r.id as string, title: r.title as string, body: r.body as string, serviceId: r.service_id as string | null, match: parseJson<string[]>(r.match, []), tags: parseJson<string[]>(r.tags, []), updatedAt: r.updated_at as number }; }
  getRunbook(orgId: string, id: string) { const r = this.db.get('SELECT * FROM runbooks WHERE id = ? AND org_id = ?', id, orgId); if (!r) throw notFound('Runbook'); return this.toRunbook(r); }
  listRunbooks(orgId: string, q?: string) { return this.db.all(`SELECT * FROM runbooks WHERE org_id = ? ${q ? 'AND (title LIKE ? OR body LIKE ?)' : ''} ORDER BY title`, ...(q ? [orgId, `%${q}%`, `%${q}%`] : [orgId])).map((r) => this.toRunbook(r)); }
  updateRunbook(orgId: string, id: string, i: { title?: string; body?: string; serviceId?: string | null; match?: string[]; tags?: string[] }) {
    const cur = this.getRunbook(orgId, id);
    this.db.run('UPDATE runbooks SET title=?,body=?,service_id=?,match=?,tags=?,updated_at=? WHERE id=?', i.title ?? cur.title, i.body ?? cur.body, i.serviceId === undefined ? cur.serviceId : i.serviceId, JSON.stringify(i.match ?? cur.match), JSON.stringify(i.tags ?? cur.tags), now(), id);
    return this.getRunbook(orgId, id);
  }
  deleteRunbook(orgId: string, id: string) { if (!this.db.run('DELETE FROM runbooks WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Runbook'); }
  /** Runbooks relevant to an incident: linked service, or label matchers against its alerts. */
  runbooksFor(orgId: string, incidentId: string) {
    const inc = this.app.incidents.get(orgId, incidentId);
    const labelSets = this.db.all('SELECT labels FROM alerts WHERE incident_id = ?', incidentId).map((a) => parseJson<Record<string, string>>(a.labels, {}));
    const svcName = inc.serviceId ? this.app.catalog.getAny(inc.serviceId)?.name : undefined;
    labelSets.push({ severity: inc.severity, ...(svcName ? { service: svcName } : {}) });
    return this.listRunbooks(orgId).filter((r) => (r.serviceId && r.serviceId === inc.serviceId) || (r.match.length > 0 && labelSets.some((l) => matchLabels(compile(r.match), l))));
  }

  // ---- merge, similarity, exports -----------------------------------------------------------------------
  merge(orgId: string, sourceId: string, intoId: string, actor: string) {
    if (sourceId === intoId) throw badRequest('Cannot merge an incident into itself');
    const src = this.app.incidents.get(orgId, sourceId); const dst = this.app.incidents.get(orgId, intoId);
    if (dst.status === 'resolved') throw badRequest('Cannot merge into a resolved incident');
    if (src.mergedInto) throw badRequest('Incident was already merged');
    this.db.tx(() => {
      for (const u of this.app.incidents.timeline(sourceId) as any[]) this.db.run('INSERT INTO incident_updates (id,incident_id,ts,author,kind,message,internal) VALUES (?,?,?,?,?,?,1)', newId('upd'), intoId, u.ts, u.author, u.kind === 'alert' ? 'alert' : 'note', `[from ${sourceId}] ${u.message}`);
      this.db.run('UPDATE alerts SET incident_id = ? WHERE incident_id = ?', intoId, sourceId);
      this.db.run('UPDATE incident_tasks SET incident_id = ? WHERE incident_id = ?', intoId, sourceId);
      this.db.run('UPDATE action_items SET incident_id = ? WHERE incident_id = ?', intoId, sourceId);
      this.db.run('UPDATE incidents SET event_count = event_count + ? WHERE id = ?', src.eventCount, intoId);
      this.db.run("UPDATE incidents SET status = 'resolved', resolved_at = ?, merged_into = ?, public = 0, public_state = 'resolved' WHERE id = ?", now(), intoId, sourceId);
      this.db.run("UPDATE escalation_runs SET state = 'cancelled' WHERE incident_id = ? AND state = 'pending'", sourceId);
    });
    if (SEV_RANK[src.severity] > SEV_RANK[dst.severity]) this.app.incidents.setSeverity(orgId, intoId, src.severity, actor);
    this.app.incidents.addUpdate(orgId, sourceId, actor, 'status', `Merged into ${intoId}`, true);
    this.app.incidents.addUpdate(orgId, intoId, actor, 'note', `Merged incident ${sourceId} ("${src.title}")`, true);
    return this.app.incidents.get(orgId, intoId);
  }

  similar(orgId: string, id: string, limit = 5) {
    const inc = this.app.incidents.get(orgId, id);
    const mine = tokens(inc.title);
    const since = now() - 90 * 86_400_000;
    const out = this.db.all('SELECT * FROM incidents WHERE org_id = ? AND id != ? AND created_at >= ? AND merged_into IS NULL ORDER BY created_at DESC LIMIT 500', orgId, id, since).map((r) => {
      const theirs = tokens(r.title);
      const inter = [...mine].filter((w) => theirs.has(w)).length;
      const union = new Set([...mine, ...theirs]).size || 1;
      let score = inter / union;
      if (inc.serviceId && r.service_id === inc.serviceId) score += 0.3;
      if (inc.monitorId && r.monitor_id === inc.monitorId) score += 0.4;
      const resolution = r.status === 'resolved' ? (this.db.get("SELECT message FROM incident_updates WHERE incident_id = ? AND kind = 'status' ORDER BY ts DESC, rowid DESC LIMIT 1", r.id)?.message ?? null) : null;
      return { id: r.id as string, title: r.title as string, status: r.status as string, severity: r.severity as string, createdAt: r.created_at as number, durationMs: r.resolved_at ? r.resolved_at - r.created_at : null, resolution, hasPostmortem: !!r.postmortem, score: +score.toFixed(2) };
    });
    return out.filter((x) => x.score >= 0.2).sort((a, b) => b.score - a.score).slice(0, limit);
  }

  detail(orgId: string, id: string) {
    const inc = this.app.incidents.getWithTimeline(orgId, id);
    const from = inc.createdAt - 6 * 3_600_000;
    const deploys = this.app.reliability.recentDeployments(orgId, from, inc.createdAt, inc.serviceId);
    const alerts = this.app.signals.listAlerts(orgId, { incidentId: id, limit: 100 }).items;
    return {
      ...inc, tasks: this.tasks(orgId, id), actionItems: this.listActions(orgId, { incidentId: id }), alerts, runbooks: this.runbooksFor(orgId, id), recentDeployments: deploys,
      service: inc.serviceId ? this.app.catalog.getAny(inc.serviceId) : null, upstreamIssues: inc.serviceId ? this.app.catalog.health(orgId, inc.serviceId).upstreamIssues : [],
    };
  }

  timelineCsv(orgId: string, id: string) {
    this.app.incidents.get(orgId, id);
    const rows = (this.app.incidents.timeline(id) as any[]).map((u) => [new Date(u.ts).toISOString(), u.author, u.kind, u.internal ? 'internal' : 'public', u.message]);
    return ['timestamp,author,kind,visibility,message', ...rows.map((r) => r.map(csvCell).join(','))].join('\n') + '\n';
  }

  postmortemMarkdown(orgId: string, id: string) {
    const d = this.detail(orgId, id);
    const iso = (t: number | null) => (t ? new Date(t).toISOString() : '—');
    const dur = (ms: number | null) => (ms === null ? 'ongoing' : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
    const roles = Object.entries(d.roles).map(([k, v]) => `- **${k}**: ${v}`).join('\n') || '_not assigned_';
    const lines = [
      `# Post-mortem: ${d.title}`, '',
      `| | |`, `|---|---|`, `| Incident | \`${d.id}\` |`, `| Severity | ${d.severity} |`, `| Service | ${d.service?.name ?? '—'} |`, `| Started | ${iso(d.createdAt)} |`,
      `| Resolved | ${iso(d.resolvedAt)} |`, `| Duration | ${dur(d.timeToResolveMs)} |`, `| Time to acknowledge | ${dur(d.timeToAckMs)} |`, `| Labels | ${d.labels.join(', ') || '—'} |`, '',
      '## Responders', roles, '',
      '## Timeline', ...(d.updates as any[]).map((u) => `- \`${iso(u.ts)}\` **${u.author}** (${u.kind}${u.internal ? ', internal' : ''}): ${u.message}`), '',
      '## Signals', ...(d.alerts.length ? d.alerts.map((a) => `- [${a.severity}] ${a.title} — ${a.count} event(s), source ${a.source}`) : ['_no alerts attached_']), '',
      '## Recent changes before the incident', ...(d.recentDeployments.length ? d.recentDeployments.map((x: any) => `- ${iso(x.ts)} ${x.service} ${x.version} (${x.environment}) by ${x.actor} — ${x.status}`) : ['_no deployments in the 6 hours before_']), '',
      '## Response checklist', ...(d.tasks.length ? (d.tasks as any[]).map((t) => `- [${t.doneAt ? 'x' : ' '}] ${t.title}`) : ['_none_']), '',
      '## Action items', ...(d.actionItems.length ? d.actionItems.map((a) => `- [${a.doneAt ? 'x' : ' '}] ${a.title}${a.ownerId ? ` (owner ${a.ownerId})` : ''}${a.dueAt ? ` — due ${iso(a.dueAt)}` : ''}`) : ['_none_']), '',
      '## Analysis', d.postmortem?.trim() || '_Not written yet._', '',
    ];
    return lines.join('\n');
  }

  /** Raises severity of unacknowledged incidents after `auto_escalate_min` minutes (per org setting). */
  sweepSeverityBumps() {
    const t = now();
    for (const o of this.db.all('SELECT org_id, auto_escalate_min AS m FROM org_settings WHERE auto_escalate_min > 0')) {
      for (const i of this.db.all("SELECT * FROM incidents WHERE org_id = ? AND status = 'open' AND severity != 'critical'", o.org_id)) {
        if ((i.last_bump_at ?? i.created_at) > t - o.m * 60_000) continue;
        const next: Severity = i.severity === 'minor' ? 'major' : 'critical';
        this.db.run('UPDATE incidents SET last_bump_at = ? WHERE id = ?', t, i.id);
        this.app.incidents.setSeverity(o.org_id, i.id, next, 'system');
        this.app.incidents.addUpdate(o.org_id, i.id, 'system', 'note', `Severity auto-raised to ${next}: not acknowledged within ${o.m} minutes`);
        this.app.bus.emit({ type: 'incident.severity_raised', orgId: o.org_id, data: { incidentId: i.id, severity: next } });
      }
    }
  }
}
