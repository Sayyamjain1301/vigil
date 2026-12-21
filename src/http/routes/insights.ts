import { z } from 'zod';
import { componentSchema } from '../../services/statuspages.js';
import type { Router } from '../route.js';

export function insightRoutes(r: Router) {
  r.add({ method: 'GET', path: '/orgs/:orgId/overview', tag: 'Analytics', summary: 'Dashboard overview', auth: 'org', handler: (c) => c.app.analytics.overview(c.org!.id) });
  r.add({ method: 'GET', path: '/orgs/:orgId/incident-stats', tag: 'Analytics', summary: 'MTTA / MTTR and incident counts', auth: 'org',
    query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), handler: (c) => c.app.analytics.incidentStats(c.org!.id, c.query.days) });

  const slo = z.object({ monitorId: z.string(), name: z.string().min(1).max(100), target: z.number().gt(0).lt(100), windowDays: z.number().int().min(1).max(365).default(30) });
  r.add({ method: 'GET', path: '/orgs/:orgId/slos', tag: 'SLOs', summary: 'SLOs with error-budget status and burn rate', auth: 'org', handler: (c) => c.app.analytics.listSlos(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/slos', tag: 'SLOs', summary: 'Define an SLO', auth: 'org', role: 'admin', body: slo, handler: (c) => c.app.analytics.createSlo(c.org!.id, c.body) });
  r.add({ method: 'GET', path: '/orgs/:orgId/slos/:id', tag: 'SLOs', summary: 'SLO status', auth: 'org', handler: (c) => c.app.analytics.sloStatus(c.org!.id, c.params.id!) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/slos/:id', tag: 'SLOs', summary: 'Delete SLO', auth: 'org', role: 'admin', handler: (c) => c.app.analytics.deleteSlo(c.org!.id, c.params.id!) });

  // status pages
  const page = z.object({ title: z.string().min(1).max(120), slug: z.string().min(2).max(48).optional(), description: z.string().max(500).optional(), components: z.array(componentSchema).max(50).default([]), published: z.boolean().default(true) });
  r.add({ method: 'GET', path: '/orgs/:orgId/status-pages', tag: 'Status pages', summary: 'List status pages', auth: 'org', handler: (c) => c.app.statusPages.list(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/status-pages', tag: 'Status pages', summary: 'Create a public status page', auth: 'org', role: 'admin', body: page,
    handler: (c) => { const p = c.app.statusPages.create(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'statuspage.create', 'status_page', p.id); return p; } });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/status-pages/:id', tag: 'Status pages', summary: 'Update status page', auth: 'org', role: 'admin', body: page.omit({ slug: true }).partial(),
    handler: (c) => {
      const raw = (c.req.body ?? {}) as Record<string, unknown>;
      return c.app.statusPages.update(c.org!.id, c.params.id!, Object.fromEntries(Object.entries(c.body as Record<string, unknown>).filter(([k]) => k in raw)));
    } });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/status-pages/:id', tag: 'Status pages', summary: 'Delete status page', auth: 'org', role: 'admin', handler: (c) => c.app.statusPages.delete(c.org!.id, c.params.id!) });
  r.add({ method: 'GET', path: '/orgs/:orgId/status-pages/:id/subscribers', tag: 'Status pages', summary: 'List subscribers', auth: 'org', role: 'admin', handler: (c) => c.app.statusPages.listSubscribers(c.org!.id, c.params.id!) });

  // backup / restore
  r.add({ method: 'GET', path: '/orgs/:orgId/export', tag: 'Backup', summary: 'Export configuration as JSON', auth: 'org', role: 'admin', handler: (c) => c.app.transfer.export(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/import', tag: 'Backup', summary: 'Import configuration (additive)', auth: 'org', role: 'admin', status: 200, body: z.object({ version: z.literal(1) }).passthrough(),
    handler: async (c) => { const s = await c.app.transfer.import(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'config.import', 'org', c.org!.id, { monitors: s.monitors, channels: s.channels }); return s; } });
}
