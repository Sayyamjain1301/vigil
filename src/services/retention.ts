import type { App } from '../app.js';
import { DAY, now } from '../util.js';

export class RetentionService {
  constructor(private app: App) {}
  /** Prunes aged check results, state changes, alert logs, audit logs and the outbox. */
  prune(days = this.app.config.retentionDays) {
    const cutoff = now() - days * DAY;
    const db = this.app.db;
    const out = {
      checkResults: db.run('DELETE FROM check_results WHERE ts < ?', cutoff).changes,
      stateChanges: db.run('DELETE FROM state_changes WHERE ts < ?', cutoff).changes,
      alertLog: db.run('DELETE FROM alert_log WHERE ts < ?', cutoff).changes,
      auditLog: db.run('DELETE FROM audit_log WHERE ts < ?', cutoff).changes,
      outbox: db.run('DELETE FROM outbox WHERE ts < ?', cutoff).changes,
      escalationRuns: db.run("DELETE FROM escalation_runs WHERE state != 'pending'").changes,
    };
    this.app.log.info('retention prune', out);
    return out;
  }
}
