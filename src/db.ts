import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Row = Record<string, any>;

const MIGRATIONS: string[] = [
  `
CREATE TABLE users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  token_version INTEGER NOT NULL DEFAULT 0, failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
CREATE TABLE memberships (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (org_id, user_id)
);
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL,
  prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, created_by TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER, expires_at INTEGER, revoked_at INTEGER
);
CREATE TABLE channels (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL, type TEXT NOT NULL,
  config TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE schedules (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL,
  rotation TEXT NOT NULL, overrides TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
);
CREATE TABLE policies (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL,
  steps TEXT NOT NULL, repeat INTEGER NOT NULL DEFAULT 0, repeat_delay_s INTEGER NOT NULL DEFAULT 300, created_at INTEGER NOT NULL
);
CREATE TABLE monitors (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL, type TEXT NOT NULL,
  target TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}', interval_s INTEGER NOT NULL, timeout_ms INTEGER NOT NULL,
  retries INTEGER NOT NULL DEFAULT 0, severity TEXT NOT NULL DEFAULT 'major', status TEXT NOT NULL DEFAULT 'unknown',
  paused INTEGER NOT NULL DEFAULT 0, tags TEXT NOT NULL DEFAULT '[]', group_name TEXT, policy_id TEXT,
  heartbeat_token TEXT UNIQUE, heartbeat_last_at INTEGER, consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER, last_status_change INTEGER, last_message TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX idx_monitors_org ON monitors(org_id);
CREATE TABLE check_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL, status TEXT NOT NULL, latency_ms INTEGER, status_code INTEGER, message TEXT, maintenance INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_results_monitor_ts ON check_results(monitor_id, ts);
CREATE TABLE state_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL, from_status TEXT NOT NULL, to_status TEXT NOT NULL, message TEXT
);
CREATE INDEX idx_state_monitor_ts ON state_changes(monitor_id, ts);
CREATE TABLE incidents (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, monitor_id TEXT REFERENCES monitors(id) ON DELETE SET NULL,
  title TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, dedupe_key TEXT,
  event_count INTEGER NOT NULL DEFAULT 1, assignee_id TEXT, public INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, acknowledged_at INTEGER, resolved_at INTEGER, postmortem TEXT
);
CREATE INDEX idx_incidents_org ON incidents(org_id, status);
CREATE TABLE incident_updates (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL
);
CREATE TABLE escalation_runs (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE, policy_id TEXT NOT NULL,
  step_idx INTEGER NOT NULL, loops INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE alert_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, incident_id TEXT, channel_id TEXT, channel_type TEXT,
  event TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1, detail TEXT
);
CREATE INDEX idx_alert_org ON alert_log(org_id, ts);
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT, to_addr TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
  ts INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued'
);
CREATE TABLE maintenance_windows (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL,
  starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, monitor_ids TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
);
CREATE TABLE status_pages (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', components TEXT NOT NULL DEFAULT '[]', published INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE subscribers (
  id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE, email TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE, confirmed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE(page_id, email)
);
CREATE TABLE slos (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  name TEXT NOT NULL, target REAL NOT NULL, window_days INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  entity TEXT NOT NULL, entity_id TEXT, ts INTEGER NOT NULL, meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_org ON audit_log(org_id, ts);
`,
  `
-- v1.1: incident-response platform ---------------------------------------------
CREATE TABLE teams (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  policy_id TEXT, created_at INTEGER NOT NULL, UNIQUE(org_id, name)
);
CREATE TABLE team_members (team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', PRIMARY KEY (team_id, user_id));
CREATE TABLE services (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  tier INTEGER NOT NULL DEFAULT 3, team_id TEXT, runbook_url TEXT, repo_url TEXT, tags TEXT NOT NULL DEFAULT '[]', links TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL, UNIQUE(org_id, name)
);
CREATE TABLE service_deps (service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE, depends_on_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE, PRIMARY KEY (service_id, depends_on_id));
ALTER TABLE monitors ADD COLUMN service_id TEXT;
ALTER TABLE incidents ADD COLUMN service_id TEXT;
ALTER TABLE incidents ADD COLUMN policy_id TEXT;
ALTER TABLE incidents ADD COLUMN labels TEXT NOT NULL DEFAULT '[]';
ALTER TABLE incidents ADD COLUMN roles TEXT NOT NULL DEFAULT '{}';
ALTER TABLE incidents ADD COLUMN conference_url TEXT;
ALTER TABLE incidents ADD COLUMN public_state TEXT NOT NULL DEFAULT 'investigating';
ALTER TABLE incidents ADD COLUMN merged_into TEXT;
ALTER TABLE incidents ADD COLUMN last_bump_at INTEGER;
ALTER TABLE incident_updates ADD COLUMN internal INTEGER NOT NULL DEFAULT 0;
CREATE TABLE integrations (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL, kind TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL, service_id TEXT, default_severity TEXT NOT NULL DEFAULT 'major', stale_after_min INTEGER, enabled INTEGER NOT NULL DEFAULT 1,
  received INTEGER NOT NULL DEFAULT 0, last_received_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE alerts (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, integration_id TEXT, fingerprint TEXT NOT NULL, source TEXT NOT NULL,
  title TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '{}', annotations TEXT NOT NULL DEFAULT '{}',
  count INTEGER NOT NULL DEFAULT 1, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, resolved_at INTEGER, incident_id TEXT, service_id TEXT,
  note TEXT, stale_after_min INTEGER
);
CREATE INDEX idx_alerts_org ON alerts(org_id, status, last_at);
CREATE INDEX idx_alerts_fp ON alerts(org_id, fingerprint);
CREATE INDEX idx_alerts_incident ON alerts(incident_id);
CREATE TABLE silences (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, matchers TEXT NOT NULL, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
  comment TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE alert_rules (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL, kind TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
  spec TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
ALTER TABLE schedules ADD COLUMN layers TEXT NOT NULL DEFAULT '[]';
CREATE TABLE shift_swaps (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  from_user TEXT NOT NULL, to_user TEXT, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', note TEXT, created_at INTEGER NOT NULL, decided_by TEXT
);
CREATE TABLE handoff_notes (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL, message TEXT NOT NULL, ts INTEGER NOT NULL
);
CREATE TABLE contact_methods (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, target TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE oncall_pages (id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, user_id TEXT NOT NULL, schedule_id TEXT, incident_id TEXT, ts INTEGER NOT NULL);
CREATE INDEX idx_pages_org ON oncall_pages(org_id, ts);
CREATE TABLE runbooks (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, title TEXT NOT NULL, body TEXT NOT NULL, service_id TEXT,
  match TEXT NOT NULL DEFAULT '{}', tags TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE playbooks (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL, steps TEXT NOT NULL,
  severities TEXT NOT NULL DEFAULT '[]', service_id TEXT, auto_apply INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE incident_tasks (
  id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE, title TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER, done_by TEXT
);
CREATE TABLE incident_templates (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, name TEXT NOT NULL, title TEXT NOT NULL,
  severity TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', labels TEXT NOT NULL DEFAULT '[]', service_id TEXT, playbook_id TEXT, public INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE action_items (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  title TEXT NOT NULL, owner_id TEXT, due_at INTEGER, done_at INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX idx_actions_org ON action_items(org_id, done_at);
CREATE TABLE deployments (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, service_id TEXT, service TEXT NOT NULL, version TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'production', url TEXT, actor TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'success', meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_deploy_org ON deployments(org_id, ts);
CREATE TABLE event_slos (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, service_id TEXT, name TEXT NOT NULL, target REAL NOT NULL,
  window_days INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE sli_events (slo_id TEXT NOT NULL REFERENCES event_slos(id) ON DELETE CASCADE, bucket INTEGER NOT NULL, good INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (slo_id, bucket));
ALTER TABLE slos ADD COLUMN burn_alerts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE slos ADD COLUMN service_id TEXT;
CREATE TABLE event_subscriptions (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, url TEXT NOT NULL, secret TEXT, events TEXT NOT NULL DEFAULT '["*"]',
  enabled INTEGER NOT NULL DEFAULT 1, last_status TEXT, last_at INTEGER, failures INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE invitations (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, email TEXT NOT NULL, role TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, invited_by TEXT NOT NULL, expires_at INTEGER NOT NULL, accepted_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE password_resets (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE org_settings (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE, ip_allowlist TEXT NOT NULL DEFAULT '[]', auto_escalate_min INTEGER NOT NULL DEFAULT 0,
  freeze_burn_pct REAL NOT NULL DEFAULT 100
);
`,
];

export class DB {
  raw: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
    this.migrate();
  }
  private migrate() {
    const cur = (this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    for (let v = cur; v < MIGRATIONS.length; v++) {
      this.tx(() => {
        this.raw.exec(MIGRATIONS[v]!);
        this.raw.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }
  private norm(p: unknown[]) {
    return p.map((x) => (x === undefined ? null : typeof x === 'boolean' ? (x ? 1 : 0) : x)) as any[];
  }
  get<T = Row>(sql: string, ...p: unknown[]): T | undefined {
    return this.raw.prepare(sql).get(...this.norm(p)) as T | undefined;
  }
  all<T = Row>(sql: string, ...p: unknown[]): T[] {
    return this.raw.prepare(sql).all(...this.norm(p)) as T[];
  }
  run(sql: string, ...p: unknown[]) {
    const r = this.raw.prepare(sql).run(...this.norm(p));
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }
  tx<T>(fn: () => T): T {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }
  close() {
    this.raw.close();
  }
}
