import type { App } from '../app.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { newId, now, parseJson } from '../util.js';

export interface Restriction { days?: number[]; startHour?: number; endHour?: number; utcOffsetMin?: number }
export interface Rotation { startAt: number; shiftHours: number; userIds: string[]; restrictions?: Restriction }
export interface Override { userId: string; from: number; to: number }
export interface Layer { name: string; rotation: Rotation; restrictions?: Restriction }

const STEP = 15 * 60_000;

/** Pure function: who is on call at time `at` for a single rotation. Overrides win over the rotation. */
export function onCallUser(rotation: Rotation, overrides: Override[], at: number): string | null {
  const o = overrides.find((x) => x.from <= at && at < x.to);
  if (o) return o.userId;
  return rotationUser(rotation, at);
}
function rotationUser(rotation: Rotation, at: number): string | null {
  if (!rotation.userIds.length) return null;
  const shiftMs = rotation.shiftHours * 3_600_000;
  const idx = at < rotation.startAt ? 0 : Math.floor((at - rotation.startAt) / shiftMs) % rotation.userIds.length;
  return rotation.userIds[idx]!;
}

/** Is a layer's time restriction (e.g. weekdays 09-17 in UTC+5:30) in force at `at`? */
export function restrictionActive(r: Restriction | undefined, at: number): boolean {
  if (!r) return true;
  const d = new Date(at + (r.utcOffsetMin ?? 0) * 60_000);
  if (r.days?.length && !r.days.includes(d.getUTCDay())) return false;
  if (r.startHour !== undefined && r.endHour !== undefined) {
    const h = d.getUTCHours() + d.getUTCMinutes() / 60;
    return r.startHour < r.endHour ? h >= r.startHour && h < r.endHour : h >= r.startHour || h < r.endHour;
  }
  return true;
}

/** Layered resolution: overrides first, then the highest-priority active layer, then the base rotation. */
export function resolveOnCall(base: Rotation, layers: Layer[], overrides: Override[], at: number): string | null {
  const o = overrides.find((x) => x.from <= at && at < x.to);
  if (o) return o.userId;
  for (let i = layers.length - 1; i >= 0; i--) {
    const l = layers[i]!;
    if (restrictionActive(l.restrictions, at)) { const u = rotationUser(l.rotation, at); if (u) return u; }
  }
  return restrictionActive(base.restrictions, at) ? rotationUser(base, at) : null;
}

const icsEscape = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsDate = (t: number) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export class OnCallService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  private parts(r: any) {
    return {
      rotation: parseJson<Rotation>(r.rotation, { startAt: 0, shiftHours: 24, userIds: [] }),
      layers: parseJson<Layer[]>(r.layers, []),
      overrides: parseJson<Override[]>(r.overrides, []),
    };
  }
  private toSchedule(r: any) {
    const { rotation, layers, overrides } = this.parts(r);
    const cur = resolveOnCall(rotation, layers, overrides, now());
    return { id: r.id as string, name: r.name as string, rotation, layers, overrides, onCallNow: cur, createdAt: r.created_at as number };
  }
  private assertMembers(orgId: string, ids: string[]) {
    for (const u of ids) if (!this.app.accounts.roleOf(orgId, u)) throw badRequest(`User ${u} is not a member of this organisation`);
  }
  private assertLayers(orgId: string, layers: Layer[]) { for (const l of layers) this.assertMembers(orgId, l.rotation.userIds); }

  create(orgId: string, i: { name: string; rotation: Rotation; layers?: Layer[] }) {
    this.assertMembers(orgId, i.rotation.userIds);
    this.assertLayers(orgId, i.layers ?? []);
    const id = newId('sch');
    this.db.run('INSERT INTO schedules (id,org_id,name,rotation,layers,created_at) VALUES (?,?,?,?,?,?)', id, orgId, i.name, JSON.stringify(i.rotation), JSON.stringify(i.layers ?? []), now());
    return this.get(orgId, id);
  }
  get(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM schedules WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Schedule');
    return this.toSchedule(r);
  }
  list(orgId: string) { return this.db.all('SELECT * FROM schedules WHERE org_id = ? ORDER BY created_at', orgId).map((r) => this.toSchedule(r)); }
  update(orgId: string, id: string, i: { name?: string; rotation?: Rotation; layers?: Layer[] }) {
    const cur = this.get(orgId, id);
    if (i.rotation) this.assertMembers(orgId, i.rotation.userIds);
    if (i.layers) this.assertLayers(orgId, i.layers);
    this.db.run('UPDATE schedules SET name = ?, rotation = ?, layers = ? WHERE id = ?', i.name ?? cur.name, JSON.stringify(i.rotation ?? cur.rotation), JSON.stringify(i.layers ?? cur.layers), id);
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

  /** Contiguous "who is on call" segments between two instants, honouring layers, restrictions and overrides. */
  segments(orgId: string, id: string, from: number, to: number): Array<{ from: number; to: number; userId: string | null }> {
    const s = this.get(orgId, id);
    const out: Array<{ from: number; to: number; userId: string | null }> = [];
    let t = from;
    while (t < to) {
      const next = Math.min(to, (Math.floor(t / STEP) + 1) * STEP);
      const u = resolveOnCall(s.rotation, s.layers, s.overrides, t);
      const last = out[out.length - 1];
      if (last && last.userId === u) last.to = next; else out.push({ from: t, to: next, userId: u });
      t = next;
    }
    return out;
  }

  /** Upcoming shift handovers for calendar display. */
  upcoming(orgId: string, id: string, count: number) {
    const s = this.get(orgId, id);
    const t0 = now();
    if (s.layers.length) return this.segments(orgId, id, t0, t0 + 90 * 86_400_000).slice(0, count);
    const shiftMs = s.rotation.shiftHours * 3_600_000;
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

  /** Who is on call right now, across every schedule, with the latest hand-off note. */
  whoIsOnCall(orgId: string) {
    const t = now();
    return this.list(orgId).map((s) => {
      const u = s.onCallNow ? this.app.accounts.getUser(s.onCallNow) : null;
      const seg = this.segments(orgId, s.id, t, t + 14 * 86_400_000).find((x) => x.userId !== s.onCallNow);
      const note = this.db.get('SELECT message, author_id AS authorId, ts FROM handoff_notes WHERE schedule_id = ? ORDER BY ts DESC LIMIT 1', s.id);
      return { scheduleId: s.id, schedule: s.name, user: u ? { id: u.id, name: u.name, email: u.email } : null, until: seg?.from ?? null, handoffNote: note ?? null };
    });
  }

  /** Windows in the next N days that nobody is on call. */
  coverageGaps(orgId: string, id: string, days = 30) {
    const t = now();
    const gaps = this.segments(orgId, id, t, t + days * 86_400_000).filter((s) => s.userId === null);
    return { scheduleId: id, days, gaps: gaps.map((g) => ({ from: g.from, to: g.to, hours: +((g.to - g.from) / 3_600_000).toFixed(2) })), coveredPct: +(100 - (gaps.reduce((a, g) => a + (g.to - g.from), 0) / (days * 86_400_000)) * 100).toFixed(2) };
  }

  /** iCalendar feed so shifts show up in Google / Apple / Outlook calendars. */
  ics(orgId: string, id: string, days = 60) {
    const s = this.get(orgId, id);
    const t = now();
    const ev = this.segments(orgId, id, t, t + days * 86_400_000).filter((x) => x.userId).map((x) => {
      const u = this.app.accounts.getUser(x.userId!);
      return ['BEGIN:VEVENT', `UID:${id}-${x.from}@vigil`, `DTSTAMP:${icsDate(t)}`, `DTSTART:${icsDate(x.from)}`, `DTEND:${icsDate(x.to)}`, `SUMMARY:${icsEscape(`On call: ${u?.name ?? x.userId} (${s.name})`)}`, 'END:VEVENT'].join('\r\n');
    });
    return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Vigil//On-call//EN', `X-WR-CALNAME:${icsEscape(`On-call: ${s.name}`)}`, ...ev, 'END:VCALENDAR'].join('\r\n') + '\r\n';
  }

  // ---- shift swaps -------------------------------------------------------------------------------
  private toSwap(r: any) { return { id: r.id as string, scheduleId: r.schedule_id as string, fromUser: r.from_user as string, toUser: r.to_user as string | null, startsAt: r.starts_at as number, endsAt: r.ends_at as number, status: r.status as string, note: r.note as string | null, decidedBy: r.decided_by as string | null, createdAt: r.created_at as number }; }
  requestSwap(orgId: string, scheduleId: string, i: { fromUser: string; toUser?: string | null; startsAt: number; endsAt: number; note?: string }) {
    const s = this.get(orgId, scheduleId);
    if (i.endsAt <= i.startsAt) throw badRequest('endsAt must be after startsAt');
    this.assertMembers(orgId, [i.fromUser, ...(i.toUser ? [i.toUser] : [])]);
    if (i.toUser === i.fromUser) throw badRequest('Cannot swap with yourself');
    if (resolveOnCall(s.rotation, s.layers, s.overrides, i.startsAt) !== i.fromUser) throw badRequest('The requesting user is not on call at the start of that window');
    const id = newId('swp');
    this.db.run('INSERT INTO shift_swaps (id,org_id,schedule_id,from_user,to_user,starts_at,ends_at,note,created_at) VALUES (?,?,?,?,?,?,?,?,?)', id, orgId, scheduleId, i.fromUser, i.toUser ?? null, i.startsAt, i.endsAt, i.note ?? null, now());
    this.app.bus.emit({ type: 'oncall.swap_requested', orgId, data: { swapId: id, scheduleId, fromUser: i.fromUser, toUser: i.toUser ?? null } });
    return this.getSwap(orgId, id);
  }
  getSwap(orgId: string, id: string) { const r = this.db.get('SELECT * FROM shift_swaps WHERE id = ? AND org_id = ?', id, orgId); if (!r) throw notFound('Swap request'); return this.toSwap(r); }
  listSwaps(orgId: string, status?: string) { return this.db.all(`SELECT * FROM shift_swaps WHERE org_id = ? ${status ? 'AND status = ?' : ''} ORDER BY created_at DESC LIMIT 200`, ...(status ? [orgId, status] : [orgId])).map((r) => this.toSwap(r)); }
  decideSwap(orgId: string, id: string, userId: string, decision: 'accept' | 'decline' | 'cancel') {
    const sw = this.getSwap(orgId, id);
    if (sw.status !== 'pending') throw badRequest(`Swap is already ${sw.status}`);
    if (decision === 'cancel') {
      if (sw.fromUser !== userId) throw forbidden('Only the requester can cancel');
      this.db.run("UPDATE shift_swaps SET status = 'cancelled', decided_by = ? WHERE id = ?", userId, id);
    } else {
      if (sw.toUser && sw.toUser !== userId) throw forbidden('This swap was offered to someone else');
      if (userId === sw.fromUser) throw badRequest('You cannot accept your own request');
      if (decision === 'decline') this.db.run("UPDATE shift_swaps SET status = 'declined', decided_by = ? WHERE id = ?", userId, id);
      else {
        this.addOverride(orgId, sw.scheduleId, { userId, from: sw.startsAt, to: sw.endsAt });
        this.db.run("UPDATE shift_swaps SET status = 'accepted', to_user = ?, decided_by = ? WHERE id = ?", userId, userId, id);
      }
    }
    return this.getSwap(orgId, id);
  }

  // ---- hand-off notes ---------------------------------------------------------------------------------
  addHandoff(orgId: string, scheduleId: string, authorId: string, message: string) {
    this.get(orgId, scheduleId);
    const id = newId('hof');
    this.db.run('INSERT INTO handoff_notes (id,org_id,schedule_id,author_id,message,ts) VALUES (?,?,?,?,?,?)', id, orgId, scheduleId, authorId, message, now());
    return { id };
  }
  listHandoffs(orgId: string, scheduleId: string, limit = 20) {
    this.get(orgId, scheduleId);
    return this.db.all('SELECT id, author_id AS authorId, message, ts FROM handoff_notes WHERE schedule_id = ? ORDER BY ts DESC LIMIT ?', scheduleId, limit);
  }

  // ---- contact methods (how a person wants to be reached when paged) ----------------------------------
  addContact(userId: string, i: { kind: 'email' | 'webhook'; target: string }) {
    if (i.kind === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(i.target)) throw badRequest('Invalid email address');
    if (i.kind === 'webhook') { try { if (!['http:', 'https:'].includes(new URL(i.target).protocol)) throw 0; } catch { throw badRequest('Webhook target must be an http(s) URL'); } }
    const id = newId('cm');
    this.db.run('INSERT INTO contact_methods (id,user_id,kind,target,created_at) VALUES (?,?,?,?,?)', id, userId, i.kind, i.target, now());
    return { id, ...i, enabled: true };
  }
  listContacts(userId: string) { return this.db.all('SELECT id, kind, target, enabled FROM contact_methods WHERE user_id = ? ORDER BY created_at', userId); }
  deleteContact(userId: string, id: string) { if (!this.db.run('DELETE FROM contact_methods WHERE id = ? AND user_id = ?', id, userId).changes) throw notFound('Contact method'); }

  recordPage(orgId: string, userId: string, scheduleId: string | null, incidentId: string) {
    this.db.run('INSERT INTO oncall_pages (org_id,user_id,schedule_id,incident_id,ts) VALUES (?,?,?,?,?)', orgId, userId, scheduleId, incidentId, now());
  }

  /** Fairness report: hours on call and pages (incl. out-of-hours) per person. */
  load(orgId: string, days = 30) {
    const t = now(); const from = t - days * 86_400_000;
    const hours = new Map<string, number>();
    for (const s of this.list(orgId)) for (const seg of this.segments(orgId, s.id, from, t)) if (seg.userId) hours.set(seg.userId, (hours.get(seg.userId) ?? 0) + (seg.to - seg.from) / 3_600_000);
    const pages = this.db.all('SELECT user_id, ts FROM oncall_pages WHERE org_id = ? AND ts >= ?', orgId, from);
    const ids = new Set([...hours.keys(), ...pages.map((p) => p.user_id as string)]);
    const users = [...ids].map((id) => {
      const u = this.app.accounts.getUser(id);
      const mine = pages.filter((p) => p.user_id === id);
      return { userId: id, name: u?.name ?? id, shiftHours: +(hours.get(id) ?? 0).toFixed(1), pages: mine.length, offHoursPages: mine.filter((p) => { const h = new Date(p.ts).getUTCHours(); return h < 6 || h >= 22; }).length };
    }).sort((a, b) => b.shiftHours - a.shiftHours);
    const total = users.reduce((a, u) => a + u.shiftHours, 0);
    const fair = users.length > 1 && total ? +(100 - (Math.max(...users.map((u) => u.shiftHours)) - Math.min(...users.map((u) => u.shiftHours))) / total * 100).toFixed(1) : 100;
    return { windowDays: days, users, fairnessScore: fair };
  }
}
