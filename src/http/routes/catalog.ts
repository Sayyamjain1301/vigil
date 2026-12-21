import { z } from 'zod';
import type { Router } from '../route.js';

const link = z.object({ label: z.string().min(1).max(60), url: z.url() });
const svc = z.object({
  name: z.string().min(1).max(100), description: z.string().max(1000).optional(), tier: z.number().int().min(1).max(4).optional(), teamId: z.string().nullish(),
  runbookUrl: z.url().nullish(), repoUrl: z.url().nullish(), tags: z.array(z.string().min(1).max(40)).max(20).optional(), links: z.array(link).max(20).optional(),
});

export function catalogRoutes(r: Router) {
  // teams
  const team = z.object({ name: z.string().min(1).max(100), description: z.string().max(500).optional(), policyId: z.string().nullish() });
  r.add({ method: 'GET', path: '/orgs/:orgId/teams', tag: 'Catalog', summary: 'List teams', auth: 'org', handler: (c) => c.app.catalog.listTeams(c.org!.id) });
  r.add({ method: 'POST', path: '/orgs/:orgId/teams', tag: 'Catalog', summary: 'Create a team (optionally with its escalation policy and members)', auth: 'org', role: 'admin', body: team.extend({ memberIds: z.array(z.string()).max(100).optional() }),
    handler: (c) => { const t = c.app.catalog.createTeam(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'team.create', 'team', t.id); return t; } });
  r.add({ method: 'GET', path: '/orgs/:orgId/teams/:id', tag: 'Catalog', summary: 'Get team', auth: 'org', handler: (c) => c.app.catalog.getTeam(c.org!.id, c.params.id!) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/teams/:id', tag: 'Catalog', summary: 'Update team', auth: 'org', role: 'admin', body: team.partial(), handler: (c) => c.app.catalog.updateTeam(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/teams/:id', tag: 'Catalog', summary: 'Delete team', auth: 'org', role: 'admin', handler: (c) => c.app.catalog.deleteTeam(c.org!.id, c.params.id!) });
  r.add({ method: 'PUT', path: '/orgs/:orgId/teams/:id/members/:userId', tag: 'Catalog', summary: 'Add a member to a team', auth: 'org', role: 'admin', body: z.object({ role: z.enum(['member', 'lead']).default('member') }),
    handler: (c) => c.app.catalog.addTeamMember(c.org!.id, c.params.id!, c.params.userId!, c.body.role) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/teams/:id/members/:userId', tag: 'Catalog', summary: 'Remove a member from a team', auth: 'org', role: 'admin', handler: (c) => c.app.catalog.removeTeamMember(c.org!.id, c.params.id!, c.params.userId!) });

  // services
  r.add({ method: 'GET', path: '/orgs/:orgId/services', tag: 'Catalog', summary: 'List services', auth: 'org', query: z.object({ q: z.string().optional(), teamId: z.string().optional(), tier: z.coerce.number().int().min(1).max(4).optional() }), handler: (c) => c.app.catalog.list(c.org!.id, c.query) });
  r.add({ method: 'POST', path: '/orgs/:orgId/services', tag: 'Catalog', summary: 'Register a service (owner, tier, runbook, repo, links)', auth: 'org', body: svc,
    handler: (c) => { const s = c.app.catalog.create(c.org!.id, c.body); c.app.audit.record(c.org!.id, c.actor, 'service.create', 'service', s.id, { name: s.name }); return s; } });
  r.add({ method: 'GET', path: '/orgs/:orgId/catalog/overview', tag: 'Catalog', summary: 'Health roll-up of every service', auth: 'org', handler: (c) => c.app.catalog.overview(c.org!.id) });
  r.add({ method: 'GET', path: '/orgs/:orgId/catalog/graph', tag: 'Catalog', summary: 'Dependency graph as JSON (nodes + edges)', auth: 'org', handler: (c) => c.app.catalog.graph(c.org!.id) });
  r.add({ method: 'GET', path: '/orgs/:orgId/catalog/graph.mmd', tag: 'Catalog', summary: 'Dependency graph as a Mermaid diagram', auth: 'org', raw: true, handler: (c) => { c.reply.header('content-type', 'text/plain; charset=utf-8').send(c.app.catalog.mermaid(c.org!.id)); } });
  r.add({ method: 'GET', path: '/orgs/:orgId/catalog/graph.dot', tag: 'Catalog', summary: 'Dependency graph as Graphviz DOT, coloured by health', auth: 'org', raw: true, handler: (c) => { c.reply.header('content-type', 'text/vnd.graphviz; charset=utf-8').send(c.app.catalog.dot(c.org!.id)); } });
  r.add({ method: 'GET', path: '/orgs/:orgId/services/:id', tag: 'Catalog', summary: 'Get service', auth: 'org', handler: (c) => c.app.catalog.get(c.org!.id, c.params.id!) });
  r.add({ method: 'PATCH', path: '/orgs/:orgId/services/:id', tag: 'Catalog', summary: 'Update service', auth: 'org', body: svc.partial(), handler: (c) => c.app.catalog.update(c.org!.id, c.params.id!, c.body) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/services/:id', tag: 'Catalog', summary: 'Delete service', auth: 'org', role: 'admin', handler: (c) => c.app.catalog.delete(c.org!.id, c.params.id!) });
  r.add({ method: 'GET', path: '/orgs/:orgId/services/:id/health', tag: 'Catalog', summary: 'Live health, including problems inherited from dependencies', auth: 'org', handler: (c) => c.app.catalog.health(c.org!.id, c.params.id!) });
  r.add({ method: 'PUT', path: '/orgs/:orgId/services/:id/dependencies/:dependsOnId', tag: 'Catalog', summary: 'Declare that this service depends on another (cycles are rejected)', auth: 'org', status: 200,
    handler: (c) => c.app.catalog.addDependency(c.org!.id, c.params.id!, c.params.dependsOnId!) });
  r.add({ method: 'DELETE', path: '/orgs/:orgId/services/:id/dependencies/:dependsOnId', tag: 'Catalog', summary: 'Remove a dependency', auth: 'org', handler: (c) => c.app.catalog.removeDependency(c.org!.id, c.params.id!, c.params.dependsOnId!) });
  r.add({ method: 'GET', path: '/orgs/:orgId/services/:id/blast-radius', tag: 'Catalog', summary: 'Everything affected if this service fails', auth: 'org', handler: (c) => c.app.catalog.blastRadius(c.org!.id, c.params.id!) });
  r.add({ method: 'GET', path: '/orgs/:orgId/services/:id/upstream', tag: 'Catalog', summary: 'Everything this service transitively depends on', auth: 'org', handler: (c) => c.app.catalog.upstream(c.org!.id, c.params.id!) });
}
