import type { App } from '../app.js';
import { badRequest, notFound } from '../errors.js';
import { DAY, newId, now, percentile } from '../util.js';

export class AnalyticsService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  uptime(monitorId: string, from: number, to = now()) {
    const rows = this.db.all('SELECT status, COUNT(*) AS n FROM check_results WHERE monitor_id = ? AND ts >= ? AND ts <= ? AND maintenance = 0 GROUP BY status', monitorId, from, to);
    const c: Record<string, number> = { up: 0, degraded: 0, down: 0 };
    for (const r of rows) c[r.status] = r.n;
    const total = c.up! + c.degraded! + c.down!;
    return { checks: total, up: c.up!, degraded: c.degraded!, down: c.down!, uptimePct: total ? +(((c.up! + c.degraded!) / total) * 100).toFixed(3) : null };
  }

  latency(monitorId: string, from: number, to = now()) {
    const v = this.db.all("SELECT latency_ms AS l FROM check_results WHERE monitor_id = ? AND ts >= ? AND ts <= ? AND status != 'down' AND latency_ms IS NOT NULL ORDER BY latency_ms", monitorId, from, to).map((r) => r.l as number);
    if (!v.length) return { samples: 0, avg: null, min: null, max: null, p50: null, p90: null, p95: null, p99: null };
    return {
      samples: v.length, avg: Math.round(v.reduce((a, b) => a + b, 0) / v.length), min: v[0]!, max: v[v.length - 1]!,
      p50: percentile(v, 50), p90: percentile(v, 90), p95: percentile(v, 95), p99: percentile(v, 99),
    };
  }

  /** One bucket per UTC day, newest last — drives the 90-day bars on status pages. */
  dailyHistory(monitorId: string, days: number) {
    const end = Math.floor(now() / DAY);
    const start = end - days + 1;
    const rows = this.db.all(
      `SELECT ts / ${DAY} AS d, COUNT(*) AS total, SUM(status != 'down') AS ok FROM check_results WHERE monitor_id = ? AND ts >= ? AND maintenance = 0 GROUP BY d`,
      monitorId, start * DAY,
    );
    const byDay = new Map(rows.map((r) => [r.d as number, r]));
    return Array.from({ length: days }, (_, i) => {
      const d = start + i;
      const r = byDay.get(d);
      return { date: new Date(d * DAY).toISOString().slice(0, 10), checks: r?.total ?? 0, uptimePct: r?.total ? +((r.ok / r.total) * 100).toFixed(2) : null };
    });
  }

  timeseries(monitorId: string, from: number, to: number, buckets: number) {
    const size = Math.max(1000, Math.floor((to - from) / buckets));
    return this.db.all(
      `SELECT (ts - ?) / ? AS b, COUNT(*) AS checks, AVG(latency_ms) AS avgLatency, MAX(latency_ms) AS maxLatency, SUM(status = 'down') AS failures
       FROM check_results WHERE monitor_id = ? AND ts >= ? AND ts <= ? GROUP BY b ORDER BY b`, from, size, monitorId, from, to,
    ).map((r) => ({ ts: from + r.b * size, checks: r.checks, avgLatency: r.avgLatency === null ? null : Math.round(r.avgLatency), maxLatency: r.maxLatency, failures: r.failures }));
  }

  monitorReport(orgId: string, monitorId: string, windowDays: number) {
    const m = this.app.monitors.get(orgId, monitorId);
    const t = now();
    return {
      monitor: { id: m.id, name: m.name, status: m.status },
      windows: { '24h': this.uptime(m.id, t - DAY), '7d': this.uptime(m.id, t - 7 * DAY), '30d': this.uptime(m.id, t - 30 * DAY), [`${windowDays}d`]: this.uptime(m.id, t - windowDays * DAY) },
      latency: this.latency(m.id, t - windowDays * DAY),
    };
  }

  incidentStats(orgId: string, windowDays: number) {
    const from = now() - windowDays * DAY;
    const rows = this.db.all('SELECT severity, status, created_at, acknowledged_at, resolved_at FROM incidents WHERE org_id = ? AND created_at >= ?', orgId, from);
    const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
    const bySeverity: Record<string, number> = { minor: 0, major: 0, critical: 0 };
    for (const r of rows) bySeverity[r.severity] = (bySeverity[r.severity] ?? 0) + 1;
    return {
      windowDays, total: rows.length, open: rows.filter((r) => r.status !== 'resolved').length, bySeverity,
      mttaMs: avg(rows.filter((r) => r.acknowledged_at).map((r) => r.acknowledged_at - r.created_at)),
      mttrMs: avg(rows.filter((r) => r.resolved_at).map((r) => r.resolved_at - r.created_at)),
    };
  }

  overview(orgId: string) {
    const t = now();
    const byStatus: Record<string, number> = {};
    for (const r of this.db.all('SELECT status, COUNT(*) AS n FROM monitors WHERE org_id = ? GROUP BY status', orgId)) byStatus[r.status] = r.n;
    const ids = this.db.all('SELECT id FROM monitors WHERE org_id = ?', orgId).map((r) => r.id as string);
    const ups = ids.map((i) => this.uptime(i, t - DAY).uptimePct).filter((x): x is number => x !== null);
    return {
      monitors: { total: ids.length, byStatus },
      openIncidents: this.app.incidents.openCount(orgId),
      avgUptime24h: ups.length ? +(ups.reduce((a, b) => a + b, 0) / ups.length).toFixed(3) : null,
      activeMaintenance: this.app.monitors.listMaintenance(orgId).filter((w) => w.active).length,
    };
  }

  // ---- SLOs -------------------------------------------------------------------------------
  createSlo(orgId: string, i: { monitorId: string; name: string; target: number; windowDays: number }) {
    this.app.monitors.get(orgId, i.monitorId);
    if (i.target <= 0 || i.target >= 100) throw badRequest('target must be between 0 and 100 (exclusive)');
    const id = newId('slo');
    this.db.run('INSERT INTO slos (id,org_id,monitor_id,name,target,window_days,created_at) VALUES (?,?,?,?,?,?,?)', id, orgId, i.monitorId, i.name, i.target, i.windowDays, now());
    return this.sloStatus(orgId, id);
  }
  listSlos(orgId: string) { return this.db.all('SELECT id FROM slos WHERE org_id = ?', orgId).map((r) => this.sloStatus(orgId, r.id)); }
  deleteSlo(orgId: string, id: string) {
    if (!this.db.run('DELETE FROM slos WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('SLO');
  }
  sloStatus(orgId: string, id: string) {
    const s = this.db.get('SELECT * FROM slos WHERE id = ? AND org_id = ?', id, orgId);
    if (!s) throw notFound('SLO');
    const t = now();
    const windowMs = s.window_days * DAY;
    const u = this.uptime(s.monitor_id, t - windowMs);
    const actual = u.uptimePct ?? 100;
    const budgetMs = ((100 - s.target) / 100) * windowMs;
    const consumedMs = ((100 - actual) / 100) * windowMs;
    const remainingPct = budgetMs ? Math.max(0, +(((budgetMs - consumedMs) / budgetMs) * 100).toFixed(2)) : 0;
    const recent = this.uptime(s.monitor_id, t - 3_600_000).uptimePct;
    const burnRate = recent === null ? null : +(((100 - recent) / 100 / ((100 - s.target) / 100))).toFixed(2);
    return {
      id: s.id, name: s.name, monitorId: s.monitor_id, target: s.target, windowDays: s.window_days, actualPct: actual, checks: u.checks,
      errorBudget: { totalMs: Math.round(budgetMs), consumedMs: Math.round(consumedMs), remainingPct }, burnRate1h: burnRate,
      state: actual < s.target ? 'breached' : remainingPct < 25 ? 'at_risk' : 'healthy',
    };
  }

  // ---- Prometheus exposition ----------------------------------------------------------------
  prometheus(): string {
    const lines: string[] = [];
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    const t = now();
    lines.push('# HELP vigil_monitor_up 1 if the monitor is up or degraded, 0 if down', '# TYPE vigil_monitor_up gauge');
    const mons = this.db.all('SELECT * FROM monitors');
    for (const m of mons) lines.push(`vigil_monitor_up{org="${m.org_id}",monitor="${esc(m.name)}",type="${m.type}"} ${m.status === 'down' ? 0 : 1}`);
    lines.push('# HELP vigil_monitor_latency_ms Latency of the most recent check', '# TYPE vigil_monitor_latency_ms gauge');
    for (const m of mons) {
      const r = this.db.get('SELECT latency_ms FROM check_results WHERE monitor_id = ? ORDER BY ts DESC LIMIT 1', m.id);
      if (r?.latency_ms !== undefined && r.latency_ms !== null) lines.push(`vigil_monitor_latency_ms{org="${m.org_id}",monitor="${esc(m.name)}"} ${r.latency_ms}`);
    }
    lines.push('# HELP vigil_monitor_uptime_ratio_24h Uptime ratio over the last 24 hours', '# TYPE vigil_monitor_uptime_ratio_24h gauge');
    for (const m of mons) {
      const u = this.uptime(m.id, t - DAY).uptimePct;
      if (u !== null) lines.push(`vigil_monitor_uptime_ratio_24h{org="${m.org_id}",monitor="${esc(m.name)}"} ${(u / 100).toFixed(5)}`);
    }
    lines.push('# HELP vigil_incidents_open Currently open incidents', '# TYPE vigil_incidents_open gauge');
    for (const r of this.db.all("SELECT org_id, severity, COUNT(*) AS n FROM incidents WHERE status != 'resolved' GROUP BY org_id, severity"))
      lines.push(`vigil_incidents_open{org="${r.org_id}",severity="${r.severity}"} ${r.n}`);
    lines.push('# HELP vigil_checks_total Total stored check results', '# TYPE vigil_checks_total counter');
    lines.push(`vigil_checks_total ${this.db.get('SELECT COUNT(*) AS n FROM check_results')!.n}`);
    return lines.join('\n') + '\n';
  }
}
