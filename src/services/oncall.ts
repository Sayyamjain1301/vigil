import type { App } from '../app.js';
import { badRequest, notFound } from '../errors.js';
import { newId, now, parseJson } from '../util.js';

export interface Rotation { startAt: number; shiftHours: number; userIds: string[] }
export interface Override { userId: string; from: number; to: number }

/** Pure function: who is on call at time `at`. Overrides win over the rotation. */
export function onCallUser(rotation: Rotation, overrides: Override[], at: number): string | null {
  const o = overrides.find((x) => x.from <= at && at < x.to);
  if (o) return o.userId;
  if (!rotation.userIds.length) return null;
  const shiftMs = rotation.shiftHours * 3_600_000;
  const idx = at < rotation.startAt ? 0 : Math.floor((at - rotation.startAt) / shiftMs) % rotation.userIds.length;
  return rotation.userIds[idx]!;
}

export class OnCallService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  private toSchedule(r: any) {
    const rotation = parseJson<Rotation>(r.rotation, { startAt: 0, shiftHours: 24, userIds: [] });
    const overrides = parseJson<Override[]>(r.overrides, []);
    const cur = onCallUser(rotation, overrides, now());
    return { id: r.id, name: r.name, rotation, overrides, onCallNow: cur, createdAt: r.created_at };
  }
  private assertMembers(orgId: string, ids: string[]) {
    for (const u of ids) if (!this.app.accounts.roleOf(orgId, u)) throw badRequest(`User ${u} is not a member of this organisation`);
  }
  create(orgId: string, i: { name: string; rotation: Rotation }) {
    this.assertMembers(orgId, i.rotation.userIds);
    const id = newId('sch');
    this.db.run('INSERT INTO schedules (id,org_id,name,rotation,created_at) VALUES (?,?,?,?,?)', id, orgId, i.name, JSON.stringify(i.rotation), now());
    return this.get(orgId, id);
  }
  get(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM schedules WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Schedule');
    return this.toSchedule(r);
  }
  list(orgId: string) { return this.db.all('SELECT * FROM schedules WHERE org_id = ? ORDER BY created_at', orgId).map((r) => this.toSchedule(r)); }
  update(orgId: string, id: string, i: { name?: string; rotation?: Rotation }) {
    const cur = this.get(orgId, id);
    if (i.rotation) this.assertMembers(orgId, i.rotation.userIds);
    this.db.run('UPDATE schedules SET name = ?, rotation = ? WHERE id = ?', i.name ?? cur.name, JSON.stringify(i.rotation ?? cur.rotation), id);
    return this.get(orgId, id);
  }
  delete(orgId: string, id: string) {
    if (!this.db.run('DELETE FROM schedules WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Schedule');
  }
  addOverride(orgId: string, id: string, o: Override) {
    const cur = this.get(orgId, id);
    if (o.to <= o.from) throw badRequest('Override end must be after start');
    this.assertMembers(orgId, [o.userId]);
    this.db.run('UPDATE schedules SET overrides = ? WHERE id = ?', JSON.stringify([...cur.overrides, o]), id);
    return this.get(orgId, id);
  }
  /** Upcoming shift handovers for calendar display. */
  upcoming(orgId: string, id: string, count: number) {
    const s = this.get(orgId, id);
    const shiftMs = s.rotation.shiftHours * 3_600_000;
    const t0 = now();
    const first = Math.max(0, Math.floor((t0 - s.rotation.startAt) / shiftMs));
    return Array.from({ length: count }, (_, i) => {
      const from = s.rotation.startAt + (first + i) * shiftMs;
      return { from, to: from + shiftMs, userId: onCallUser(s.rotation, s.overrides, Math.max(from, t0)) };
    });
  }
  currentUser(orgId: string, id: string) {
    const u = this.get(orgId, id).onCallNow;
    return u ? this.app.accounts.getUser(u) : undefined;
  }
}
