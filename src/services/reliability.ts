import type { App } from '../app.js';
import { badRequest, notFound } from '../errors.js';
import { DAY, newId, now, parseJson, randomKey, sha256 } from '../util.js';

const HOUR = 3_600_000;
const BUCKET = 300_000; // 5-minute buckets for event SLIs

const median = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

/** Change tracking, SLOs on any signal, burn-rate paging, DORA metrics and per-service scorecards. */
export class ReliabilityService {
  private lastBurn = 0;
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  // ---- deployments / change events ---------------------------------------------------------------
  recordDeployment(orgId: string, i: { service: string; version: string; environment?: string; url?: string | null; status?: 'success' | 'failed' | 'rolled_back'; ts?: number; meta?: Record<string, unknown> }, actor: string) {
    const svc = this.app.catalog.byName(orgId, i.service);
    const id = newId('dep');
    this.db.run('INSERT INTO deployments (id,org_id,service_id,service,version,environment,url,actor,ts,status,meta) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      id, orgId, svc?.id ?? null, i.service, i.version, i.environment ?? 'production', i.url ?? null, actor, i.ts ?? now(), i.status ?? 'success', JSON.stringify(i.meta ?? {}));
    const dep = this.toDeployment(this.db.get('SELECT * FROM deployments WHERE id = ?', id)!);
    this.app.bus.emit({ type: 'deployment.recorded', orgId, data: { ...dep } });
    return dep;
  }
  private toDeployment(r: any) {
    return { id: r.id as string, serviceId: r.service_id as string | null, service: r.service as string, version: r.version as string, environment: r.environment as string, url: r.url as string | null, actor: r.actor as string, ts: r.ts as number, status: r.status as string, meta: parseJson<Record<string, unknown>>(r.meta, {}) };
  }
  listDeployments(orgId: string, f: { serviceId?: string; environment?: string; from?: number; to?: number; limit: number }) {
    const where = ['org_id = ?']; const p: unknown[] = [orgId];
    if (f.serviceId) (where.push('service_id = ?'), p.push(f.serviceId));
    if (f.environment) (where.push('environment = ?'), p.push(f.environment));
    if (f.from) (where.push('ts >= ?'), p.push(f.from));
    if (f.to) (where.push('ts <= ?'), p.push(f.to));
    return this.db.all(`SELECT * FROM deployments WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT ?`, ...p, f.limit).map((r) => this.toDeployment(r));
  }
  recentDeployments(orgId: string, from: number, to: number, serviceId?: string | null) {
    const rows = serviceId
      ? this.db.all('SELECT * FROM deployments WHERE org_id = ? AND ts >= ? AND ts <= ? AND (service_id = ? OR service_id IS NULL) ORDER BY ts DESC LIMIT 10', orgId, from, to, serviceId)
      : this.db.all('SELECT * FROM deployments WHERE org_id = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 10', orgId, from, to);
    return rows.map((r) => this.toDeployment(r));
  }

  // ---- DORA ----------------------------------------------------------------------------------------
  dora(orgId: string, days = 30, serviceId?: string) {
    const since = now() - days * DAY;
    const sw = serviceId ? 'AND service_id = ?' : '';
    const sp = serviceId ? [serviceId] : [];
    const prod = this.db.all(`SELECT * FROM deployments WHERE org_id = ? AND environment = 'production' AND ts >= ? ${sw} ORDER BY ts`, orgId, since, ...sp);
    const incidents = this.db.all(`SELECT * FROM incidents WHERE org_id = ? AND created_at >= ? AND merged_into IS NULL ${sw}`, orgId, since, ...sp);
    const failedDeploys = prod.filter((d) => d.status !== 'success' || incidents.some((i) => i.severity !== 'minor' && i.created_at >= d.ts && i.created_at <= d.ts + HOUR && (!d.service_id || !i.service_id || i.service_id === d.service_id))).length;
    const perDay = prod.length / days;
    const cfr = prod.length ? (failedDeploys / prod.length) * 100 : null;
    const resolved = incidents.filter((i) => i.resolved_at).map((i) => i.resolved_at - i.created_at);
    const mttr = resolved.length ? resolved.reduce((a, b) => a + b, 0) / resolved.length : null;
    const lead = median(prod.map((d) => { const c = Number(parseJson<any>(d.meta, {}).committedAt); return Number.isFinite(c) && c > 0 ? d.ts - c : NaN; }).filter((x) => Number.isFinite(x)));
    const rate = (v: number | null, bands: number[], lowerBetter: boolean) => {
      if (v === null) return 'n/a';
      const names = ['elite', 'high', 'medium', 'low'];
      const idx = bands.findIndex((b) => (lowerBetter ? v <= b : v >= b));
      return names[idx === -1 ? 3 : idx];
    };
    return {
      windowDays: days, serviceId: serviceId ?? null, deployments: prod.length,
      deploymentFrequency: { perDay: +perDay.toFixed(3), rating: rate(perDay, [1, 1 / 7, 1 / 30], false) },
      changeFailureRate: { pct: cfr === null ? null : +cfr.toFixed(1), failedDeployments: failedDeploys, rating: rate(cfr, [15, 30, 45], true) },
      meanTimeToRestoreMs: { value: mttr === null ? null : Math.round(mttr), incidents: resolved.length, rating: rate(mttr, [HOUR, DAY, 7 * DAY], true) },
      leadTimeForChangesMs: { median: lead === null ? null : Math.round(lead), rating: rate(lead, [DAY, 7 * DAY, 30 * DAY], true) },
    };
  }

  // ---- event-based SLOs (any good/total signal: requests, jobs, payments ...) -------------------------
  createEventSlo(orgId: string, i: { name: string; target: number; windowDays: number; serviceId?: string | null }) {
    if (i.target <= 0 || i.target >= 100) throw badRequest('target must be between 0 and 100 (exclusive)');
    if (i.serviceId) this.app.catalog.get(orgId, i.serviceId);
    const token = `vgs_${randomKey(20)}`;
    const id = newId('esl');
    this.db.run('INSERT INTO event_slos (id,org_id,service_id,name,target,window_days,token_hash,created_at) VALUES (?,?,?,?,?,?,?,?)', id, orgId, i.serviceId ?? null, i.name, i.target, i.windowDays, sha256(token), now());
    return { ...this.eventSloStatus(orgId, id), token, ingestUrl: `${this.app.config.publicUrl}/api/v1/sli/${token}` };
  }
  recordEvents(token: string, good: number, total: number) {
    const s = this.db.get('SELECT id FROM event_slos WHERE token_hash = ?', sha256(token));
    if (!s) throw notFound('SLI source');
    if (good > total) throw badRequest('good cannot exceed total');
    const b = Math.floor(now() / BUCKET);
    this.db.run('INSERT INTO sli_events (slo_id,bucket,good,total) VALUES (?,?,?,?) ON CONFLICT(slo_id,bucket) DO UPDATE SET good = good + excluded.good, total = total + excluded.total', s.id, b, good, total);
    return { ok: true };
  }
  private eventRatio(sloId: string, windowMs: number): { good: number; total: number; pct: number | null } {
    const r = this.db.get('SELECT COALESCE(SUM(good),0) AS g, COALESCE(SUM(total),0) AS t FROM sli_events WHERE slo_id = ? AND bucket >= ?', sloId, Math.floor((now() - windowMs) / BUCKET))!;
    return { good: r.g as number, total: r.t as number, pct: r.t ? +(((r.g as number) / (r.t as number)) * 100).toFixed(4) : null };
  }
  private budgetState(target: number, pct: number | null, burn1h: number | null) {
    const actual = pct ?? 100;
    const budget = 100 - target;
    const consumedPct = budget > 0 ? Math.min(100, Math.max(0, ((100 - actual) / budget) * 100)) : 100;
    return { actualPct: actual, errorBudget: { remainingPct: +(100 - consumedPct).toFixed(2), consumedPct: +consumedPct.toFixed(2) }, burnRate1h: burn1h, state: actual < target ? 'breached' : consumedPct > 75 ? 'at_risk' : 'healthy' };
  }
  eventSloStatus(orgId: string, id: string) {
    const s = this.db.get('SELECT * FROM event_slos WHERE id = ? AND org_id = ?', id, orgId);
    if (!s) throw notFound('Event SLO');
    const w = this.eventRatio(id, s.window_days * DAY);
    const h = this.eventRatio(id, HOUR);
    const burn1h = h.pct === null ? null : +(((100 - h.pct) / (100 - s.target))).toFixed(2);
    return { id: s.id as string, kind: 'events' as const, name: s.name as string, serviceId: s.service_id as string | null, target: s.target as number, windowDays: s.window_days as number, events: { good: w.good, total: w.total }, ...this.budgetState(s.target, w.pct, burn1h) };
  }
  listEventSlos(orgId: string) { return this.db.all('SELECT id FROM event_slos WHERE org_id = ?', orgId).map((r) => this.eventSloStatus(orgId, r.id)); }
  deleteEventSlo(orgId: string, id: string) { if (!this.db.run('DELETE FROM event_slos WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Event SLO'); }

  // ---- burn-rate paging (multi-window, multi-burn-rate) -------------------------------------------------
  setBurnAlerts(orgId: string, sloId: string, enabled: boolean) {
    if (!this.db.run('UPDATE slos SET burn_alerts = ? WHERE id = ? AND org_id = ?', enabled, sloId, orgId).changes) throw notFound('SLO');
    return this.app.analytics.sloStatus(orgId, sloId);
  }
  /** Fast burn (14.4x over 1h and 5m) pages critical; slow burn (6x over 6h and 30m) opens a major incident. */
  sweepBurn() {
    const t = now();
    if (t - this.lastBurn < 60_000) return;
    this.lastBurn = t;
    const check = (orgId: string, key: string, name: string, serviceId: string | null, burn: (windowMs: number) => number | null) => {
      const fast = (burn(HOUR) ?? 0) >= 14.4 && (burn(300_000) ?? 0) >= 14.4;
      const slow = (burn(6 * HOUR) ?? 0) >= 6 && (burn(1_800_000) ?? 0) >= 6;
      for (const [kind, on, severity, label] of [['fast', fast, 'critical', '14.4x'], ['slow', slow && !fast, 'major', '6x']] as const) {
        const dedupeKey = `slo:${key}:${kind}`;
        const open = this.db.get("SELECT id FROM incidents WHERE org_id = ? AND dedupe_key = ? AND status != 'resolved'", orgId, dedupeKey);
        if (on && !open) this.app.incidents.open({ orgId, title: `SLO burn (${kind}): ${name}`, severity, source: 'api', dedupeKey, serviceId, labels: ['slo', `burn:${kind}`], actor: 'system', message: `Error budget is burning at more than ${label} the sustainable rate` });
        else if (!on && open) this.app.incidents.resolve(orgId, open.id, 'system', 'Burn rate back to normal');
      }
    };
    for (const s of this.db.all('SELECT * FROM slos WHERE burn_alerts = 1')) {
      const m = this.app.monitors.getAny(s.monitor_id);
      check(s.org_id, s.id, s.name, s.service_id ?? m?.serviceId ?? null, (w) => { const u = this.app.analytics.uptime(s.monitor_id, t - w).uptimePct; return u === null ? null : (100 - u) / (100 - s.target); });
    }
    for (const s of this.db.all('SELECT * FROM event_slos')) {
      check(s.org_id, s.id, s.name, s.service_id, (w) => { const r = this.eventRatio(s.id, w); return r.pct === null ? null : (100 - r.pct) / (100 - s.target); });
      this.db.run('DELETE FROM sli_events WHERE slo_id = ? AND bucket < ?', s.id, Math.floor((t - s.window_days * DAY) / BUCKET));
    }
  }

  // ---- error-budget policy & scorecards ---------------------------------------------------------------------
  /** A service is "frozen" (ship reliability work only) once any of its SLOs has consumed the configured share of budget. */
  freezeStatus(orgId: string, serviceId: string) {
    const threshold = (this.db.get('SELECT freeze_burn_pct AS p FROM org_settings WHERE org_id = ?', orgId)?.p as number | undefined) ?? 100;
    const reasons: Array<{ slo: string; consumedPct: number }> = [];
    for (const s of this.db.all('SELECT id FROM slos WHERE org_id = ? AND (service_id = ? OR monitor_id IN (SELECT id FROM monitors WHERE service_id = ?))', orgId, serviceId, serviceId)) {
      const st = this.app.analytics.sloStatus(orgId, s.id);
      const consumed = 100 - st.errorBudget.remainingPct;
      if (consumed >= threshold) reasons.push({ slo: st.name, consumedPct: +consumed.toFixed(1) });
    }
    for (const s of this.db.all('SELECT id FROM event_slos WHERE org_id = ? AND service_id = ?', orgId, serviceId)) {
      const st = this.eventSloStatus(orgId, s.id);
      if (st.errorBudget.consumedPct >= threshold) reasons.push({ slo: st.name, consumedPct: st.errorBudget.consumedPct });
    }
    return { frozen: reasons.length > 0, thresholdPct: threshold, reasons };
  }

  scorecard(orgId: string, serviceId: string, days = 30) {
    const svc = this.app.catalog.get(orgId, serviceId);
    const since = now() - days * DAY;
    const inc = this.db.all('SELECT * FROM incidents WHERE org_id = ? AND service_id = ? AND created_at >= ? AND merged_into IS NULL', orgId, serviceId, since);
    const resolved = inc.filter((i) => i.resolved_at);
    const acked = inc.filter((i) => i.acknowledged_at);
    const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
    const mons = this.db.all('SELECT id FROM monitors WHERE service_id = ?', serviceId);
    const ups = mons.map((m) => this.app.analytics.uptime(m.id, since).uptimePct).filter((x): x is number => x !== null);
    const team = svc.teamId ? this.app.catalog.getTeam(orgId, svc.teamId) : null;
    const hasSlo = (this.db.get('SELECT COUNT(*) AS n FROM slos WHERE service_id = ? OR monitor_id IN (SELECT id FROM monitors WHERE service_id = ?)', serviceId, serviceId)!.n as number) + (this.db.get('SELECT COUNT(*) AS n FROM event_slos WHERE service_id = ?', serviceId)!.n as number) > 0;
    const hygiene = {
      hasOwner: !!team, hasRunbook: !!svc.runbookUrl || (this.db.get('SELECT COUNT(*) AS n FROM runbooks WHERE service_id = ?', serviceId)!.n as number) > 0,
      hasOnCallPolicy: !!team?.policyId, hasMonitoring: mons.length > 0, hasSlo, hasRepo: !!svc.repoUrl,
    };
    const passed = Object.values(hygiene).filter(Boolean).length;
    const score = Math.round((passed / Object.keys(hygiene).length) * 100);
    return {
      service: { id: svc.id, name: svc.name, tier: svc.tier }, windowDays: days,
      incidents: { total: inc.length, bySeverity: { critical: inc.filter((i) => i.severity === 'critical').length, major: inc.filter((i) => i.severity === 'major').length, minor: inc.filter((i) => i.severity === 'minor').length },
        mttaMs: avg(acked.map((i) => i.acknowledged_at - i.created_at)), mttrMs: avg(resolved.map((i) => i.resolved_at - i.created_at)) },
      uptimePct: ups.length ? +(ups.reduce((a, b) => a + b, 0) / ups.length).toFixed(3) : null, dora: this.dora(orgId, days, serviceId),
      errorBudget: this.freezeStatus(orgId, serviceId), hygiene, readinessScore: score, grade: score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 55 ? 'C' : 'D',
      openActionItems: this.app.response.listActions(orgId, { open: true }).filter((a) => inc.some((i) => i.id === a.incidentId)).length,
    };
  }

  // ---- ops review report -----------------------------------------------------------------------------------------
  opsReport(orgId: string, days = 7) {
    const since = now() - days * DAY;
    const inc = this.db.all('SELECT * FROM incidents WHERE org_id = ? AND created_at >= ? AND merged_into IS NULL', orgId, since);
    const byService = new Map<string, { name: string; count: number; downtimeMs: number }>();
    for (const i of inc) {
      const key = i.service_id ?? '_none';
      const e = byService.get(key) ?? { name: i.service_id ? this.app.catalog.getAny(i.service_id)?.name ?? 'unknown' : '(no service)', count: 0, downtimeMs: 0 };
      e.count++; e.downtimeMs += (i.resolved_at ?? now()) - i.created_at;
      byService.set(key, e);
    }
    const hours = inc.filter((i) => { const h = new Date(i.created_at).getUTCHours(); return h < 6 || h >= 22; }).length;
    return {
      windowDays: days, generatedAt: now(), incidents: { total: inc.length, open: inc.filter((i) => i.status !== 'resolved').length, critical: inc.filter((i) => i.severity === 'critical').length, offHours: hours },
      topServices: [...byService.values()].sort((a, b) => b.count - a.count).slice(0, 5), signals: this.app.signals.stats(orgId, days), dora: this.dora(orgId, days),
      actionItems: { open: this.app.response.listActions(orgId, { open: true }).length, overdue: this.app.response.listActions(orgId, { overdue: true }).length },
      oncall: this.app.oncall.load(orgId, days), catalog: this.app.catalog.overview(orgId),
    };
  }
  opsReportMarkdown(orgId: string, days = 7) {
    const r = this.opsReport(orgId, days);
    const m = (ms: number | null) => (ms === null ? '—' : `${Math.round(ms / 60_000)}m`);
    return [
      `# Operations review — last ${days} days`, '',
      `- Incidents: **${r.incidents.total}** (${r.incidents.critical} critical, ${r.incidents.open} still open, ${r.incidents.offHours} off-hours)`,
      `- Alerts: ${r.signals.alerts} → ${r.signals.incidents} incidents (**${r.signals.noiseReductionPct}%** noise reduction), ${r.signals.suppressed} suppressed`,
      `- Deploys: ${r.dora.deployments} (${r.dora.deploymentFrequency.rating}), change failure rate ${r.dora.changeFailureRate.pct ?? '—'}% (${r.dora.changeFailureRate.rating}), MTTR ${m(r.dora.meanTimeToRestoreMs.value)} (${r.dora.meanTimeToRestoreMs.rating})`,
      `- Action items: ${r.actionItems.open} open, ${r.actionItems.overdue} overdue`, '',
      '## Noisiest services', ...(r.topServices.length ? r.topServices.map((s) => `- ${s.name}: ${s.count} incident(s), ${m(s.downtimeMs)} total`) : ['_none_']), '',
      '## On-call load', ...(r.oncall.users.length ? r.oncall.users.map((u: any) => `- ${u.name}: ${u.shiftHours}h on call, ${u.pages} page(s), ${u.offHoursPages} off-hours`) : ['_no schedules_']), '',
    ].join('\n');
  }
}
