import { z } from 'zod';
import { forbidden } from '../../errors.js';
import type { Router } from '../route.js';

const password = z.string().min(8).max(200).refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), 'must contain a letter and a digit');
const role = z.enum(['viewer', 'member', 'admin', 'owner']);

export function authRoutes(r: Router) {
  r.add({ method: 'POST', path: '/auth/register', tag: 'Auth', summary: 'Create an account and its first organisation', auth: 'public', limitPerMin: 20,
    body: z.object({ email: z.email(), name: z.string().min(1).max(100), password, orgName: z.string().min(1).max(100).optional() }),
    handler: (c) => c.app.accounts.register(c.body) });

  r.add({ method: 'POST', path: '/auth/login', tag: 'Auth', summary: 'Exchange credentials for a JWT', auth: 'public', limitPerMin: 20, status: 200,
    body: z.object({ email: z.email(), password: z.string().max(200) }),
    handler: (c) => c.app.accounts.login(c.body.email, c.body.password) });

  r.add({ method: 'POST', path: '/auth/logout-all', tag: 'Auth', summary: 'Invalidate every session token for the current user', auth: 'user',
    status: 200, handler: (c) => c.app.accounts.logoutEverywhere(c.auth!.userId!) });

  r.add({ method: 'GET', path: '/me', tag: 'Auth', summary: 'Current user and organisations', auth: 'user',
    handler: (c) => ({ user: c.app.accounts.publicUser(c.app.accounts.getUser(c.auth!.userId!)), orgs: c.app.accounts.listOrgs(c.auth!.userId!) }) });

  r.add({ method: 'PATCH', path: '/me', tag: 'Auth', summary: 'Update profile', auth: 'user', body: z.object({ name: z.string().min(1).max(100) }),
    handler: (c) => c.app.accounts.updateProfile(c.auth!.userId!, c.body.name) });

  r.add({ method: 'POST', path: '/me/password', tag: 'Auth', summary: 'Change password (invalidates old tokens)', auth: 'user', status: 200,
    body: z.object({ current: z.string(), next: password }),
    handler: (c) => c.app.accounts.changePassword(c.auth!.userId!, c.body.current, c.body.next) });

  // organisations -------------------------------------------------------------------------------
  r.add({ method: 'POST', path: '/orgs', tag: 'Organisations', summary: 'Create an organisation', auth: 'user', body: z.object({ name: z.string().min(1).max(100) }),
    handler: (c) => c.app.accounts.createOrg(c.auth!.userId!, c.body.name) });
  r.add({ method: 'GET', path: '/orgs/:orgId', tag: 'Organisations', summary: 'Get organisation', auth: 'org', handler: (c) => c.app.accounts.getOrg(c.org!.id) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId', tag: 'Organisations', summary: 'Rename organisation', auth: 'org', role: 'admin', body: z.object({ name: z.string().min(1).max(100) }),
    handler: (c) => { c.app.audit.record(c.org!.id, c.actor, 'org.rename', 'org', c.org!.id, c.body); return c.app.accounts.renameOrg(c.org!.id, c.body.name); } });
  r.add({ method: 'DELETE', path: '/orgs/:orgId', tag: 'Organisations', summary: 'Delete organisation and all its data', auth: 'org', role: 'owner',
    handler: (c) => c.app.accounts.deleteOrg(c.org!.id) });

  r.add({ method: 'GET', path: '/orgs/:orgId/members', tag: 'Members', summary: 'List members', auth: 'org', handler: (c) => c.app.accounts.listMembers(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/members', tag: 'Members', summary: 'Add an existing user to the organisation', auth: 'org', role: 'admin',
    body: z.object({ email: z.email(), role: role.default('member') }),
    handler: (c) => {
      if (c.body.role === 'owner' && c.org!.role !== 'owner') throw forbidden('Only owners can add owners');
      const out = c.app.accounts.addMember(c.org!.id, c.body.email, c.body.role);
      c.app.audit.record(c.org!.id, c.actor, 'member.add', 'user', out.userId, { role: out.role });
      return out;
    } });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/members/:userId', tag: 'Members', summary: 'Change a member role', auth: 'org', role: 'admin', body: z.object({ role }),
    handler: (c) => { c.app.accounts.setMemberRole(c.org!.id, c.params.userId!, c.body.role, c.org!.role); c.app.audit.record(c.org!.id, c.actor, 'member.role', 'user', c.params.userId, c.body); } });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/members/:userId', tag: 'Members', summary: 'Remove a member', auth: 'org', role: 'admin',
    handler: (c) => { c.app.accounts.removeMember(c.org!.id, c.params.userId!, c.org!.role); c.app.audit.record(c.org!.id, c.actor, 'member.remove', 'user', c.params.userId); } });

  // API keys -------------------------------------------------------------------------------------
  r.add({ method: 'GET', path: '/orgs/:orgId/api-keys', tag: 'API keys', summary: 'List API keys', auth: 'org', role: 'admin', handler: (c) => c.app.accounts.listApiKeys(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/api-keys', tag: 'API keys', summary: 'Create a scoped API key (secret shown once)', auth: 'org', role: 'admin',
    body: z.object({ name: z.string().min(1).max(100), scopes: z.array(z.enum(['read', 'write', 'admin'])).min(1).default(['read']), expiresInDays: z.number().int().min(1).max(3650).optional() }),
    handler: (c) => {
      const k = c.app.accounts.createApiKey(c.org!.id, c.body.name, c.body.scopes, c.actor, c.body.expiresInDays);
      c.app.audit.record(c.org!.id, c.actor, 'apikey.create', 'api_key', k.id, { scopes: c.body.scopes });
      return k;
    } });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/api-keys/:id', tag: 'API keys', summary: 'Revoke an API key', auth: 'org', role: 'admin',
    handler: (c) => { c.app.accounts.revokeApiKey(c.org!.id, c.params.id!); c.app.audit.record(c.org!.id, c.actor, 'apikey.revoke', 'api_key', c.params.id); } });

  // audit ----------------------------------------------------------------------------------------
  r.add({ method: 'GET', path: '/orgs/:orgId/audit-log', tag: 'Audit', summary: 'Immutable audit trail of configuration changes', auth: 'org', role: 'admin',
    query: z.object({ entity: z.string().optional(), actor: z.string().optional(), action: z.string().optional(), before: z.coerce.number().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }),
    handler: (c) => c.app.audit.list(c.org!.id, c.query) });
}
