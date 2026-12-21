import type { App } from '../app.js';
import { badRequest } from '../errors.js';
import { DAY, now } from '../util.js';

/** Portable backup / restore of an organisation's configuration (never credentials or history). */
export class TransferService {
  constructor(private app: App) {}

  export(orgId: string) {
    const a = this.app;
    const monitors = a.monitors.list(orgId, { limit: 10_000 }).items;
    const nameOf = new Map(monitors.map((m) => [m.id, m.name]));
    return {
      version: 1, exportedAt: now(), org: a.accounts.getOrg(orgId).name,
      monitors: monitors.map((m) => ({ name: m.name, type: m.type, target: m.target, config: m.config, intervalS: m.intervalS, timeoutMs: m.timeoutMs, retries: m.retries, severity: m.severity, tags: m.tags, group: m.group, paused: m.paused })),
      channels: a.alerts.listChannels(orgId).map((c) => ({ name: c.name, type: c.type, config: c.config, enabled: c.enabled, isDefault: c.isDefault })),
      statusPages: a.statusPages.list(orgId).map((p) => ({ slug: p.slug, title: p.title, description: p.description, published: p.published,
        components: p.components.map((c) => ({ name: c.name, description: c.description, monitorName: nameOf.get(c.monitorId) })) })),
      slos: a.analytics.listSlos(orgId).map((s) => ({ name: s.name, monitorName: nameOf.get(s.monitorId), target: s.target, windowDays: s.windowDays })),
    };
  }

  async import(orgId: string, data: any) {
    if (data?.version !== 1) throw badRequest('Unsupported export version');
    const a = this.app;
    const summary = { monitors: 0, channels: 0, statusPages: 0, slos: 0, skipped: [] as string[] };
    const idByName = new Map<string, string>();
    for (const m of data.monitors ?? []) {
      try {
        const { monitorBase } = await import('../schemas.js');
        const created = await a.monitors.create(orgId, monitorBase.parse({ ...m, policyId: null }));
        idByName.set(created.name, created.id);
        summary.monitors++;
      } catch (e: any) { summary.skipped.push(`monitor ${m?.name}: ${e.message}`); }
    }
    for (const c of data.channels ?? []) {
      try {
        if (c.config?.secret === '********') delete c.config.secret;
        a.alerts.createChannel(orgId, c);
        summary.channels++;
      } catch (e: any) { summary.skipped.push(`channel ${c?.name}: ${e.message}`); }
    }
    for (const p of data.statusPages ?? []) {
      try {
        const components = (p.components ?? []).filter((c: any) => idByName.has(c.monitorName)).map((c: any) => ({ name: c.name, description: c.description, monitorId: idByName.get(c.monitorName)! }));
        a.statusPages.create(orgId, { slug: p.slug, title: p.title, description: p.description, published: p.published, components });
        summary.statusPages++;
      } catch (e: any) { summary.skipped.push(`status page ${p?.slug}: ${e.message}`); }
    }
    for (const s of data.slos ?? []) {
      try {
        const monitorId = idByName.get(s.monitorName);
        if (!monitorId) throw new Error('monitor not imported');
        a.analytics.createSlo(orgId, { monitorId, name: s.name, target: s.target, windowDays: s.windowDays });
        summary.slos++;
      } catch (e: any) { summary.skipped.push(`slo ${s?.name}: ${e.message}`); }
    }
    return summary;
  }

  resultsCsv(orgId: string, monitorId: string, days: number): string {
    const m = this.app.monitors.get(orgId, monitorId);
    const rows = this.app.db.all('SELECT ts,status,latency_ms,status_code,message FROM check_results WHERE monitor_id = ? AND ts >= ? ORDER BY ts', m.id, now() - days * DAY);
    const esc = (v: unknown) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    return ['timestamp,status,latency_ms,status_code,message', ...rows.map((r) => [new Date(r.ts).toISOString(), r.status, r.latency_ms, r.status_code, r.message].map(esc).join(','))].join('\n') + '\n';
  }
}
