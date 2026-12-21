import { z } from 'zod';
import { matcherList } from '../../matchers.js';
import { INTEGRATION_KINDS, ruleSpecs } from '../../services/signals.js';
import type { Router } from '../route.js';

const sev = z.enum(['minor', 'major', 'critical']);

export function signalRoutes(r: Router) {
  // public webhook receiver: every monitoring tool posts here with its own dialect
  r.add({ method: 'POST', path: '/ingest/:token', tag: 'Signals', summary: 'Receive alerts from Alertmanager, Grafana, Datadog, CloudWatch (SNS), Sentry, GitHub Actions, UptimeRobot, Uptime Kuma or a generic JSON payload', auth: 'public',
    status: 202, limitPerMin: 1200, body: z.unknown(), handler: (c) => c.app.signals.ingest(c.params.token!, c.body) });

  const integ = { name: z.string().min(1).max(100), serviceId: z.string().nullish(), defaultSeverity: sev.optional(), staleAfterMin: z.number().int().min(1).max(10_080).nullish() };
  r.add({ method: 'GET', path: '/orgs/:orgId/integrations', tag: 'Signals', summary: 'List alert integrations', auth: 'org', role: 'admin', handler: (c) => c.app.signals.listIntegrations(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/integrations', tag: 'Signals', summary: 'Create an integration (the ingest URL and token are shown once)', auth: 'org', role: 'admin',
    body: z.object({ ...integ, kind: z.enum(INTEGRATION_KINDS).default('generic') }),
    handler: (c) => { const i = c.app.signals.createIntegration(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'integration.create', 'integration', i.id, { kind: i.kind }); return i; } });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/integrations/:id', tag: 'Signals', summary: 'Update an integration', auth: 'org', role: 'admin', body: z.object({ ...integ, enabled: z.boolean().optional() }).partial(),
    handler: (c) => c.app.signals.updateIntegration(c.org!.id, c.params.id!, c.body as any) });
  r.add({ method: 'POST', path: '/orgs/:orgId/integrations/:id/rotate-token', tag: 'Signals', summary: 'Rotate the ingest token', auth: 'org', role: 'admin', status: 200,
    handler: (c) => { const t = c.app.signals.rotateIntegrationToken(c.org!.id, c.params.id!); c.app.audit.record(c.org!.id, c.actor, 'integration.rotate', 'integration', c.params.id); return t; } });
  r.add({ method: 'POST', path: '/orgs/:orgId/integrations/:id/test', tag: 'Signals', summary: 'Fire a sample alert through the pipeline', auth: 'org', role: 'admin', status: 200, handler: (c) => c.app.signals.sendTest(c.org!.id, c.params.id!) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/integrations/:id', tag: 'Signals', summary: 'Delete an integration', auth: 'org', role: 'admin', handler: (c) => c.app.signals.deleteIntegration(c.org!.id, c.params.id!) });

  // alerts
  r.add({ method: 'GET', path: '/orgs/:orgId/alerts', tag: 'Alerts', summary: 'Search alerts (status, text, service, incident, label matchers like severity=critical or env=~prod.*)', auth: 'org',
    query: z.object({ status: z.enum(['firing', 'resolved', 'suppressed']).optional(), q: z.string().optional(), match: z.union([z.string(), z.array(z.string())]).optional().transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v])).pipe(matcherList.optional()),
      serviceId: z.string().optional(), incidentId: z.string().optional(), integrationId: z.string().optional(), before: z.coerce.number().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
    handler: (c) => c.app.signals.listAlerts(c.org!.id, c.query) });
  r.add({ method: 'GET', path: '/orgs/:orgId/alert-stats', tag: 'Alerts', summary: 'Noise-reduction statistics: raw events vs alerts vs incidents', auth: 'org',
    query: z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }), handler: (c) => c.app.signals.stats(c.org!.id, c.query.days) });
  r.add({ method: 'GET', path: '/orgs/:orgId/alerts/:id', tag: 'Alerts', summary: 'Get an alert', auth: 'org', handler: (c) => c.app.signals.getAlert(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/alerts/:id/resolve', tag: 'Alerts', summary: 'Resolve an alert manually', auth: 'org', status: 200, handler: (c) => c.app.signals.resolveManually(c.org!.id, c.params.id!, c.actor) });
  r.add({ method: 'POST', path: '/orgs/:orgId/alerts/:id/attach', tag: 'Alerts', summary: 'Attach an alert to an incident', auth: 'org', status: 200, body: z.object({ incidentId: z.string() }),
    handler: (c) => c.app.signals.attachToIncident(c.org!.id, c.params.id!, c.body.incidentId, c.actor) });
  r.add({ method: 'POST', path: '/orgs/:orgId/alerts/:id/detach', tag: 'Alerts', summary: 'Detach an alert from its incident', auth: 'org', status: 200, handler: (c) => c.app.signals.detach(c.org!.id, c.params.id!) });

  // silences
  r.add({ method: 'GET', path: '/orgs/:orgId/silences', tag: 'Alerts', summary: 'List silences', auth: 'org', query: z.object({ state: z.enum(['active', 'pending', 'expired']).optional() }), handler: (c) => c.app.signals.listSilences(c.org!.id, c.query.state) });
  r.add({ method: 'POST', path: '/orgs/:orgId/silences', tag: 'Alerts', summary: 'Silence alerts matching label matchers for a period', auth: 'org',
    body: z.object({ matchers: matcherList.min(1), startsAt: z.number().int().optional(), endsAt: z.number().int().optional(), durationMin: z.number().int().min(1).max(60 * 24 * 90).optional(), comment: z.string().max(500).optional() }),
    handler: (c) => { const s = c.app.signals.createSilence(c.org!.id, c.body, c.actor); c.app.audit.record(c.org!.id, c.actor, 'silence.create', 'silence', s.id, { matchers: s.matchers }); return s; } });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/silences/:id', tag: 'Alerts', summary: 'Expire a silence now', auth: 'org', handler: (c) => c.app.signals.expireSilence(c.org!.id, c.params.id!) });

  // pipeline rules
  const ruleBody = z.object({ name: z.string().min(1).max(100), kind: z.enum(Object.keys(ruleSpecs) as [keyof typeof ruleSpecs, ...Array<keyof typeof ruleSpecs>]), spec: z.record(z.string(), z.any()), position: z.number().int().min(0).max(1000).optional(), enabled: z.boolean().optional() });
  r.add({ method: 'GET', path: '/orgs/:orgId/alert-rules', tag: 'Alert pipeline', summary: 'List pipeline rules (enrich, group, inhibit, route)', auth: 'org', query: z.object({ kind: z.string().optional() }), handler: (c) => c.app.signals.listRules(c.org!.id, c.query.kind) });
  r.add({ method: 'POST', path: '/orgs/:orgId/alert-rules', tag: 'Alert pipeline', summary: 'Create a pipeline rule', auth: 'org', role: 'admin', body: ruleBody,
    handler: (c) => { const x = c.app.signals.createRule(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'rule.create', 'alert_rule', x.id, { kind: x.kind }); return x; } });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/alert-rules/:id', tag: 'Alert pipeline', summary: 'Update a rule', auth: 'org', role: 'admin', body: ruleBody.pick({ name: true, spec: true, position: true, enabled: true }).partial(),
    handler: (c) => c.app.signals.updateRule(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/alert-rules/:id', tag: 'Alert pipeline', summary: 'Delete a rule', auth: 'org', role: 'admin', handler: (c) => c.app.signals.deleteRule(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/alert-rules/simulate', tag: 'Alert pipeline', summary: 'Dry-run: how would an alert with these labels be processed?', auth: 'org', status: 200,
    body: z.object({ labels: z.record(z.string(), z.string()), severity: sev.default('major') }), handler: (c) => c.app.signals.simulate(c.org!.id, c.body.labels, c.body.severity) });
}
