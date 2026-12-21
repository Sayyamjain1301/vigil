import type { App } from '../app.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { assertPublicHost } from '../net-guard.js';
import { dnsConfig, heartbeatConfig, httpConfig, tcpConfig, tlsConfig, type MonitorInput } from '../schemas.js';
import { newId, now, parseJson, randomKey } from '../util.js';
import { z } from 'zod';

export interface Monitor {
  id: string; orgId: string; name: string; type: string; target: string; config: Record<string, any>;
  intervalS: number; timeoutMs: number; retries: number; severity: string; status: string; paused: boolean;
  tags: string[]; group: string | null; policyId: string | null; serviceId: string | null; heartbeatUrl?: string; consecutiveFailures: number;
  lastCheckedAt: number | null; lastStatusChange: number | null; lastMessage: string | null; createdAt: number;
}

const CONFIG_SCHEMAS: Record<string, z.ZodType<any>> = { http: httpConfig, tcp: tcpConfig, dns: dnsConfig, tls: tlsConfig, heartbeat: heartbeatConfig };

export interface MonitorFilter { q?: string; tag?: string; status?: string; type?: string; group?: string; paused?: boolean; limit: number; cursor?: string }

export class MonitorService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  toMonitor(r: any): Monitor {
    return {
      id: r.id, orgId: r.org_id, name: r.name, type: r.type, target: r.target, config: parseJson(r.config, {}),
      intervalS: r.interval_s, timeoutMs: r.timeout_ms, retries: r.retries, severity: r.severity, status: r.status,
      paused: !!r.paused, tags: parseJson(r.tags, []), group: r.group_name, policyId: r.policy_id, serviceId: r.service_id ?? null,
      heartbeatUrl: r.heartbeat_token ? `${this.app.config.publicUrl}/api/v1/heartbeat/${r.heartbeat_token}` : undefined,
      consecutiveFailures: r.consecutive_failures, lastCheckedAt: r.last_checked_at, lastStatusChange: r.last_status_change,
      lastMessage: r.last_message, createdAt: r.created_at,
    };
  }

  private async validate(input: MonitorInput): Promise<MonitorInput> {
    const cfgSchema = CONFIG_SCHEMAS[input.type]!;
    const parsed = cfgSchema.safeParse(input.config ?? {});
    if (!parsed.success) throw badRequest('Invalid monitor config', parsed.error.issues);
    input = { ...input, config: parsed.data };
    if (input.intervalS < this.app.config.minIntervalS) throw badRequest(`intervalS must be at least ${this.app.config.minIntervalS}`);
    const allow = this.app.config.allowPrivateTargets;
    switch (input.type) {
      case 'http': {
        let u: URL;
        try { u = new URL(input.target); } catch { throw badRequest('target must be a valid http(s) URL'); }
        if (!['http:', 'https:'].includes(u.protocol)) throw badRequest('target must be an http(s) URL');
        await assertPublicHost(u.hostname, allow);
        break;
      }
      case 'tcp': if (!/^(\[[^\]]+\]|[^:\s]+):\d{1,5}$/.test(input.target)) throw badRequest('target must be host:port'); break;
      case 'dns': if (!/^[A-Za-z0-9._-]+$/.test(input.target)) throw badRequest('target must be a hostname'); break;
      case 'tls': if (!/^(\[[^\]]+\]|[^:\s]+)(:\d{1,5})?$/.test(input.target)) throw badRequest('target must be host[:port]'); break;
      case 'heartbeat': break;
    }
    return input;
  }

  async create(orgId: string, input: MonitorInput): Promise<Monitor> {
    const count = this.db.get('SELECT COUNT(*) AS n FROM monitors WHERE org_id = ?', orgId)!.n as number;
    if (count >= this.app.config.maxMonitorsPerOrg) throw conflict(`Monitor quota reached (${this.app.config.maxMonitorsPerOrg})`);
    input = await this.validate(input);
    if (input.policyId) this.app.alerts.getPolicy(orgId, input.policyId);
    if (input.serviceId) this.app.catalog.get(orgId, input.serviceId);
    const id = newId('mon');
    this.db.run(
      `INSERT INTO monitors (id,org_id,name,type,target,config,interval_s,timeout_ms,retries,severity,paused,tags,group_name,policy_id,heartbeat_token,created_at,service_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, orgId, input.name, input.type, input.target, JSON.stringify(input.config), input.intervalS, input.timeoutMs, input.retries,
      input.severity, input.paused, JSON.stringify(input.tags), input.group ?? null, input.policyId ?? null,
      input.type === 'heartbeat' ? randomKey(18) : null, now(), input.serviceId ?? null,
    );
    return this.get(orgId, id);
  }

  get(orgId: string, id: string): Monitor {
    const r = this.db.get('SELECT * FROM monitors WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Monitor');
    return this.toMonitor(r);
  }
  getAny(id: string): Monitor | null {
    const r = this.db.get('SELECT * FROM monitors WHERE id = ?', id);
    return r ? this.toMonitor(r) : null;
  }

  list(orgId: string, f: MonitorFilter) {
    const where = ['org_id = ?'];
    const p: unknown[] = [orgId];
    if (f.q) (where.push('(name LIKE ? OR target LIKE ?)'), p.push(`%${f.q}%`, `%${f.q}%`));
    if (f.tag) (where.push('tags LIKE ?'), p.push(`%${JSON.stringify(f.tag)}%`));
    if (f.status) (where.push('status = ?'), p.push(f.status));
    if (f.type) (where.push('type = ?'), p.push(f.type));
    if (f.group) (where.push('group_name = ?'), p.push(f.group));
    if (f.paused !== undefined) (where.push('paused = ?'), p.push(f.paused));
    if (f.cursor) (where.push('id > ?'), p.push(f.cursor));
    const rows = this.db.all(`SELECT * FROM monitors WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`, ...p, f.limit + 1);
    const items = rows.slice(0, f.limit).map((r) => this.toMonitor(r));
    return { items, nextCursor: rows.length > f.limit ? items[items.length - 1]!.id : null };
  }

  async update(orgId: string, id: string, patch: Partial<MonitorInput>): Promise<Monitor> {
    const cur = this.get(orgId, id);
    const merged = await this.validate({
      name: cur.name, type: cur.type as any, target: cur.target, config: cur.config, intervalS: cur.intervalS, timeoutMs: cur.timeoutMs,
      retries: cur.retries, severity: cur.severity as any, tags: cur.tags, group: cur.group, policyId: cur.policyId, serviceId: cur.serviceId, paused: cur.paused,
      ...patch,
    } as MonitorInput);
    if (merged.type !== cur.type) throw badRequest('Monitor type cannot be changed');
    if (merged.policyId) this.app.alerts.getPolicy(orgId, merged.policyId);
    if (merged.serviceId) this.app.catalog.get(orgId, merged.serviceId);
    this.db.run(
      `UPDATE monitors SET name=?,target=?,config=?,interval_s=?,timeout_ms=?,retries=?,severity=?,paused=?,tags=?,group_name=?,policy_id=?,service_id=? WHERE id=? AND org_id=?`,
      merged.name, merged.target, JSON.stringify(merged.config), merged.intervalS, merged.timeoutMs, merged.retries, merged.severity,
      merged.paused, JSON.stringify(merged.tags), merged.group ?? null, merged.policyId ?? null, merged.serviceId ?? null, id, orgId,
    );
    return this.get(orgId, id);
  }

  delete(orgId: string, id: string) {
    if (!this.db.run('DELETE FROM monitors WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Monitor');
  }
  setPaused(orgId: string, ids: string[], paused: boolean) {
    let n = 0;
    for (const id of ids) n += this.db.run('UPDATE monitors SET paused = ? WHERE id = ? AND org_id = ?', paused, id, orgId).changes;
    return n;
  }
  async clone(orgId: string, id: string): Promise<Monitor> {
    const m = this.get(orgId, id);
    return this.create(orgId, {
      name: `${m.name} (copy)`, type: m.type as any, target: m.target, config: m.config, intervalS: m.intervalS, timeoutMs: m.timeoutMs,
      retries: m.retries, severity: m.severity as any, tags: m.tags, group: m.group, policyId: m.policyId, serviceId: m.serviceId, paused: true,
    });
  }
  groups(orgId: string) {
    return this.db.all(
      `SELECT COALESCE(group_name,'(ungrouped)') AS name, COUNT(*) AS total,
        SUM(status='up') AS up, SUM(status='down') AS down, SUM(status='degraded') AS degraded FROM monitors WHERE org_id = ? GROUP BY group_name`, orgId,
    );
  }
  tagCloud(orgId: string) {
    const counts = new Map<string, number>();
    for (const r of this.db.all('SELECT tags FROM monitors WHERE org_id = ?', orgId)) for (const t of parseJson<string[]>(r.tags, [])) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count);
  }

  /** Passive heartbeat ping: push-style monitors for cron jobs and background workers. */
  recordHeartbeat(token: string, status: 'up' | 'down' = 'up', message?: string) {
    const r = this.db.get('SELECT * FROM monitors WHERE heartbeat_token = ?', token);
    if (!r) throw notFound('Heartbeat');
    this.db.run('UPDATE monitors SET heartbeat_last_at = ? WHERE id = ?', now(), r.id);
    if (r.paused) return { ok: true, paused: true };
    void this.app.scheduler.processResult(this.toMonitor(r), { status, latencyMs: 0, message: message ?? 'Heartbeat received' });
    return { ok: true };
  }

  results(orgId: string, id: string, q: { from?: number; to?: number; limit: number }) {
    this.get(orgId, id);
    return this.db.all(
      'SELECT ts, status, latency_ms AS latencyMs, status_code AS statusCode, message, maintenance FROM check_results WHERE monitor_id = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?',
      id, q.from ?? 0, q.to ?? now(), q.limit,
    );
  }
  stateHistory(orgId: string, id: string, limit = 100) {
    this.get(orgId, id);
    return this.db.all('SELECT ts, from_status AS "from", to_status AS "to", message FROM state_changes WHERE monitor_id = ? ORDER BY ts DESC LIMIT ?', id, limit);
  }
  isFlapping(monitorId: string): boolean {
    const since = now() - this.app.config.flapWindowMin * 60_000;
    return (this.db.get('SELECT COUNT(*) AS n FROM state_changes WHERE monitor_id = ? AND ts >= ?', monitorId, since)!.n as number) >= this.app.config.flapThreshold;
  }

  // ---- maintenance windows -----------------------------------------------------------
  createMaintenance(orgId: string, i: { name: string; startsAt: number; endsAt: number; monitorIds: string[] }) {
    if (i.endsAt <= i.startsAt) throw badRequest('endsAt must be after startsAt');
    for (const m of i.monitorIds) this.get(orgId, m);
    const id = newId('mnt');
    this.db.run('INSERT INTO maintenance_windows (id,org_id,name,starts_at,ends_at,monitor_ids,created_at) VALUES (?,?,?,?,?,?,?)',
      id, orgId, i.name, i.startsAt, i.endsAt, JSON.stringify(i.monitorIds), now());
    return this.getMaintenance(orgId, id);
  }
  private toWindow(r: any) {
    return { id: r.id, name: r.name, startsAt: r.starts_at, endsAt: r.ends_at, monitorIds: parseJson<string[]>(r.monitor_ids, []), active: r.starts_at <= now() && now() <= r.ends_at };
  }
  getMaintenance(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM maintenance_windows WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Maintenance window');
    return this.toWindow(r);
  }
  listMaintenance(orgId: string) {
    return this.db.all('SELECT * FROM maintenance_windows WHERE org_id = ? ORDER BY starts_at DESC', orgId).map((r) => this.toWindow(r));
  }
  deleteMaintenance(orgId: string, id: string) {
    if (!this.db.run('DELETE FROM maintenance_windows WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Maintenance window');
  }
  /** An empty monitorIds list means the window applies to every monitor in the organisation. */
  inMaintenance(orgId: string, monitorId: string, at = now()): boolean {
    return this.db.all('SELECT monitor_ids FROM maintenance_windows WHERE org_id = ? AND starts_at <= ? AND ends_at >= ?', orgId, at, at)
      .some((w) => { const ids = parseJson<string[]>(w.monitor_ids, []); return ids.length === 0 || ids.includes(monitorId); });
  }
}
