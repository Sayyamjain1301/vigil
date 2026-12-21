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
