import { z } from 'zod';
import { forbidden } from '../../errors.js';
import type { Router } from '../route.js';

const role = z.enum(['viewer', 'member', 'admin', 'owner']);
const password = z.string().min(10).max(200);
const csv = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const layer = z.object({
  name: z.string().min(1).max(60),
  rotation: z.object({ startAt: z.number().int(), shiftHours: z.number().int().min(1).max(24 * 31), userIds: z.array(z.string()).min(1) }),
  restrictions: z.object({ days: z.array(z.number().int().min(0).max(6)).max(7).optional(), startHour: z.number().min(0).max(24).optional(), endHour: z.number().min(0).max(24).optional(), utcOffsetMin: z.number().int().min(-720).max(840).optional() }).optional(),
});

export function platformRoutes(r: Router) {
  // ---- account recovery & invitations ----------------------------------------------------------------
  r.add({ method: 'POST', path: '/auth/forgot', tag: 'Auth', summary: 'Request a password-reset email (always answers 202)', auth: 'public', status: 202, limitPerMin: 10, body: z.object({ email: z.email() }),
    handler: async (c) => { await c.app.platform.forgotPassword(c.body.email); return { ok: true }; } });
  r.add({ method: 'POST', path: '/auth/reset', tag: 'Auth', summary: 'Set a new password with a reset token (revokes existing sessions)', auth: 'public', status: 200, limitPerMin: 10, body: z.object({ token: z.string().min(10), password }),
    handler: async (c) => { await c.app.platform.resetPassword(c.body.token, c.body.password); return { ok: true }; } });
  r.add({ method: 'GET', path: '/orgs/:orgId/invitations', tag: 'Members', summary: 'Pending and accepted invitations', auth: 'org', role: 'admin', handler: (c) => c.app.platform.listInvitations(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/invitations', tag: 'Members', summary: 'Invite someone by email (they need not have an account yet)', auth: 'org', role: 'admin', body: z.object({ email: z.email(), role: role.default('member') }),
    handler: async (c) => {
      if (c.body.role === 'owner' && c.org!.role !== 'owner') throw forbidden('Only owners can invite owners');
      const i = await c.app.platform.invite(c.org!.id, c.body.email, c.body.role, c.actor);
      c.app.audit.record(c.org!.id, c.actor, 'member.invite', 'invitation', i.id, { email: i.email, role: i.role });
      return i;
    } });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/invitations/:id', tag: 'Members', summary: 'Revoke an invitation', auth: 'org', role: 'admin', handler: (c) => c.app.platform.revokeInvitation(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/invitations/accept', tag: 'Members', summary: 'Accept an invitation (must be signed in as the invited email)', auth: 'user', status: 200, body: z.object({ token: z.string().min(10) }),
    handler: (c) => c.app.platform.acceptInvitation(c.body.token, c.auth!.userId!) });

  // ---- org settings & security -------------------------------------------------------------------------------
  r.add({ method: 'GET', path: '/orgs/:orgId/settings', tag: 'Settings', summary: 'IP allow-list, severity auto-escalation, error-budget freeze threshold', auth: 'org', role: 'admin', handler: (c) => c.app.platform.settings(c.org!.id) });
  r.add({ method: 'PUT', path: '/orgs/:orgId/settings', tag: 'Settings', summary: 'Update settings (refuses allow-lists that would lock you out)', auth: 'org', role: 'admin',
    body: z.object({ ipAllowlist: z.array(z.string().max(50)).max(50).optional(), autoEscalateMin: z.number().int().min(0).max(1440).optional(), freezeBurnPct: z.number().min(1).max(100).optional() }),
    handler: (c) => { const s = c.app.platform.updateSettings(c.org!.id, c.body, c.req.ip); c.app.audit.record(c.org!.id, c.actor, 'settings.update', 'org', c.org!.id, c.body); return s; } });
  r.add({ method: 'GET', path: '/orgs/:orgId/audit-log.csv', tag: 'Audit', summary: 'Export the audit trail as CSV', auth: 'org', role: 'admin', raw: true,
    handler: (c) => {
      const rows = c.app.audit.list(c.org!.id, { limit: 500 }) as any[];
      const out = ['timestamp,actor,action,entity,entity_id', ...rows.map((x) => [new Date(x.ts).toISOString(), x.actor, x.action, x.entity, x.entityId ?? x.entity_id ?? ''].map(csv).join(','))].join('\n') + '\n';
      c.reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="audit-log.csv"').send(out);
    } });
  r.add({ method: 'GET', path: '/orgs/:orgId/usage', tag: 'Settings', summary: 'Entity counts and check volume', auth: 'org', handler: (c) => c.app.platform.usage(c.org!.id) });
  r.add({ method: 'GET', path: '/orgs/:orgId/search', tag: 'Settings', summary: 'Global search across monitors, services, incidents, alerts, runbooks and teams', auth: 'org', query: z.object({ q: z.string().min(1).max(100), limit: z.coerce.number().int().min(1).max(25).default(5) }),
    handler: (c) => c.app.platform.search(c.org!.id, c.query.q, c.query.limit) });

  // ---- outbound events --------------------------------------------------------------------------------------------
  const subBody = z.object({ url: z.url(), events: z.array(z.string().min(1).max(60)).max(30).optional(), secret: z.string().min(8).max(200).optional() });
  r.add({ method: 'GET', path: '/orgs/:orgId/event-subscriptions', tag: 'Events', summary: 'Outbound webhook subscriptions to every Vigil event (incident.*, alert.*, deployment.* ...)', auth: 'org', role: 'admin', handler: (c) => c.app.platform.listSubscriptions(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/event-subscriptions', tag: 'Events', summary: 'Subscribe a URL to events (HMAC-signed; secret shown once)', auth: 'org', role: 'admin', body: subBody, handler: (c) => c.app.platform.createSubscription(c.org!.id, c.body) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/event-subscriptions/:id', tag: 'Events', summary: 'Update or re-enable a subscription', auth: 'org', role: 'admin', body: subBody.omit({ secret: true }).partial().extend({ enabled: z.boolean().optional() }), handler: (c) => c.app.platform.updateSubscription(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/event-subscriptions/:id', tag: 'Events', summary: 'Delete subscription', auth: 'org', role: 'admin', handler: (c) => c.app.platform.deleteSubscription(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/event-subscriptions/:id/test', tag: 'Events', summary: 'Send a test event', auth: 'org', role: 'admin', status: 200, handler: (c) => c.app.platform.testSubscription(c.org!.id, c.params.id!) });

  // ---- config as code ---------------------------------------------------------------------------------------------------
  r.add({ method: 'GET', path: '/orgs/:orgId/config/export', tag: 'Config as code', summary: 'Export teams, services, channels, monitors, runbooks, playbooks and alert rules as a declarative spec', auth: 'org', role: 'admin', handler: (c) => c.app.platform.exportSpec(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/config/apply', tag: 'Config as code', summary: 'Reconcile the organisation against a spec (name-keyed, idempotent). dryRun=true returns the plan only; prune=true deletes what the spec omits.', auth: 'org', role: 'admin', status: 200,
    query: z.object({ dryRun: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'), prune: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') }), body: z.record(z.string(), z.any()),
    handler: async (c) => { const out = await c.app.platform.apply(c.org!.id, c.body as any, { dryRun: c.query.dryRun, prune: c.query.prune }); if (!c.query.dryRun) c.app.audit.record(c.org!.id, c.actor, 'config.apply', 'org', c.org!.id, out.summary); return out; } });

  // ---- on-call extras ----------------------------------------------------------------------------------------------------
  r.add({ method: 'GET', path: '/orgs/:orgId/oncall/now', tag: 'On-call', summary: 'Who is on call right now across every schedule (with the latest hand-off note)', auth: 'org', handler: (c) => c.app.oncall.whoIsOnCall(c.org!.id) });
  r.add({ method: 'GET', path: '/orgs/:orgId/oncall/load', tag: 'On-call', summary: 'On-call load and fairness: hours, pages and out-of-hours pages per person', auth: 'org', query: z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }), handler: (c) => c.app.oncall.load(c.org!.id, c.query.days) });
  r.add({ method: 'GET', path: '/orgs/:orgId/schedules/:id/gaps', tag: 'On-call', summary: 'Coverage gaps: periods when nobody is on call', auth: 'org', query: z.object({ days: z.coerce.number().int().min(1).max(180).default(30) }), handler: (c) => c.app.oncall.coverageGaps(c.org!.id, c.params.id!, c.query.days) });
  r.add({ method: 'GET', path: '/orgs/:orgId/schedules/:id/calendar.ics', tag: 'On-call', summary: 'iCalendar feed of shifts for Google / Apple / Outlook', auth: 'org', raw: true, query: z.object({ days: z.coerce.number().int().min(1).max(180).default(60) }),
    handler: (c) => { c.reply.header('content-type', 'text/calendar; charset=utf-8').send(c.app.oncall.ics(c.org!.id, c.params.id!, c.query.days)); } });
  r.add({ method: 'PUT', path: '/orgs/:orgId/schedules/:id/layers', tag: 'On-call', summary: 'Set schedule layers; later layers win, and a layer can be restricted to days / hours (e.g. business-hours cover)', auth: 'org', role: 'admin', body: z.object({ layers: z.array(layer).max(10) }),
    handler: (c) => c.app.oncall.update(c.org!.id, c.params.id!, { layers: c.body.layers }) });
  r.add({ method: 'GET', path: '/orgs/:orgId/schedules/:id/handoffs', tag: 'On-call', summary: 'Hand-off notes for this schedule', auth: 'org', handler: (c) => c.app.oncall.listHandoffs(c.org!.id, c.params.id!) });
  r.add({ method: 'POST', path: '/orgs/:orgId/schedules/:id/handoffs', tag: 'On-call', summary: 'Leave a hand-off note for the next person on call', auth: 'org', body: z.object({ message: z.string().min(1).max(5000) }), handler: (c) => c.app.oncall.addHandoff(c.org!.id, c.params.id!, c.actor, c.body.message) });
  r.add({ method: 'GET', path: '/orgs/:orgId/swaps', tag: 'On-call', summary: 'Shift-swap requests', auth: 'org', query: z.object({ status: z.string().optional() }), handler: (c) => c.app.oncall.listSwaps(c.org!.id, c.query.status) });
  r.add({ method: 'POST', path: '/orgs/:orgId/schedules/:id/swaps', tag: 'On-call', summary: 'Ask someone (or anyone) to take your shift', auth: 'org', body: z.object({ toUser: z.string().nullish(), startsAt: z.number().int(), endsAt: z.number().int(), note: z.string().max(500).optional() }),
    handler: (c) => { if (!c.auth?.userId) throw forbidden('A user session is required to request a swap'); return c.app.oncall.requestSwap(c.org!.id, c.params.id!, { ...c.body, fromUser: c.auth.userId }); } });
  r.add({ method: 'POST', path: '/orgs/:orgId/swaps/:swapId/:decision', tag: 'On-call', summary: 'Accept, decline or cancel a swap request', auth: 'org', status: 200,
    handler: (c) => { const d = c.params.decision; if (!['accept', 'decline', 'cancel'].includes(d!)) throw forbidden('decision must be accept, decline or cancel'); if (!c.auth?.userId) throw forbidden('A user session is required'); return c.app.oncall.decideSwap(c.org!.id, c.params.swapId!, c.auth.userId, d as any); } });
  // personal contact methods
  r.add({ method: 'GET', path: '/me/contacts', tag: 'On-call', summary: 'How you want to be reached when paged', auth: 'user', handler: (c) => c.app.oncall.listContacts(c.auth!.userId!) });
  r.add({ method: 'POST', path: '/me/contacts', tag: 'On-call', summary: 'Add a contact method (extra email or personal webhook)', auth: 'user', body: z.object({ kind: z.enum(['email', 'webhook']), target: z.string().min(3).max(500) }), handler: (c) => c.app.oncall.addContact(c.auth!.userId!, c.body) });
  r.add({ method: 'DELETE', path: '/me/contacts/:id', tag: 'On-call', summary: 'Remove a contact method', auth: 'user', handler: (c) => c.app.oncall.deleteContact(c.auth!.userId!, c.params.id!) });
}
