import { z } from 'zod';
import { monitorBase } from '../../schemas.js';
import { DAY, now } from '../../util.js';
import { boolQ, type Router } from '../route.js';

const range = z.object({ from: z.coerce.number().optional(), to: z.coerce.number().optional(), limit: z.coerce.number().int().min(1).max(5000).default(200) });

export function monitorRoutes(r: Router) {
  r.add({ method: 'GET', path: '/orgs/:orgId/monitors', tag: 'Monitors', summary: 'List monitors (search, tag, status, type, group filters, cursor pagination)', auth: 'org',
    query: z.object({ q: z.string().optional(), tag: z.string().optional(), status: z.string().optional(), type: z.string().optional(), group: z.string().optional(), paused: boolQ.optional(), limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().optional() }),
    handler: (c) => c.app.monitors.list(c.org!.id, c.query) });

  r.add({ method: 'POST', path: '/orgs/:orgId/monitors', tag: 'Monitors', summary: 'Create a monitor (http, tcp, dns, tls, heartbeat)', auth: 'org', body: monitorBase,
    handler: async (c) => { const m = await c.app.monitors.create(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'monitor.create', 'monitor', m.id, { name: m.name, type: m.type }); return m; } });

  r.add({ method: 'GET', path: '/orgs/:orgId/monitors/:id', tag: 'Monitors', summary: 'Get monitor', auth: 'org', handler: (c) => c.app.monitors.get(c.org!.id, c.params.id!) });

  r.add({ method: 'PATCH', path: '/orgs/:orgId/monitors/:id', tag: 'Monitors', summary: 'Update monitor', auth: 'org', body: monitorBase.partial(),
    handler: async (c) => {
      const raw = (c.req.body ?? {}) as Record<string, unknown>;
      const patch = Object.fromEntries(Object.entries(c.body as Record<string, unknown>).filter(([k]) => k in raw));
      const m = await c.app.monitors.update(c.org!.id, c.params.id!, patch as any);
      c.app.audit.record(c.org!.id, c.actor, 'monitor.update', 'monitor', m.id, { fields: Object.keys(patch) });
      return m;
    } });

  r.add({ method: 'DELETE', path: '/orgs/:orgId/monitors/:id', tag: 'Monitors', summary: 'Delete monitor and its history', auth: 'org',
    handler: (c) => { c.app.monitors.delete(c.org!.id, c.params.id!); c.app.audit.record(c.org!.id, c.actor, 'monitor.delete', 'monitor', c.params.id); } });

  r.add({ method: 'POST', path: '/orgs/:orgId/monitors/:id/pause', tag: 'Monitors', summary: 'Pause checks', auth: 'org', status: 200,
    handler: (c) => ({ updated: c.app.monitors.setPaused(c.org!.id, [c.params.id!], true) }) });
  r.add({ method: 'POST', path: '/orgs/:orgId/monitors/:id/resume', tag: 'Monitors', summary: 'Resume checks', auth: 'org', status: 200,
    handler: (c) => ({ updated: c.app.monitors.setPaused(c.org!.id, [c.params.id!], false) }) });
  r.add({ method: 'POST', path: '/orgs/:orgId/monitors/bulk', tag: 'Monitors', summary: 'Bulk pause / resume / delete', auth: 'org', status: 200,
    body: z.object({ action: z.enum(['pause', 'resume', 'delete']), ids: z.array(z.string()).min(1).max(200) }),
    handler: (c) => {
      const { action, ids } = c.body;
      let n = 0;
      if (action === 'delete') for (const id of ids) { try { c.app.monitors.delete(c.org!.id, id); n++; } catch { /* skip unknown ids */ } }
      else n = c.app.monitors.setPaused(c.org!.id, ids, action === 'pause');
      c.app.audit.record(c.org!.id, c.actor, `monitor.bulk_${action}`, 'monitor', null, { count: n });
      return { affected: n };
    } });
  r.add({ method: 'POST', path: '/orgs/:orgId/monitors/:id/clone', tag: 'Monitors', summary: 'Clone a monitor (created paused)', auth: 'org',
    handler: (c) => c.app.monitors.clone(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/monitors/:id/check', tag: 'Monitors', summary: 'Run a check immediately', auth: 'org', status: 200,
    handler: (c) => c.app.scheduler.checkNow(c.org!.id, c.params.id!) });

  r.add({ method: 'GET', path: '/orgs/:orgId/monitors/:id/results', tag: 'Monitors', summary: 'Raw check results', auth: 'org', query: range,
    handler: (c) => c.app.monitors.results(c.org!.id, c.params.id!, c.query) });
  r.add({ method: 'GET', path: '/orgs/:orgId/monitors/:id/state-history', tag: 'Monitors', summary: 'Status transitions', auth: 'org',
    handler: (c) => c.app.monitors.stateHistory(c.org!.id, c.params.id!) });
  r.add({ method: 'GET', path: '/orgs/:orgId/monitors/:id/report', tag: 'Analytics', summary: 'Uptime windows and latency percentiles', auth: 'org',
    query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }),
    handler: (c) => c.app.analytics.monitorReport(c.org!.id, c.params.id!, c.query.days) });
  r.add({ method: 'GET', path: '/orgs/:orgId/monitors/:id/timeseries', tag: 'Analytics', summary: 'Bucketed latency / failure time series', auth: 'org',
    query: z.object({ from: z.coerce.number().default(() => now() - DAY), to: z.coerce.number().default(() => now()), buckets: z.coerce.number().int().min(1).max(500).default(48) }),
    handler: (c) => { c.app.monitors.get(c.org!.id, c.params.id!); return c.app.analytics.timeseries(c.params.id!, c.query.from, c.query.to, c.query.buckets); } });
  r.add({ method: 'GET', path: '/orgs/:orgId/monitors/:id/history', tag: 'Analytics', summary: 'Daily uptime buckets', auth: 'org',
    query: z.object({ days: z.coerce.number().int().min(1).max(365).default(90) }),
    handler: (c) => { c.app.monitors.get(c.org!.id, c.params.id!); return c.app.analytics.dailyHistory(c.params.id!, c.query.days); } });
  r.add({ method: 'GET', path: '/orgs/:orgId/monitors/:id/export.csv', tag: 'Analytics', summary: 'Export check results as CSV', auth: 'org', raw: true,
    query: z.object({ days: z.coerce.number().int().min(1).max(365).default(7) }),
    handler: (c) => c.reply.header('content-type', 'text/csv').header('content-disposition', `attachment; filename="${c.params.id}.csv"`).send(c.app.transfer.resultsCsv(c.org!.id, c.params.id!, c.query.days)) });

  r.add({ method: 'GET', path: '/orgs/:orgId/groups', tag: 'Monitors', summary: 'Monitor groups with health counts', auth: 'org', handler: (c) => c.app.monitors.groups(c.org!.id) });
  r.add({ method: 'GET', path: '/orgs/:orgId/tags', tag: 'Monitors', summary: 'Tag cloud', auth: 'org', handler: (c) => c.app.monitors.tagCloud(c.org!.id) });

  // maintenance ----------------------------------------------------------------------------------
  const win = z.object({ name: z.string().min(1).max(120), startsAt: z.number().int(), endsAt: z.number().int(), monitorIds: z.array(z.string()).default([]) });
  r.add({ method: 'GET', path: '/orgs/:orgId/maintenance', tag: 'Maintenance', summary: 'List maintenance windows', auth: 'org', handler: (c) => c.app.monitors.listMaintenance(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/maintenance', tag: 'Maintenance', summary: 'Schedule a maintenance window (suppresses alerts and uptime impact)', auth: 'org', role: 'admin', body: win,
    handler: (c) => { const w = c.app.monitors.createMaintenance(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'maintenance.create', 'maintenance', w.id); return w; } });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/maintenance/:id', tag: 'Maintenance', summary: 'Cancel a maintenance window', auth: 'org', role: 'admin',
    handler: (c) => c.app.monitors.deleteMaintenance(c.org!.id, c.params.id!) });
}
