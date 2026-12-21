import type { App } from '../app.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { newId, now, parseJson } from '../util.js';

export interface ServiceInput {
  name: string; description?: string; tier?: number; teamId?: string | null; runbookUrl?: string | null; repoUrl?: string | null;
  tags?: string[]; links?: Array<{ label: string; url: string }>;
}
type Health = 'operational' | 'degraded' | 'outage';

/** Service catalog: who owns what, what depends on what, and how healthy each service is right now. */
export class CatalogService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  // ---- teams ------------------------------------------------------------------------
  private toTeam(r: any) {
    const members = this.db.all('SELECT user_id AS userId, role FROM team_members WHERE team_id = ?', r.id);
    return { id: r.id, name: r.name, description: r.description, policyId: r.policy_id as string | null, members, createdAt: r.created_at };
  }
  createTeam(orgId: string, i: { name: string; description?: string; policyId?: string | null; memberIds?: string[] }) {
    if (this.db.get('SELECT 1 FROM teams WHERE org_id = ? AND name = ?', orgId, i.name)) throw conflict(`Team "${i.name}" already exists`);
    if (i.policyId) this.app.alerts.getPolicy(orgId, i.policyId);
    const id = newId('team');
    this.db.run('INSERT INTO teams (id,org_id,name,description,policy_id,created_at) VALUES (?,?,?,?,?,?)', id, orgId, i.name, i.description ?? '', i.policyId ?? null, now());
    for (const u of i.memberIds ?? []) this.addTeamMember(orgId, id, u);
    return this.getTeam(orgId, id);
  }
  getTeam(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM teams WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Team');
    return this.toTeam(r);
  }
  listTeams(orgId: string) { return this.db.all('SELECT * FROM teams WHERE org_id = ? ORDER BY name', orgId).map((r) => this.toTeam(r)); }
  updateTeam(orgId: string, id: string, i: { name?: string; description?: string; policyId?: string | null }) {
    const cur = this.getTeam(orgId, id);
    if (i.policyId) this.app.alerts.getPolicy(orgId, i.policyId);
    this.db.run('UPDATE teams SET name=?, description=?, policy_id=? WHERE id=?', i.name ?? cur.name, i.description ?? cur.description, i.policyId === undefined ? cur.policyId : i.policyId, id);
    return this.getTeam(orgId, id);
  }
  deleteTeam(orgId: string, id: string) {
    this.db.run('UPDATE services SET team_id = NULL WHERE team_id = ? AND org_id = ?', id, orgId);
    if (!this.db.run('DELETE FROM teams WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Team');
  }
  addTeamMember(orgId: string, teamId: string, userId: string, role = 'member') {
    this.getTeam(orgId, teamId);
    if (!this.app.accounts.roleOf(orgId, userId)) throw badRequest('User is not a member of this organisation');
    this.db.run('INSERT OR REPLACE INTO team_members (team_id,user_id,role) VALUES (?,?,?)', teamId, userId, role);
    return this.getTeam(orgId, teamId);
  }
  removeTeamMember(orgId: string, teamId: string, userId: string) {
    this.getTeam(orgId, teamId);
    this.db.run('DELETE FROM team_members WHERE team_id = ? AND user_id = ?', teamId, userId);
  }

  // ---- services ----------------------------------------------------------------------
  private toService(r: any) {
    return {
      id: r.id, name: r.name, description: r.description, tier: r.tier as number, teamId: r.team_id as string | null,
      runbookUrl: r.runbook_url as string | null, repoUrl: r.repo_url as string | null, tags: parseJson<string[]>(r.tags, []),
      links: parseJson<Array<{ label: string; url: string }>>(r.links, []), createdAt: r.created_at,
      dependsOn: this.db.all('SELECT depends_on_id AS id FROM service_deps WHERE service_id = ?', r.id).map((d) => d.id as string),
    };
  }
  create(orgId: string, i: ServiceInput) {
    if (this.db.get('SELECT 1 FROM services WHERE org_id = ? AND name = ?', orgId, i.name)) throw conflict(`Service "${i.name}" already exists`);
    if (i.teamId) this.getTeam(orgId, i.teamId);
    const id = newId('svc');
    this.db.run('INSERT INTO services (id,org_id,name,description,tier,team_id,runbook_url,repo_url,tags,links,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      id, orgId, i.name, i.description ?? '', i.tier ?? 3, i.teamId ?? null, i.runbookUrl ?? null, i.repoUrl ?? null, JSON.stringify(i.tags ?? []), JSON.stringify(i.links ?? []), now());
    return this.get(orgId, id);
  }
  get(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM services WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Service');
    return this.toService(r);
  }
  getAny(id: string) { const r = id ? this.db.get('SELECT * FROM services WHERE id = ?', id) : undefined; return r ? this.toService(r) : null; }
  byName(orgId: string, name: string) { const r = this.db.get('SELECT * FROM services WHERE org_id = ? AND name = ?', orgId, name); return r ? this.toService(r) : null; }
  list(orgId: string, f: { q?: string; teamId?: string; tier?: number } = {}) {
    const where = ['org_id = ?']; const p: unknown[] = [orgId];
    if (f.q) (where.push('(name LIKE ? OR description LIKE ?)'), p.push(`%${f.q}%`, `%${f.q}%`));
    if (f.teamId) (where.push('team_id = ?'), p.push(f.teamId));
    if (f.tier) (where.push('tier = ?'), p.push(f.tier));
    return this.db.all(`SELECT * FROM services WHERE ${where.join(' AND ')} ORDER BY tier, name`, ...p).map((r) => this.toService(r));
  }
  update(orgId: string, id: string, i: Partial<ServiceInput>) {
    const cur = this.get(orgId, id);
    if (i.name && i.name !== cur.name && this.db.get('SELECT 1 FROM services WHERE org_id = ? AND name = ?', orgId, i.name)) throw conflict(`Service "${i.name}" already exists`);
    if (i.teamId) this.getTeam(orgId, i.teamId);
    const pick = <T>(v: T | undefined, d: T) => (v === undefined ? d : v);
    this.db.run('UPDATE services SET name=?,description=?,tier=?,team_id=?,runbook_url=?,repo_url=?,tags=?,links=? WHERE id=?',
      pick(i.name, cur.name), pick(i.description, cur.description), pick(i.tier, cur.tier), pick(i.teamId, cur.teamId), pick(i.runbookUrl, cur.runbookUrl),
      pick(i.repoUrl, cur.repoUrl), JSON.stringify(pick(i.tags, cur.tags)), JSON.stringify(pick(i.links, cur.links)), id);
    return this.get(orgId, id);
  }
  delete(orgId: string, id: string) {
    this.get(orgId, id);
    this.db.run('UPDATE monitors SET service_id = NULL WHERE service_id = ?', id);
    this.db.run('UPDATE incidents SET service_id = NULL WHERE service_id = ?', id);
    this.db.run('DELETE FROM services WHERE id = ?', id);
  }

  // ---- dependency graph -----------------------------------------------------------------
  private reach(startId: string, dir: 'up' | 'down'): string[] {
    const sql = dir === 'up' ? 'SELECT depends_on_id AS n FROM service_deps WHERE service_id = ?' : 'SELECT service_id AS n FROM service_deps WHERE depends_on_id = ?';
    const seen = new Set<string>(); const q = [startId];
    while (q.length) for (const r of this.db.all(sql, q.shift()!)) if (!seen.has(r.n) && r.n !== startId) { seen.add(r.n); q.push(r.n); }
    return [...seen];
  }
  addDependency(orgId: string, serviceId: string, dependsOnId: string) {
    this.get(orgId, serviceId); this.get(orgId, dependsOnId);
    if (serviceId === dependsOnId) throw badRequest('A service cannot depend on itself');
    if (this.reach(dependsOnId, 'up').includes(serviceId)) throw badRequest('This dependency would create a cycle');
    this.db.run('INSERT OR IGNORE INTO service_deps (service_id,depends_on_id) VALUES (?,?)', serviceId, dependsOnId);
    return this.get(orgId, serviceId);
  }
  removeDependency(orgId: string, serviceId: string, dependsOnId: string) {
    this.get(orgId, serviceId);
    this.db.run('DELETE FROM service_deps WHERE service_id = ? AND depends_on_id = ?', serviceId, dependsOnId);
  }
  /** Everything that transitively depends on this service, i.e. who is affected if it fails. */
  blastRadius(orgId: string, id: string) {
    const svc = this.get(orgId, id);
    const ids = this.reach(id, 'down');
    return { service: { id: svc.id, name: svc.name }, affected: ids.map((i) => this.getAny(i)!).map((s) => ({ id: s.id, name: s.name, tier: s.tier, teamId: s.teamId })).sort((a, b) => a.tier - b.tier), count: ids.length };
  }
  upstream(orgId: string, id: string) {
    this.get(orgId, id);
    return this.reach(id, 'up').map((i) => this.getAny(i)!).map((s) => ({ id: s.id, name: s.name, tier: s.tier }));
  }
  graph(orgId: string) {
    const nodes = this.list(orgId).map((s) => ({ id: s.id, name: s.name, tier: s.tier, teamId: s.teamId, health: this.ownHealth(s.id).status }));
    const edges = this.db.all('SELECT d.service_id AS "from", d.depends_on_id AS "to" FROM service_deps d JOIN services s ON s.id = d.service_id WHERE s.org_id = ?', orgId);
    return { nodes, edges };
  }
  mermaid(orgId: string) {
    const g = this.graph(orgId);
    const safe = (id: string) => id.replace(/[^A-Za-z0-9_]/g, '_');
    const lines = ['graph LR', ...g.nodes.map((n) => `  ${safe(n.id)}["${n.name.replace(/"/g, "'")} (T${n.tier})"]`), ...g.edges.map((e) => `  ${safe(e.from)} --> ${safe(e.to)}`)];
    return lines.join('\n') + '\n';
  }
  dot(orgId: string) {
    const g = this.graph(orgId);
    const color: Record<string, string> = { operational: '#30a46c', degraded: '#f5a524', outage: '#e5484d' };
    return `digraph services {\n  rankdir=LR; node [shape=box, style=filled, fontname=Helvetica];\n${g.nodes.map((n) => `  "${n.id}" [label="${n.name.replace(/"/g, "'")}\\nT${n.tier}", fillcolor="${color[n.health]}", fontcolor=white];`).join('\n')}\n${g.edges.map((e) => `  "${e.from}" -> "${e.to}";`).join('\n')}\n}\n`;
  }

  // ---- health roll-up ---------------------------------------------------------------------
  private ownHealth(id: string): { status: Health; monitors: { total: number; down: number; degraded: number }; openIncidents: number; firingAlerts: number } {
    const mon = this.db.get("SELECT COUNT(*) AS total, SUM(status='down') AS down, SUM(status='degraded') AS degraded FROM monitors WHERE service_id = ? AND paused = 0", id)!;
    const inc = this.db.all("SELECT severity FROM incidents WHERE service_id = ? AND status != 'resolved'", id);
    const firing = this.db.get("SELECT COUNT(*) AS n FROM alerts WHERE service_id = ? AND status = 'firing'", id)!.n as number;
    const serious = inc.some((i) => i.severity !== 'minor') || (mon.down as number) > 0;
    const status: Health = serious ? 'outage' : inc.length || firing || (mon.degraded as number) > 0 ? 'degraded' : 'operational';
    return { status, monitors: { total: mon.total as number, down: (mon.down as number) ?? 0, degraded: (mon.degraded as number) ?? 0 }, openIncidents: inc.length, firingAlerts: firing };
  }
  health(orgId: string, id: string) {
    const svc = this.get(orgId, id);
    const own = this.ownHealth(id);
    const upstreamIssues = this.reach(id, 'up').map((u) => ({ id: u, ...this.ownHealth(u) })).filter((u) => u.status !== 'operational')
      .map((u) => ({ id: u.id, name: this.getAny(u.id)!.name, status: u.status }));
    return { service: { id: svc.id, name: svc.name, tier: svc.tier }, ...own, upstreamIssues, impactedByDependency: own.status === 'operational' && upstreamIssues.some((u) => u.status === 'outage') };
  }
  overview(orgId: string) {
    const items = this.list(orgId).map((s) => ({ id: s.id, name: s.name, tier: s.tier, teamId: s.teamId, ...this.health(orgId, s.id) }));
    const by = (st: Health) => items.filter((i) => i.status === st).length;
    return { total: items.length, operational: by('operational'), degraded: by('degraded'), outage: by('outage'), impacted: items.filter((i) => i.impactedByDependency).length, services: items.map(({ service, ...rest }) => ({ ...rest, name: service.name })) };
  }

  /** Service an incoming signal belongs to: explicit id, `service` label, or integration default. */
  resolveByLabels(orgId: string, labels: Record<string, string>): string | null {
    const name = labels.service ?? labels.app ?? labels.job;
    return name ? this.byName(orgId, name)?.id ?? null : null;
  }
}
