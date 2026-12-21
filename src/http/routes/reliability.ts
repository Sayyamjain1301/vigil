import { z } from 'zod';
import type { Router } from '../route.js';

export function reliabilityRoutes(r: Router) {
  // change tracking
  r.add({ method: 'POST', path: '/orgs/:orgId/deployments', tag: 'Reliability', summary: 'Record a deployment / change event (call from CI). Shown on incidents that follow it.', auth: 'org',
    body: z.object({ service: z.string().min(1).max(100), version: z.string().min(1).max(100), environment: z.string().min(1).max(40).default('production'), url: z.url().nullish(), status: z.enum(['success', 'failed', 'rolled_back']).default('success'), ts: z.number().int().optional(), meta: z.record(z.string(), z.unknown()).optional() }),
    handler: (c) => c.app.reliability.recordDeployment(c.org!.id, c.body, c.actor) });
  r.add({ method: 'GET', path: '/orgs/:orgId/deployments', tag: 'Reliability', summary: 'List deployments', auth: 'org',
    query: z.object({ serviceId: z.string().optional(), environment: z.string().optional(), from: z.coerce.number().optional(), to: z.coerce.number().optional(), limit: z.coerce.number().int().min(1).max(500).default(50) }), handler: (c) => c.app.reliability.listDeployments(c.org!.id, c.query) });
  r.add({ method: 'GET', path: '/orgs/:orgId/dora', tag: 'Reliability', summary: 'DORA metrics: deployment frequency, change failure rate, MTTR, lead time (with elite/high/medium/low ratings)', auth: 'org',
    query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30), serviceId: z.string().optional() }), handler: (c) => c.app.reliability.dora(c.org!.id, c.query.days, c.query.serviceId) });

  // SLOs on any signal
  r.add({ method: 'GET', path: '/orgs/:orgId/event-slos', tag: 'Reliability', summary: 'SLOs fed by good/total event counts (requests, jobs, payments ...)', auth: 'org', handler: (c) => c.app.reliability.listEventSlos(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/event-slos', tag: 'Reliability', summary: 'Create an event SLO; returns a token to push counts with', auth: 'org', role: 'admin',
    body: z.object({ name: z.string().min(1).max(100), target: z.number().gt(0).lt(100), windowDays: z.number().int().min(1).max(90).default(30), serviceId: z.string().nullish() }), handler: (c) => c.app.reliability.createEventSlo(c.org!.id, c.body) });
  r.add({ method: 'GET', path: '/orgs/:orgId/event-slos/:id', tag: 'Reliability', summary: 'Event SLO status and error budget', auth: 'org', handler: (c) => c.app.reliability.eventSloStatus(c.org!.id, c.params.id!) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/event-slos/:id', tag: 'Reliability', summary: 'Delete event SLO', auth: 'org', role: 'admin', handler: (c) => c.app.reliability.deleteEventSlo(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/sli/:token', tag: 'Reliability', summary: 'Push good/total event counts for an SLO', auth: 'public', status: 202, limitPerMin: 6000, body: z.object({ good: z.number().int().min(0), total: z.number().int().min(0) }),
    handler: (c) => c.app.reliability.recordEvents(c.params.token!, c.body.good, c.body.total) });
  r.add({ method: 'PUT', path: '/orgs/:orgId/slos/:id/burn-alerts', tag: 'Reliability', summary: 'Turn multi-window burn-rate paging on or off for a monitor SLO', auth: 'org', role: 'admin', body: z.object({ enabled: z.boolean() }),
    handler: (c) => c.app.reliability.setBurnAlerts(c.org!.id, c.params.id!, c.body.enabled) });

  // per-service reliability
  r.add({ method: 'GET', path: '/orgs/:orgId/services/:id/scorecard', tag: 'Reliability', summary: 'Service scorecard: incidents, MTTA/MTTR, DORA, error budget, operational-readiness grade', auth: 'org',
    query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), handler: (c) => c.app.reliability.scorecard(c.org!.id, c.params.id!, c.query.days) });
  r.add({ method: 'GET', path: '/orgs/:orgId/services/:id/error-budget', tag: 'Reliability', summary: 'Error-budget policy: is this service in a release freeze?', auth: 'org', handler: (c) => c.app.reliability.freezeStatus(c.org!.id, c.params.id!) });

  r.add({ method: 'GET', path: '/orgs/:orgId/reports/ops', tag: 'Reports', summary: 'Operations review: incidents, alert noise, DORA, on-call load, action items', auth: 'org',
    query: z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }), handler: (c) => c.app.reliability.opsReport(c.org!.id, c.query.days) });
  r.add({ method: 'GET', path: '/orgs/:orgId/reports/ops.md', tag: 'Reports', summary: 'Operations review as Markdown', auth: 'org', raw: true, query: z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }),
    handler: (c) => { c.reply.header('content-type', 'text/markdown; charset=utf-8').send(c.app.reliability.opsReportMarkdown(c.org!.id, c.query.days)); } });
}
