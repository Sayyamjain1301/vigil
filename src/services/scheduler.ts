import type { App } from '../app.js';
import { runCheck, type CheckOutcome } from '../checkers.js';
import type { Monitor } from './monitors.js';
import { DAY, now } from '../util.js';

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private inflight = new Set<string>();
  private ticking = false;
  private lastPrune = 0;

  constructor(private app: App) {}
  private get db() { return this.app.db; }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.app.config.schedulerTickMs);
    this.timer.unref();
    this.app.log.info('scheduler started', { tickMs: this.app.config.schedulerTickMs });
  }
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.inflight.size) await new Promise((r) => setTimeout(r, 25));
  }

  /** Resolves when no checks are in flight (used by tests and shutdown). */
  async idle() { while (this.inflight.size || this.escalating) await new Promise((r) => setTimeout(r, 5)); }

  private escalating = false;
  private lastSweep = 0;

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const t = now();
      const due = this.db.all(
        `SELECT * FROM monitors WHERE paused = 0 AND (last_checked_at IS NULL OR last_checked_at + interval_s * 1000 <= ?) ORDER BY COALESCE(last_checked_at,0) LIMIT ?`,
        t, this.app.config.maxConcurrentChecks * 4,
      );
      for (const row of due) {
        if (this.inflight.size >= this.app.config.maxConcurrentChecks) break;
        if (this.inflight.has(row.id)) continue;
        // Run independently so one slow check never delays the others.
        this.runMonitor(this.app.monitors.toMonitor(row), row).catch((e) => this.app.log.error('check failed', { monitor: row.id, err: e }));
      }
      if (t - this.lastSweep >= 15_000) {
        this.lastSweep = t;
        try { this.app.signals.sweepStale(); this.app.reliability.sweepBurn(); this.app.response.sweepSeverityBumps(); }
        catch (e) { this.app.log.error('periodic sweep failed', { err: e }); }
      }
      // Escalations do slow I/O (webhook retries): never block the check loop on them.
      if (!this.escalating) {
        this.escalating = true;
        this.app.alerts.processEscalations()
          .catch((e) => this.app.log.error('escalation failed', { err: e }))
          .finally(() => { this.escalating = false; });
      }
      if (t - this.lastPrune > 3_600_000) {
        this.lastPrune = t;
        this.app.retention.prune();
      }
    } catch (e) {
      this.app.log.error('scheduler tick failed', { err: e });
    } finally {
      this.ticking = false;
    }
  }

  /** Executes one check cycle for a monitor (used by the scheduler and by "check now"). */
  async runMonitor(m: Monitor, row?: any): Promise<CheckOutcome> {
    this.inflight.add(m.id);
    this.db.run('UPDATE monitors SET last_checked_at = ? WHERE id = ?', now(), m.id);
    try {
      let outcome: CheckOutcome;
      if (m.type === 'heartbeat') {
        const last = (row ?? this.db.get('SELECT heartbeat_last_at FROM monitors WHERE id = ?', m.id))?.heartbeat_last_at ?? m.createdAt;
        const deadline = last + m.intervalS * 1000 + (m.config.graceS ?? 30) * 1000;
        outcome = now() > deadline
          ? { status: 'down', latencyMs: 0, message: `No heartbeat received for ${Math.round((now() - last) / 1000)}s` }
          : { status: 'up', latencyMs: 0, message: 'Heartbeat on schedule' };
      } else {
        outcome = await runCheck({ type: m.type as any, target: m.target, config: m.config, timeoutMs: m.timeoutMs }, { allowPrivate: this.app.config.allowPrivateTargets });
      }
      await this.processResult(m, outcome);
      return outcome;
    } finally {
      this.inflight.delete(m.id);
    }
  }

  async checkNow(orgId: string, monitorId: string) {
    return this.runMonitor(this.app.monitors.get(orgId, monitorId));
  }

  /** Core state machine: debounce with retries, record state changes, emit domain events. */
  async processResult(m: Monitor, o: CheckOutcome) {
    const fresh = this.db.get('SELECT status, consecutive_failures FROM monitors WHERE id = ?', m.id);
    if (!fresh) return;
    const t = now();
    const maintenance = this.app.monitors.inMaintenance(m.orgId, m.id, t);
    this.db.run(
      'INSERT INTO check_results (monitor_id, ts, status, latency_ms, status_code, message, maintenance) VALUES (?,?,?,?,?,?,?)',
      m.id, t, o.status, o.latencyMs, o.statusCode ?? null, o.message, maintenance,
    );
    let failures = fresh.consecutive_failures as number;
    let next: string = fresh.status;
    if (o.status === 'down') {
      failures++;
      if (failures > m.retries) next = maintenance ? 'maintenance' : 'down';
    } else {
      failures = 0;
      next = maintenance ? 'maintenance' : o.status;
    }
    this.db.run('UPDATE monitors SET consecutive_failures = ?, last_message = ? WHERE id = ?', failures, o.message, m.id);
    if (next === fresh.status) return;

    this.db.run('UPDATE monitors SET status = ?, last_status_change = ? WHERE id = ?', next, t, m.id);
    this.db.run('INSERT INTO state_changes (monitor_id, ts, from_status, to_status, message) VALUES (?,?,?,?,?)', m.id, t, fresh.status, next, o.message);
    const data = { monitorId: m.id, name: m.name, from: fresh.status, to: next, message: o.message, latencyMs: o.latencyMs };
    this.app.bus.emit({ type: 'monitor.status_changed', orgId: m.orgId, data });
    if (next === 'down') this.app.bus.emit({ type: 'monitor.down', orgId: m.orgId, data });
    else if (fresh.status === 'down' && (next === 'up' || next === 'degraded')) this.app.bus.emit({ type: 'monitor.recovered', orgId: m.orgId, data });
    else if (next === 'degraded') this.app.bus.emit({ type: 'monitor.degraded', orgId: m.orgId, data });
  }
}
