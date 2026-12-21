import { z } from 'zod';
import type { Router } from '../route.js';

const sev = z.enum(['minor', 'major', 'critical']);

export function incidentRoutes(r: Router) {
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents', tag: 'Incidents', summary: 'List incidents (status=active|open|acknowledged|resolved)', auth: 'org',
    query: z.object({ status: z.string().optional(), severity: sev.optional(), monitorId: z.string().optional(), assigneeId: z.string().optional(), serviceId: z.string().optional(), label: z.string().optional(), q: z.string().optional(), from: z.coerce.number().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().optional() }),
    handler: (c) => c.app.incidents.list(c.org!.id, c.query) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents', tag: 'Incidents', summary: 'Declare a manual incident', auth: 'org',
    body: z.object({ title: z.string().min(1).max(200), severity: sev.default('major'), message: z.string().max(5000).optional(), monitorId: z.string().optional(), serviceId: z.string().optional(), labels: z.array(z.string().min(1).max(50)).max(30).optional(), public: z.boolean().default(true) }),
    handler: (c) => {
      if (c.body.monitorId) c.app.monitors.get(c.org!.id, c.body.monitorId);
      if (c.body.serviceId) c.app.catalog.get(c.org!.id, c.body.serviceId);
      const out = c.app.incidents.open({ orgId: c.org!.id, ...c.body, source: 'manual', actor: c.actor });
      c.app.audit.record(c.org!.id, c.actor, 'incident.declare', 'incident', out.incident.id);
      return out.incident;
    } });
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents/:id', tag: 'Incidents', summary: 'Incident with full timeline', auth: 'org', handler: (c) => c.app.incidents.getWithTimeline(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/acknowledge', tag: 'Incidents', summary: 'Acknowledge (stops escalation)', auth: 'org', status: 200,
    handler: (c) => c.app.incidents.acknowledge(c.org!.id, c.params.id!, c.actor) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/resolve', tag: 'Incidents', summary: 'Resolve', auth: 'org', status: 200, body: z.object({ message: z.string().max(5000).optional() }),
    handler: (c) => c.app.incidents.resolve(c.org!.id, c.params.id!, c.actor, c.body.message) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/reopen', tag: 'Incidents', summary: 'Reopen a resolved incident', auth: 'org', status: 200,
    handler: (c) => c.app.incidents.reopen(c.org!.id, c.params.id!, c.actor) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/updates', tag: 'Incidents', summary: 'Post a timeline update', auth: 'org', body: z.object({ message: z.string().min(1).max(5000) }),
    handler: (c) => c.app.incidents.addUpdate(c.org!.id, c.params.id!, c.actor, 'note', c.body.message) });
  r.add({ method: 'PUT', path: '/orgs/:orgId/incidents/:id/assignee', tag: 'Incidents', summary: 'Assign or unassign', auth: 'org', body: z.object({ userId: z.string().nullable() }),
    handler: (c) => c.app.incidents.assign(c.org!.id, c.params.id!, c.body.userId, c.actor) });
  r.add({ method: 'PUT', path: '/orgs/:orgId/incidents/:id/severity', tag: 'Incidents', summary: 'Change severity', auth: 'org', body: z.object({ severity: sev }),
    handler: (c) => c.app.incidents.setSeverity(c.org!.id, c.params.id!, c.body.severity, c.actor) });
  r.add({ method: 'PUT', path: '/orgs/:orgId/incidents/:id/postmortem', tag: 'Incidents', summary: 'Attach a post-mortem to a resolved incident', auth: 'org', body: z.object({ text: z.string().min(1).max(50_000) }),
    handler: (c) => c.app.incidents.setPostmortem(c.org!.id, c.params.id!, c.body.text, c.actor) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/incidents/:id', tag: 'Incidents', summary: 'Delete an incident', auth: 'org', role: 'admin',
    handler: (c) => { c.app.incidents.delete(c.org!.id, c.params.id!); c.app.audit.record(c.org!.id, c.actor, 'incident.delete', 'incident', c.params.id); } });
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents/:id/alerts', tag: 'Incidents', summary: 'Notification delivery log for an incident', auth: 'org',
    handler: (c) => c.app.alerts.alertLog(c.org!.id, 200, c.params.id) });

  // inbound integration endpoint: any external system can raise / resolve incidents with a write-scoped API key
  r.add({ method: 'POST', path: '/orgs/:orgId/events', tag: 'Integrations', summary: 'Inbound event API (trigger / resolve, with dedupe_key)', auth: 'org', status: 202,
    body: z.object({ action: z.enum(['trigger', 'resolve']), dedupeKey: z.string().min(1).max(200), title: z.string().max(200).optional(), severity: sev.default('major'), message: z.string().max(5000).optional() }),
    handler: (c) => {
      const b = c.body;
      if (b.action === 'trigger') {
        const out = c.app.incidents.open({ orgId: c.org!.id, title: b.title ?? `Event ${b.dedupeKey}`, severity: b.severity, source: 'api', message: b.message, dedupeKey: b.dedupeKey, actor: c.actor });
        return { incidentId: out.incident.id, deduped: out.deduped };
      }
      const row = c.app.db.get("SELECT id FROM incidents WHERE org_id = ? AND dedupe_key = ? AND status != 'resolved'", c.org!.id, b.dedupeKey);
      if (!row) return { resolved: false };
      c.app.incidents.resolve(c.org!.id, row.id, c.actor, b.message);
      return { resolved: true, incidentId: row.id };
    } });
}
