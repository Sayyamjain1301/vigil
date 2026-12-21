import type { App } from '../app.js';
import { now, parseJson } from '../util.js';

export class AuditService {
  constructor(private app: App) {}
  record(orgId: string, actor: string, action: string, entity: string, entityId?: string | null, meta: Record<string, unknown> = {}) {
    this.app.db.run(
      'INSERT INTO audit_log (org_id, actor, action, entity, entity_id, ts, meta) VALUES (?,?,?,?,?,?,?)',
      orgId, actor, action, entity, entityId ?? null, now(), JSON.stringify(meta),
    );
  }
  list(orgId: string, q: { entity?: string; actor?: string; action?: string; before?: number; limit: number }) {
    const where = ['org_id = ?'];
    const p: unknown[] = [orgId];
    if (q.entity) (where.push('entity = ?'), p.push(q.entity));
    if (q.actor) (where.push('actor = ?'), p.push(q.actor));
    if (q.action) (where.push('action = ?'), p.push(q.action));
    if (q.before) (where.push('id < ?'), p.push(q.before));
    const rows = this.app.db.all(`SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...p, q.limit);
    return rows.map((r) => ({ id: r.id, actor: r.actor, action: r.action, entity: r.entity, entityId: r.entity_id, ts: r.ts, meta: parseJson(r.meta, {}) }));
  }
}
