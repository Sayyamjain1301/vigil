import { z } from 'zod';
import { stepSchema } from '../../services/alerts.js';
import { channelType } from '../../schemas.js';
import type { Router } from '../route.js';

const restrictions = z.object({ days: z.array(z.number().int().min(0).max(6)).max(7).optional(), startHour: z.number().min(0).max(24).optional(), endHour: z.number().min(0).max(24).optional(), utcOffsetMin: z.number().int().min(-720).max(840).optional() });
const rotation = z.object({ startAt: z.number().int(), shiftHours: z.number().int().min(1).max(24 * 31), userIds: z.array(z.string()).min(1), restrictions: restrictions.optional() });

export function alertingRoutes(r: Router) {
  // channels
  r.add({ method: 'GET', path: '/orgs/:orgId/channels', tag: 'Channels', summary: 'List notification channels (secrets masked)', auth: 'org', role: 'admin', handler: (c) => c.app.alerts.listChannels(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/channels', tag: 'Channels', summary: 'Create channel: webhook (HMAC signed), slack, discord, teams, email', auth: 'org', role: 'admin',
    body: z.object({ name: z.string().min(1).max(100), type: channelType, config: z.record(z.string(), z.any()), isDefault: z.boolean().default(false), enabled: z.boolean().default(true) }),
    handler: (c) => { const ch = c.app.alerts.createChannel(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'channel.create', 'channel', ch.id, { type: ch.type }); return ch; } });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/channels/:id', tag: 'Channels', summary: 'Update channel', auth: 'org', role: 'admin',
    body: z.object({ name: z.string().min(1).max(100).optional(), config: z.record(z.string(), z.any()).optional(), isDefault: z.boolean().optional(), enabled: z.boolean().optional() }),
    handler: (c) => { c.app.audit.record(c.org!.id, c.actor, 'channel.update', 'channel', c.params.id); return c.app.alerts.updateChannel(c.org!.id, c.params.id!, c.body); } });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/channels/:id', tag: 'Channels', summary: 'Delete channel', auth: 'org', role: 'admin',
    handler: (c) => { c.app.alerts.deleteChannel(c.org!.id, c.params.id!); c.app.audit.record(c.org!.id, c.actor, 'channel.delete', 'channel', c.params.id); } });
  r.add({ method: 'POST', path: '/orgs/:orgId/channels/:id/test', tag: 'Channels', summary: 'Send a test notification', auth: 'org', role: 'admin', status: 200,
    handler: (c) => c.app.alerts.testChannel(c.org!.id, c.params.id!) });
  r.add({ method: 'GET', path: '/orgs/:orgId/alert-log', tag: 'Channels', summary: 'Notification delivery log', auth: 'org', role: 'admin',
    query: z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }), handler: (c) => c.app.alerts.alertLog(c.org!.id, c.query.limit) });
  r.add({ method: 'GET', path: '/orgs/:orgId/outbox', tag: 'Channels', summary: 'Queued / sent emails', auth: 'org', role: 'admin',
    handler: (c) => c.app.db.all('SELECT id, to_addr AS "to", subject, ts, status FROM outbox WHERE org_id = ? ORDER BY id DESC LIMIT 100', c.org!.id) });

  // escalation policies
  const policyBody = z.object({ name: z.string().min(1).max(100), steps: z.array(stepSchema).min(1).max(10), repeat: z.number().int().min(0).max(10).default(0), repeatDelayS: z.number().int().min(30).max(86_400).default(300) });
  r.add({ method: 'GET', path: '/orgs/:orgId/policies', tag: 'Escalation', summary: 'List escalation policies', auth: 'org', handler: (c) => c.app.alerts.listPolicies(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/policies', tag: 'Escalation', summary: 'Create multi-step escalation policy', auth: 'org', role: 'admin', body: policyBody,
    handler: (c) => { const p = c.app.alerts.createPolicy(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'policy.create', 'policy', p.id); return p; } });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/policies/:id', tag: 'Escalation', summary: 'Update policy', auth: 'org', role: 'admin', body: policyBody.partial(),
    handler: (c) => c.app.alerts.updatePolicy(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/policies/:id', tag: 'Escalation', summary: 'Delete policy', auth: 'org', role: 'admin',
    handler: (c) => c.app.alerts.deletePolicy(c.org!.id, c.params.id!) });

  // on-call schedules
  r.add({ method: 'GET', path: '/orgs/:orgId/schedules', tag: 'On-call', summary: 'List on-call schedules with current on-call user', auth: 'org', handler: (c) => c.app.oncall.list(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/schedules', tag: 'On-call', summary: 'Create a rotating on-call schedule', auth: 'org', role: 'admin', body: z.object({ name: z.string().min(1).max(100), rotation, layers: z.array(z.any()).max(10).optional() }),
    handler: (c) => c.app.oncall.create(c.org!.id, c.body) });
  r.add({ method: 'GET', path: '/orgs/:orgId/schedules/:id', tag: 'On-call', summary: 'Get schedule', auth: 'org', handler: (c) => c.app.oncall.get(c.org!.id, c.params.id!) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/schedules/:id', tag: 'On-call', summary: 'Update schedule', auth: 'org', role: 'admin', body: z.object({ name: z.string().min(1).max(100).optional(), rotation: rotation.optional(), layers: z.array(z.any()).max(10).optional() }),
    handler: (c) => c.app.oncall.update(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/schedules/:id', tag: 'On-call', summary: 'Delete schedule', auth: 'org', role: 'admin', handler: (c) => c.app.oncall.delete(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/schedules/:id/overrides', tag: 'On-call', summary: 'Add a temporary on-call override (swap shifts)', auth: 'org', role: 'admin',
    body: z.object({ userId: z.string(), from: z.number().int(), to: z.number().int() }), handler: (c) => c.app.oncall.addOverride(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'GET', path: '/orgs/:orgId/schedules/:id/upcoming', tag: 'On-call', summary: 'Upcoming shifts', auth: 'org',
    query: z.object({ count: z.coerce.number().int().min(1).max(60).default(10) }), handler: (c) => c.app.oncall.upcoming(c.org!.id, c.params.id!, c.query.count) });
}
