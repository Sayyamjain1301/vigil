import { z } from 'zod';
import { matcherList } from '../../matchers.js';
import type { Router } from '../route.js';

const sev = z.enum(['minor', 'major', 'critical']);

export function responseRoutes(r: Router) {
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents/:id/detail', tag: 'Response', summary: 'Everything about an incident: timeline, alerts, checklist, action items, runbooks, recent deploys, upstream suspects', auth: 'org', handler: (c) => c.app.response.detail(c.org!.id, c.params.id!) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/incidents/:id', tag: 'Response', summary: 'Edit labels, roles (commander, comms, scribe), war-room link, public state or title', auth: 'org',
    body: z.object({ labels: z.array(z.string().min(1).max(50)).max(30).optional(), roles: z.record(z.string(), z.string().nullable()).optional(), conferenceUrl: z.url().nullable().optional(),
      publicState: z.enum(['investigating', 'identified', 'monitoring', 'resolved']).optional(), title: z.string().min(1).max(300).optional(), public: z.boolean().optional() }),
    handler: (c) => c.app.response.patch(c.org!.id, c.params.id!, c.body, c.actor) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/merge', tag: 'Response', summary: 'Merge this incident into another (timeline, alerts, tasks move across)', auth: 'org', status: 200, body: z.object({ intoId: z.string() }),
    handler: (c) => { const out = c.app.response.merge(c.org!.id, c.params.id!, c.body.intoId, c.actor); c.app.audit.record(c.org!.id, c.actor, 'incident.merge', 'incident', c.params.id, { into: c.body.intoId }); return out; } });
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents/:id/similar', tag: 'Response', summary: 'Past incidents that look like this one, with how they were resolved', auth: 'org', handler: (c) => c.app.response.similar(c.org!.id, c.params.id!) });
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents/:id/postmortem.md', tag: 'Response', summary: 'Generate a post-mortem document in Markdown', auth: 'org', raw: true,
    handler: (c) => { c.reply.header('content-type', 'text/markdown; charset=utf-8').send(c.app.response.postmortemMarkdown(c.org!.id, c.params.id!)); } });
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents/:id/timeline.csv', tag: 'Response', summary: 'Export the incident timeline as CSV', auth: 'org', raw: true,
    handler: (c) => { c.reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${c.params.id}-timeline.csv"`).send(c.app.response.timelineCsv(c.org!.id, c.params.id!)); } });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/internal-notes', tag: 'Response', summary: 'Post a note visible only to responders (never on the status page)', auth: 'org', body: z.object({ message: z.string().min(1).max(5000) }),
    handler: (c) => c.app.incidents.addUpdate(c.org!.id, c.params.id!, c.actor, 'note', c.body.message, true) });

  // checklist
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents/:id/tasks', tag: 'Response', summary: 'Response checklist', auth: 'org', handler: (c) => c.app.response.tasks(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/tasks', tag: 'Response', summary: 'Add a checklist item', auth: 'org', body: z.object({ title: z.string().min(1).max(300) }), handler: (c) => c.app.response.addTask(c.org!.id, c.params.id!, c.body.title) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/incidents/:id/tasks/:taskId', tag: 'Response', summary: 'Tick or untick a checklist item', auth: 'org', body: z.object({ done: z.boolean() }), handler: (c) => c.app.response.setTaskDone(c.org!.id, c.params.id!, c.params.taskId!, c.body.done, c.actor) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/playbook', tag: 'Response', summary: 'Apply a playbook (adds its steps to the checklist)', auth: 'org', status: 200, body: z.object({ playbookId: z.string() }), handler: (c) => c.app.response.applyPlaybook(c.org!.id, c.params.id!, c.body.playbookId) });
  r.add({ method: 'GET', path: '/orgs/:orgId/playbooks', tag: 'Response', summary: 'List playbooks', auth: 'org', handler: (c) => c.app.response.listPlaybooks(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/playbooks', tag: 'Response', summary: 'Create a playbook; with autoApply it attaches itself to matching new incidents', auth: 'org', role: 'admin',
    body: z.object({ name: z.string().min(1).max(100), steps: z.array(z.string().min(1).max(300)).min(1).max(50), severities: z.array(sev).optional(), serviceId: z.string().nullish(), autoApply: z.boolean().optional() }), handler: (c) => c.app.response.createPlaybook(c.org!.id, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/playbooks/:id', tag: 'Response', summary: 'Delete playbook', auth: 'org', role: 'admin', handler: (c) => c.app.response.deletePlaybook(c.org!.id, c.params.id!) });

  // action items
  const act = z.object({ title: z.string().min(1).max(300), ownerId: z.string().nullish(), dueAt: z.number().int().nullish() });
  r.add({ method: 'GET', path: '/orgs/:orgId/action-items', tag: 'Response', summary: 'Post-incident follow-ups across the organisation', auth: 'org',
    query: z.object({ incidentId: z.string().optional(), ownerId: z.string().optional(), open: z.enum(['true', 'false']).optional().transform((v) => v === 'true'), overdue: z.enum(['true', 'false']).optional().transform((v) => v === 'true') }), handler: (c) => c.app.response.listActions(c.org!.id, c.query) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incidents/:id/action-items', tag: 'Response', summary: 'Add a follow-up action item', auth: 'org', body: act, handler: (c) => c.app.response.addAction(c.org!.id, c.params.id!, c.body, c.actor) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/action-items/:id', tag: 'Response', summary: 'Update or complete an action item', auth: 'org', body: act.partial().extend({ done: z.boolean().optional() }), handler: (c) => c.app.response.updateAction(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/action-items/:id', tag: 'Response', summary: 'Delete an action item', auth: 'org', handler: (c) => c.app.response.deleteAction(c.org!.id, c.params.id!) });

  // templates
  r.add({ method: 'GET', path: '/orgs/:orgId/incident-templates', tag: 'Response', summary: 'List incident templates', auth: 'org', handler: (c) => c.app.response.listTemplates(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incident-templates', tag: 'Response', summary: 'Create an incident template ({{variables}} supported in title and message)', auth: 'org', role: 'admin',
    body: z.object({ name: z.string().min(1).max(100), title: z.string().min(1).max(300), severity: sev, message: z.string().max(5000).optional(), labels: z.array(z.string()).max(30).optional(), serviceId: z.string().nullish(), playbookId: z.string().nullish(), public: z.boolean().optional() }),
    handler: (c) => c.app.response.createTemplate(c.org!.id, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/incident-templates/:id', tag: 'Response', summary: 'Delete template', auth: 'org', role: 'admin', handler: (c) => c.app.response.deleteTemplate(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/incident-templates/:id/declare', tag: 'Response', summary: 'Declare an incident from a template', auth: 'org', body: z.object({ vars: z.record(z.string(), z.string()).default({}) }),
    handler: (c) => c.app.response.declareFromTemplate(c.org!.id, c.params.id!, c.body.vars, c.actor) });

  // runbooks
  const rb = z.object({ title: z.string().min(1).max(200), body: z.string().min(1).max(50_000), serviceId: z.string().nullish(), match: matcherList.optional(), tags: z.array(z.string()).max(20).optional() });
  r.add({ method: 'GET', path: '/orgs/:orgId/runbooks', tag: 'Response', summary: 'Runbook library', auth: 'org', query: z.object({ q: z.string().optional() }), handler: (c) => c.app.response.listRunbooks(c.org!.id, c.query.q) });
  r.add({ method: 'POST', path: '/orgs/:orgId/runbooks', tag: 'Response', summary: 'Create a runbook linked to a service or to alert labels', auth: 'org', body: rb, handler: (c) => c.app.response.createRunbook(c.org!.id, c.body) });
  r.add({ method: 'GET', path: '/orgs/:orgId/runbooks/:id', tag: 'Response', summary: 'Get runbook', auth: 'org', handler: (c) => c.app.response.getRunbook(c.org!.id, c.params.id!) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/runbooks/:id', tag: 'Response', summary: 'Update runbook', auth: 'org', body: rb.partial(), handler: (c) => c.app.response.updateRunbook(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/runbooks/:id', tag: 'Response', summary: 'Delete runbook', auth: 'org', handler: (c) => c.app.response.deleteRunbook(c.org!.id, c.params.id!) });
  r.add({ method: 'GET', path: '/orgs/:orgId/incidents/:id/runbooks', tag: 'Response', summary: 'Runbooks that apply to this incident', auth: 'org', handler: (c) => c.app.response.runbooksFor(c.org!.id, c.params.id!) });
}
