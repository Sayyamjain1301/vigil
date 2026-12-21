import type { App } from '../app.js';
import { badRequest, notFound } from '../errors.js';
import { newId, now, parseJson } from '../util.js';

export type Severity = 'minor' | 'major' | 'critical';
export const SEV_RANK: Record<Severity, number> = { minor: 1, major: 2, critical: 3 };

export class IncidentService {
  constructor(private app: App) {
    app.bus.on((e) => {
      if (e.type === 'monitor.down') this.onMonitorDown(e.orgId, e.data as any);
      else if (e.type === 'monitor.recovered') this.onMonitorRecovered(e.orgId, e.data as any);
    });
  }
  private get db() { return this.app.db; }

  private toIncident(r: any) {
    return {
      id: r.id, orgId: r.org_id, monitorId: r.monitor_id, title: r.title, severity: r.severity as Severity, status: r.status as string,
      source: r.source as string, dedupeKey: r.dedupe_key, eventCount: r.event_count, assigneeId: r.assignee_id, public: !!r.public,
      createdAt: r.created_at, acknowledgedAt: r.acknowledged_at, resolvedAt: r.resolved_at, postmortem: r.postmortem,
      serviceId: (r.service_id ?? null) as string | null, policyId: (r.policy_id ?? null) as string | null, labels: parseJson<string[]>(r.labels, []),
      roles: parseJson<Record<string, string>>(r.roles, {}), conferenceUrl: (r.conference_url ?? null) as string | null,
      publicState: (r.public_state ?? 'investigating') as string, mergedInto: (r.merged_into ?? null) as string | null,
      timeToAckMs: r.acknowledged_at ? r.acknowledged_at - r.created_at : null,
      timeToResolveMs: r.resolved_at ? r.resolved_at - r.created_at : null,
    };
  }

  private onMonitorDown(orgId: string, d: { monitorId: string; name: string; message: string }) {
    const m = this.app.monitors.getAny(d.monitorId);
    if (!m) return;
    this.open({ orgId, monitorId: m.id, serviceId: m.serviceId, title: `${m.name} is down`, severity: m.severity as Severity, source: 'auto', message: d.message, actor: 'system' });
  }
  private onMonitorRecovered(orgId: string, d: { monitorId: string; message: string }) {
    for (const r of this.db.all("SELECT id FROM incidents WHERE org_id = ? AND monitor_id = ? AND source = 'auto' AND status != 'resolved'", orgId, d.monitorId)) {
      this.resolve(orgId, r.id, 'system', `Monitor recovered automatically: ${d.message}`);
    }
  }

  /** Opens an incident, or folds the event into an already-open one sharing a dedupe key / monitor. */
  open(i: { orgId: string; monitorId?: string | null; title: string; severity: Severity; source: 'auto' | 'manual' | 'api'; message?: string; dedupeKey?: string | null; actor: string; public?: boolean;
    serviceId?: string | null; labels?: string[]; policyId?: string | null }) {
    const existing = i.dedupeKey
      ? this.db.get("SELECT * FROM incidents WHERE org_id = ? AND dedupe_key = ? AND status != 'resolved'", i.orgId, i.dedupeKey)
      : i.monitorId && i.source === 'auto'
        ? this.db.get("SELECT * FROM incidents WHERE org_id = ? AND monitor_id = ? AND source = 'auto' AND status != 'resolved'", i.orgId, i.monitorId)
        : undefined;
    if (existing) {
      this.db.run('UPDATE incidents SET event_count = event_count + 1 WHERE id = ?', existing.id);
      this.addUpdate(i.orgId, existing.id, i.actor, 'note', `Duplicate event: ${i.message ?? i.title}`);
      if (SEV_RANK[i.severity] > SEV_RANK[existing.severity as Severity]) this.setSeverity(i.orgId, existing.id, i.severity, 'system');
      return { incident: this.get(i.orgId, existing.id), deduped: true };
    }
    const id = newId('inc');
    this.db.run(
      'INSERT INTO incidents (id,org_id,monitor_id,title,severity,status,source,dedupe_key,public,created_at,service_id,labels,policy_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, i.orgId, i.monitorId ?? null, i.title, i.severity, 'open', i.source, i.dedupeKey ?? null, i.public ?? true, now(),
      i.serviceId ?? null, JSON.stringify(i.labels ?? []), i.policyId ?? null,
    );
    this.addUpdate(i.orgId, id, i.actor, 'status', i.message ?? 'Incident opened');
    this.app.response.afterOpen(i.orgId, id);
    const incident = this.get(i.orgId, id);
    this.app.bus.emit({ type: 'incident.opened', orgId: i.orgId, data: { incidentId: id, title: incident.title, severity: incident.severity, monitorId: incident.monitorId } });
    return { incident, deduped: false };
  }

  get(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM incidents WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Incident');
    return this.toIncident(r);
  }
  getWithTimeline(orgId: string, id: string) {
    return { ...this.get(orgId, id), updates: this.timeline(id) };
  }
  timeline(id: string) {
    return this.db.all('SELECT id, ts, author, kind, message, internal FROM incident_updates WHERE incident_id = ? ORDER BY ts, rowid', id);
  }
  list(orgId: string, f: { status?: string; severity?: string; monitorId?: string; assigneeId?: string; serviceId?: string; label?: string; q?: string; from?: number; limit: number; cursor?: string }) {
    const where = ['org_id = ?'];
    const p: unknown[] = [orgId];
    if (f.status === 'active') where.push("status != 'resolved'");
    else if (f.status) (where.push('status = ?'), p.push(f.status));
    if (f.severity) (where.push('severity = ?'), p.push(f.severity));
    if (f.monitorId) (where.push('monitor_id = ?'), p.push(f.monitorId));
    if (f.assigneeId) (where.push('assignee_id = ?'), p.push(f.assigneeId));
    if (f.serviceId) (where.push('service_id = ?'), p.push(f.serviceId));
    if (f.label) (where.push('labels LIKE ?'), p.push(`%${JSON.stringify(f.label)}%`));
    if (f.q) (where.push('title LIKE ?'), p.push(`%${f.q}%`));
    if (f.from) (where.push('created_at >= ?'), p.push(f.from));
    if (f.cursor) (where.push('created_at < ?'), p.push(Number(f.cursor)));
    const rows = this.db.all(`SELECT * FROM incidents WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`, ...p, f.limit + 1);
    const items = rows.slice(0, f.limit).map((r) => this.toIncident(r));
    return { items, nextCursor: rows.length > f.limit ? String(items[items.length - 1]!.createdAt) : null };
  }

  addUpdate(orgId: string, incidentId: string, author: string, kind: 'status' | 'note' | 'alert', message: string, internal = false) {
    this.get(orgId, incidentId);
    const id = newId('upd');
    this.db.run('INSERT INTO incident_updates (id,incident_id,ts,author,kind,message,internal) VALUES (?,?,?,?,?,?,?)', id, incidentId, now(), author, kind, message, internal);
    if (kind !== 'alert' && !internal) this.app.bus.emit({ type: 'incident.updated', orgId, data: { incidentId, kind, message } });
    return { id };
  }

  acknowledge(orgId: string, id: string, actor: string) {
    const inc = this.get(orgId, id);
    if (inc.status === 'resolved') throw badRequest('Incident is already resolved');
    if (inc.status === 'acknowledged') return inc;
    this.db.run("UPDATE incidents SET status = 'acknowledged', acknowledged_at = ?, assignee_id = COALESCE(assignee_id, ?) WHERE id = ?", now(), actor.startsWith('usr_') ? actor : null, id);
    this.addUpdate(orgId, id, actor, 'status', 'Incident acknowledged');
    this.app.bus.emit({ type: 'incident.acknowledged', orgId, data: { incidentId: id, by: actor } });
    return this.get(orgId, id);
  }
  resolve(orgId: string, id: string, actor: string, message?: string) {
    const inc = this.get(orgId, id);
    if (inc.status === 'resolved') return inc;
    this.db.run("UPDATE incidents SET status = 'resolved', resolved_at = ?, public_state = 'resolved' WHERE id = ?", now(), id);
    this.addUpdate(orgId, id, actor, 'status', message ?? 'Incident resolved');
    this.app.bus.emit({ type: 'incident.resolved', orgId, data: { incidentId: id, by: actor, title: inc.title, monitorId: inc.monitorId } });
    return this.get(orgId, id);
  }
  reopen(orgId: string, id: string, actor: string) {
    const inc = this.get(orgId, id);
    if (inc.status !== 'resolved') throw badRequest('Only resolved incidents can be reopened');
    this.db.run("UPDATE incidents SET status = 'open', resolved_at = NULL, public_state = 'investigating' WHERE id = ?", id);
    this.addUpdate(orgId, id, actor, 'status', 'Incident reopened');
    this.app.bus.emit({ type: 'incident.opened', orgId, data: { incidentId: id, title: inc.title, severity: inc.severity, monitorId: inc.monitorId, reopened: true } });
    return this.get(orgId, id);
  }
  assign(orgId: string, id: string, userId: string | null, actor: string) {
    this.get(orgId, id);
    if (userId && !this.app.accounts.roleOf(orgId, userId)) throw badRequest('Assignee must be a member of the organisation');
    this.db.run('UPDATE incidents SET assignee_id = ? WHERE id = ?', userId, id);
    this.addUpdate(orgId, id, actor, 'note', userId ? `Assigned to ${userId}` : 'Unassigned');
    this.app.bus.emit({ type: 'incident.assigned', orgId, data: { incidentId: id, assigneeId: userId } });
    return this.get(orgId, id);
  }
  setSeverity(orgId: string, id: string, severity: Severity, actor: string) {
    this.get(orgId, id);
    this.db.run('UPDATE incidents SET severity = ? WHERE id = ?', severity, id);
    this.addUpdate(orgId, id, actor, 'note', `Severity changed to ${severity}`);
    this.app.response.autoApply(orgId, id);
    return this.get(orgId, id);
  }
  setPostmortem(orgId: string, id: string, text: string, actor: string) {
    const inc = this.get(orgId, id);
    if (inc.status !== 'resolved') throw badRequest('Post-mortems can only be added to resolved incidents');
    this.db.run('UPDATE incidents SET postmortem = ? WHERE id = ?', text, id);
    this.addUpdate(orgId, id, actor, 'note', 'Post-mortem published');
    return this.get(orgId, id);
  }
  delete(orgId: string, id: string) {
    if (!this.db.run('DELETE FROM incidents WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Incident');
  }
  openCount(orgId: string) {
    return this.db.get("SELECT COUNT(*) AS n FROM incidents WHERE org_id = ? AND status != 'resolved'", orgId)!.n as number;
  }
}
