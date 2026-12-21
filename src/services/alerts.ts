import { z } from 'zod';
import type { App } from '../app.js';
import { badRequest, notFound } from '../errors.js';
import { newId, now, parseJson } from '../util.js';
import type { DeliveryResult, Notification } from './notifier.js';

export const stepSchema = z.object({
  delayS: z.number().int().min(0).max(86_400),
  channelIds: z.array(z.string()).default([]),
  scheduleIds: z.array(z.string()).default([]),
});
export type Step = z.infer<typeof stepSchema>;

const urlConfig = z.object({ url: z.url(), secret: z.string().max(200).optional(), headers: z.record(z.string(), z.string()).optional() });
const CHANNEL_CONFIG: Record<string, z.ZodType<any>> = {
  webhook: urlConfig,
  slack: z.object({ url: z.url() }),
  discord: z.object({ url: z.url() }),
  teams: z.object({ url: z.url() }),
  email: z.object({ to: z.array(z.email()).min(1).max(20) }),
};

export class AlertService {
  constructor(private app: App) {
    app.bus.on((e) => {
      void this.handle(e.type, e.orgId, e.data).catch((err) => this.app.log.error('alert handler failed', { err, event: e.type }));
    });
  }
  private get db() { return this.app.db; }

  // ---- channels ---------------------------------------------------------------------
  private toChannel(r: any, reveal = false) {
    const cfg = parseJson<Record<string, any>>(r.config, {});
    if (!reveal && cfg.secret) cfg.secret = '********';
    return { id: r.id, name: r.name, type: r.type as string, config: cfg, enabled: !!r.enabled, isDefault: !!r.is_default, createdAt: r.created_at };
  }
  createChannel(orgId: string, i: { name: string; type: string; config: Record<string, any>; isDefault?: boolean; enabled?: boolean }) {
    const parsed = CHANNEL_CONFIG[i.type]?.safeParse(i.config);
    if (!parsed?.success) throw badRequest('Invalid channel config', parsed?.error.issues);
    const id = newId('chn');
    this.db.run('INSERT INTO channels (id,org_id,name,type,config,enabled,is_default,created_at) VALUES (?,?,?,?,?,?,?,?)',
      id, orgId, i.name, i.type, JSON.stringify(parsed.data), i.enabled ?? true, i.isDefault ?? false, now());
    return this.getChannel(orgId, id);
  }
  getChannel(orgId: string, id: string, reveal = false) {
    const r = this.db.get('SELECT * FROM channels WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Channel');
    return this.toChannel(r, reveal);
  }
  listChannels(orgId: string) { return this.db.all('SELECT * FROM channels WHERE org_id = ? ORDER BY created_at', orgId).map((r) => this.toChannel(r)); }
  updateChannel(orgId: string, id: string, i: { name?: string; config?: Record<string, any>; enabled?: boolean; isDefault?: boolean }) {
    const cur = this.getChannel(orgId, id, true);
    let config = cur.config;
    if (i.config) {
      const merged = { ...i.config };
      if (merged.secret === '********') merged.secret = cur.config.secret;
      const p = CHANNEL_CONFIG[cur.type]!.safeParse(merged);
      if (!p.success) throw badRequest('Invalid channel config', p.error.issues);
      config = p.data;
    }
    this.db.run('UPDATE channels SET name=?, config=?, enabled=?, is_default=? WHERE id=?', i.name ?? cur.name, JSON.stringify(config), i.enabled ?? cur.enabled, i.isDefault ?? cur.isDefault, id);
    return this.getChannel(orgId, id);
  }
  deleteChannel(orgId: string, id: string) {
    if (!this.db.run('DELETE FROM channels WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Channel');
  }
  async testChannel(orgId: string, id: string): Promise<DeliveryResult> {
    const ch = this.getChannel(orgId, id, true);
    return this.app.notifier.deliver(ch, { event: 'test', orgId, title: 'Vigil test notification', message: 'If you can read this, the channel works.' });
  }
  alertLog(orgId: string, limit: number, incidentId?: string) {
    return this.db.all(
      `SELECT id, incident_id AS incidentId, channel_id AS channelId, channel_type AS channelType, event, ts, status, attempts, detail
       FROM alert_log WHERE org_id = ? ${incidentId ? 'AND incident_id = ?' : ''} ORDER BY id DESC LIMIT ?`,
      ...(incidentId ? [orgId, incidentId, limit] : [orgId, limit]),
    );
  }

  // ---- escalation policies -------------------------------------------------------------
  private toPolicy(r: any) {
    return { id: r.id, name: r.name, steps: parseJson<Step[]>(r.steps, []), repeat: r.repeat, repeatDelayS: r.repeat_delay_s, createdAt: r.created_at };
  }
  private validateSteps(orgId: string, steps: Step[]) {
    for (const s of steps) {
      for (const c of s.channelIds) this.getChannel(orgId, c);
      for (const sc of s.scheduleIds) this.app.oncall.get(orgId, sc);
    }
  }
  createPolicy(orgId: string, i: { name: string; steps: Step[]; repeat?: number; repeatDelayS?: number }) {
    this.validateSteps(orgId, i.steps);
    const id = newId('pol');
    this.db.run('INSERT INTO policies (id,org_id,name,steps,repeat,repeat_delay_s,created_at) VALUES (?,?,?,?,?,?,?)',
      id, orgId, i.name, JSON.stringify(i.steps), i.repeat ?? 0, i.repeatDelayS ?? 300, now());
    return this.getPolicy(orgId, id);
  }
  getPolicy(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM policies WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Escalation policy');
    return this.toPolicy(r);
  }
  listPolicies(orgId: string) { return this.db.all('SELECT * FROM policies WHERE org_id = ? ORDER BY created_at', orgId).map((r) => this.toPolicy(r)); }
  updatePolicy(orgId: string, id: string, i: { name?: string; steps?: Step[]; repeat?: number; repeatDelayS?: number }) {
    const cur = this.getPolicy(orgId, id);
    if (i.steps) this.validateSteps(orgId, i.steps);
    this.db.run('UPDATE policies SET name=?, steps=?, repeat=?, repeat_delay_s=? WHERE id=?',
      i.name ?? cur.name, JSON.stringify(i.steps ?? cur.steps), i.repeat ?? cur.repeat, i.repeatDelayS ?? cur.repeatDelayS, id);
    return this.getPolicy(orgId, id);
  }
  deletePolicy(orgId: string, id: string) {
    this.db.run('UPDATE monitors SET policy_id = NULL WHERE policy_id = ? AND org_id = ?', id, orgId);
    if (!this.db.run('DELETE FROM policies WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Escalation policy');
  }

  // ---- event handling -------------------------------------------------------------------
  private async handle(type: string, orgId: string, data: Record<string, any>) {
    if (!['incident.opened', 'incident.acknowledged', 'incident.resolved'].includes(type)) return;
    const inc = this.db.get('SELECT * FROM incidents WHERE id = ?', data.incidentId);
    if (!inc) return;
    const monitor = inc.monitor_id ? this.app.monitors.getAny(inc.monitor_id) : null;
    if (monitor && this.app.monitors.isFlapping(monitor.id)) {
      this.app.incidents.addUpdate(orgId, inc.id, 'system', 'alert', `Notifications suppressed: monitor is flapping`);
      return;
    }
    const base = (event: string, message: string): Notification => ({
      event, orgId, incidentId: inc.id, title: inc.title, severity: inc.severity, message,
      monitor: monitor ? { id: monitor.id, name: monitor.name, target: monitor.target } : null,
      url: `${this.app.config.publicUrl}/#incident/${inc.id}`,
    });

    if (type === 'incident.opened') {
      const policyId = monitor?.policyId;
      if (policyId && this.db.get('SELECT 1 FROM policies WHERE id = ?', policyId)) {
        this.db.run('DELETE FROM escalation_runs WHERE incident_id = ?', inc.id);
        this.db.run('INSERT INTO escalation_runs (id,incident_id,policy_id,step_idx,next_at) VALUES (?,?,?,?,?)', newId('esc'), inc.id, policyId, 0, now());
        await this.processEscalations();
      } else {
        const defaults = this.db.all('SELECT * FROM channels WHERE org_id = ? AND is_default = 1 AND enabled = 1', orgId);
        await Promise.all(defaults.map((c) => this.app.notifier.deliver({ id: c.id, type: c.type, config: parseJson(c.config, {}) }, base('incident.opened', monitor?.lastMessage ?? 'Incident opened'))));
      }
      await this.notifySubscribers(inc, 'opened');
    } else {
      this.db.run("UPDATE escalation_runs SET state = 'cancelled' WHERE incident_id = ? AND state = 'pending'", inc.id);
      const used = this.db.all("SELECT DISTINCT channel_id FROM alert_log WHERE incident_id = ? AND status = 'delivered' AND event = 'incident.opened'", inc.id);
      const msg = type === 'incident.resolved' ? 'Incident resolved' : `Acknowledged by ${data.by}`;
      await Promise.all(used.map(async (u) => {
        const c = this.db.get('SELECT * FROM channels WHERE id = ? AND enabled = 1', u.channel_id);
        if (c) await this.app.notifier.deliver({ id: c.id, type: c.type, config: parseJson(c.config, {}) }, base(type, msg));
      }));
      if (type === 'incident.resolved') await this.notifySubscribers(inc, 'resolved');
    }
  }

  private async notifySubscribers(inc: any, phase: 'opened' | 'resolved') {
    if (!inc.public || !inc.monitor_id) return;
    const pages = this.db.all('SELECT id, title, components, slug FROM status_pages WHERE org_id = ? AND published = 1', inc.org_id)
      .filter((p) => parseJson<any[]>(p.components, []).some((c) => c.monitorId === inc.monitor_id));
    for (const p of pages) {
      for (const s of this.db.all('SELECT email, token FROM subscribers WHERE page_id = ? AND confirmed = 1', p.id)) {
        await this.app.notifier.email(inc.org_id, s.email, `[${p.title}] ${phase === 'opened' ? 'Incident' : 'Resolved'}: ${inc.title}`,
          `${inc.title}\nStatus: ${phase}\n\n${this.app.config.publicUrl}/status/${p.slug}\n\nUnsubscribe: ${this.app.config.publicUrl}/api/v1/public/unsubscribe/${s.token}`);
      }
    }
  }

  /** Durable escalation: executes due steps, then schedules the next one. Safe to call from every tick. */
  async processEscalations() {
    const due = this.db.all("SELECT * FROM escalation_runs WHERE state = 'pending' AND next_at <= ?", now());
    for (const run of due) {
      const inc = this.db.get('SELECT * FROM incidents WHERE id = ?', run.incident_id);
      const policy = this.db.get('SELECT * FROM policies WHERE id = ?', run.policy_id);
      if (!inc || !policy || inc.status !== 'open') {
        this.db.run("UPDATE escalation_runs SET state = 'cancelled' WHERE id = ?", run.id);
        continue;
      }
      const steps = parseJson<Step[]>(policy.steps, []);
      const step = steps[run.step_idx];
      // Claim the run before doing slow I/O so concurrent ticks cannot double-send.
      let nextIdx = run.step_idx + 1;
      let loops = run.loops;
      let nextAt: number | null = null;
      if (nextIdx < steps.length) nextAt = now() + steps[nextIdx]!.delayS * 1000;
      else if (loops < policy.repeat && steps.length) { loops++; nextIdx = 0; nextAt = now() + policy.repeat_delay_s * 1000; }
      this.db.run('UPDATE escalation_runs SET step_idx = ?, loops = ?, next_at = ?, state = ? WHERE id = ?', nextIdx, loops, nextAt ?? 0, nextAt ? 'pending' : 'done', run.id);
      if (!step) continue;

      const monitor = inc.monitor_id ? this.app.monitors.getAny(inc.monitor_id) : null;
      const onCall: Array<{ name: string; email: string }> = [];
      for (const sid of step.scheduleIds) {
        const u = this.app.oncall.currentUser(inc.org_id, sid);
        if (u) onCall.push({ name: u.name, email: u.email });
      }
      const n: Notification = {
        event: 'incident.opened', orgId: inc.org_id, incidentId: inc.id, title: inc.title, severity: inc.severity,
        message: `${monitor?.lastMessage ?? 'Incident opened'} (escalation step ${run.step_idx + 1}/${steps.length})`,
        monitor: monitor ? { id: monitor.id, name: monitor.name, target: monitor.target } : null, onCall,
        url: `${this.app.config.publicUrl}/#incident/${inc.id}`,
      };
      for (const cid of step.channelIds) {
        const c = this.db.get('SELECT * FROM channels WHERE id = ? AND enabled = 1', cid);
        if (c) await this.app.notifier.deliver({ id: c.id, type: c.type, config: parseJson(c.config, {}) }, n);
      }
      for (const u of onCall) await this.app.notifier.email(inc.org_id, u.email, `[Vigil] On-call page: ${inc.title}`, `${n.message}\n${n.url}`);
      this.app.incidents.addUpdate(inc.org_id, inc.id, 'system', 'alert',
        `Escalation step ${run.step_idx + 1} executed (${step.channelIds.length} channel(s), ${onCall.length} on-call user(s))`);
    }
  }
}
