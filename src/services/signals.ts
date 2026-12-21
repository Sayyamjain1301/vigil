import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { App } from '../app.js';
import { badRequest, notFound } from '../errors.js';
import { compile, labelKey, matcherList, matchLabels } from '../matchers.js';
import { assertPublicHost } from '../net-guard.js';
import { newId, now, parseJson, randomKey, sha256 } from '../util.js';
import { SEV_RANK, type Severity } from './incidents.js';

export const INTEGRATION_KINDS = ['generic', 'alertmanager', 'grafana', 'datadog', 'cloudwatch', 'sentry', 'github', 'uptimerobot', 'kuma'] as const;
export type IntegrationKind = (typeof INTEGRATION_KINDS)[number];

export interface Normalized {
  fingerprint?: string; title: string; severity?: Severity; status: 'firing' | 'resolved';
  labels: Record<string, string>; annotations: Record<string, string>; service?: string;
}

// ---- normalisers: every monitoring tool speaks a different dialect --------------------------------
const str = (v: unknown, d = '') => (v === undefined || v === null ? d : String(v));
const strMap = (o: unknown): Record<string, string> => Object.fromEntries(Object.entries((o && typeof o === 'object' ? o : {}) as Record<string, unknown>).map(([k, v]) => [k, str(v)]));

export function mapSeverity(v: unknown): Severity | undefined {
  const s = str(v).toLowerCase();
  if (['critical', 'crit', 'fatal', 'emergency', 'page', 'p1', 'sev1', 'sev0', 'urgent', 'error_critical'].includes(s)) return 'critical';
  if (['major', 'high', 'error', 'warning', 'warn', 'p2', 'p3', 'sev2', 'sev3', 'normal'].includes(s)) return 'major';
  if (['minor', 'low', 'info', 'informational', 'debug', 'p4', 'p5', 'sev4', 'notice'].includes(s)) return 'minor';
  return undefined;
}
const isResolved = (v: unknown) => ['resolved', 'resolve', 'ok', 'recovered', 'recovery', 'closed', 'normal', 'success', 'up'].includes(str(v).toLowerCase());

function fromAlertmanagerAlerts(alerts: any[], common: Record<string, string> = {}): Normalized[] {
  return alerts.map((a) => {
    const labels = { ...common, ...strMap(a.labels) };
    const ann = strMap(a.annotations);
    return {
      fingerprint: a.fingerprint ? str(a.fingerprint) : undefined,
      title: [labels.alertname, ann.summary ?? ann.description].filter(Boolean).join(': ') || 'Alert',
      severity: mapSeverity(labels.severity), status: isResolved(a.status) ? 'resolved' : 'firing', labels, annotations: ann,
    } satisfies Normalized;
  });
}

function datadogTags(tags: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of str(tags).split(',').map((x) => x.trim()).filter(Boolean)) { const i = t.indexOf(':'); if (i > 0) out[t.slice(0, i)] = t.slice(i + 1); else out[t] = 'true'; }
  return out;
}

export function normalize(kind: IntegrationKind, body: any): Normalized[] {
  if (body === null || typeof body !== 'object') throw badRequest('Request body must be a JSON object');
  switch (kind) {
    case 'alertmanager': return fromAlertmanagerAlerts(Array.isArray(body.alerts) ? body.alerts : [], strMap(body.commonLabels));
    case 'grafana': {
      if (Array.isArray(body.alerts)) return fromAlertmanagerAlerts(body.alerts, strMap(body.commonLabels));
      const state = str(body.state ?? body.status).toLowerCase();
      if (state === 'no_data' || state === 'pending' || !state) return [];
      return [{ fingerprint: body.ruleId ? `grafana-${body.ruleId}` : undefined, title: str(body.ruleName ?? body.title, 'Grafana alert'), status: isResolved(state) ? 'resolved' : 'firing',
        labels: { ...strMap(body.tags), alertname: str(body.ruleName ?? body.title) }, annotations: { message: str(body.message), url: str(body.ruleUrl) } }];
    }
    case 'datadog': {
      const labels = { ...datadogTags(body.tags), ...(body.alert_title ? {} : {}) };
      const resolved = isResolved(body.alert_transition) || ['recovered', 'success', 'ok'].includes(str(body.alert_status).toLowerCase());
      return [{ fingerprint: `dd-${str(body.alert_id ?? body.id ?? body.title)}`, title: str(body.title ?? body.event_title, 'Datadog monitor'),
        severity: mapSeverity(body.priority) ?? (str(body.alert_type).toLowerCase() === 'error' ? 'major' : undefined), status: resolved ? 'resolved' : 'firing', labels,
        annotations: { body: str(body.body ?? body.text_only_msg), url: str(body.link) } }];
    }
    case 'cloudwatch': {
      if (str(body.Type) === 'SubscriptionConfirmation' || str(body.Type) === 'UnsubscribeConfirmation') return [];
      let m: any = body;
      if (typeof body.Message === 'string') { try { m = JSON.parse(body.Message); } catch { m = { AlarmName: body.Subject ?? 'CloudWatch alarm', NewStateValue: 'ALARM', NewStateReason: body.Message }; } }
      const st = str(m.NewStateValue).toUpperCase();
      if (!m.AlarmName || st === 'INSUFFICIENT_DATA') return [];
      const dims = Array.isArray(m.Trigger?.Dimensions) ? Object.fromEntries(m.Trigger.Dimensions.map((d: any) => [str(d.name ?? d.Name), str(d.value ?? d.Value)])) : {};
      return [{ fingerprint: `cw-${str(m.Region)}-${str(m.AlarmName)}`, title: str(m.AlarmName), status: st === 'OK' ? 'resolved' : 'firing',
        labels: { alertname: str(m.AlarmName), region: str(m.Region), namespace: str(m.Trigger?.Namespace), metric: str(m.Trigger?.MetricName), ...dims },
        annotations: { reason: str(m.NewStateReason), description: str(m.AlarmDescription) } }];
    }
    case 'sentry': {
      const issue = body.data?.issue ?? body.data?.event ?? body;
      const action = str(body.action).toLowerCase();
      const title = str(issue.title ?? issue.message ?? body.message, 'Sentry issue');
      return [{ fingerprint: `sentry-${str(issue.id ?? issue.issue_id ?? body.id ?? title)}`, title, severity: mapSeverity(issue.level ?? body.level), status: action === 'resolved' ? 'resolved' : 'firing',
        labels: { project: str(issue.project?.slug ?? issue.project ?? body.project_name ?? body.project), environment: str(issue.environment ?? body.environment), level: str(issue.level ?? body.level) },
        annotations: { url: str(issue.web_url ?? issue.permalink ?? body.url), culprit: str(issue.culprit ?? body.culprit) } }];
    }
    case 'github': {
      const run = body.workflow_run ?? body.check_suite;
      if (!run) return [];
      const concl = str(run.conclusion).toLowerCase();
      if (!concl) return [];
      const repo = str(body.repository?.full_name);
      const wf = str(run.name ?? body.workflow?.name, 'workflow');
      const branch = str(run.head_branch);
      if (!['failure', 'timed_out', 'success'].includes(concl)) return [];
      return [{ fingerprint: `gh-${repo}-${wf}-${branch}`, title: `CI ${wf} failed on ${repo}@${branch}`, severity: 'minor', status: concl === 'success' ? 'resolved' : 'firing',
        labels: { repo, workflow: wf, branch, service: repo.split('/')[1] ?? repo }, annotations: { url: str(run.html_url) } }];
    }
    case 'uptimerobot': {
      const down = str(body.alertType) === '1';
      return [{ fingerprint: `ur-${str(body.monitorID ?? body.monitorFriendlyName)}`, title: `${str(body.monitorFriendlyName, 'Monitor')} is ${down ? 'down' : 'up'}`, severity: 'major',
        status: down ? 'firing' : 'resolved', labels: { monitor: str(body.monitorFriendlyName), url: str(body.monitorURL) }, annotations: { details: str(body.alertDetails) } }];
    }
    case 'kuma': {
      const down = str(body.heartbeat?.status) === '0';
      const name = str(body.monitor?.name, 'Monitor');
      return [{ fingerprint: `kuma-${str(body.monitor?.id ?? name)}`, title: `${name} is ${down ? 'down' : 'up'}`, severity: 'major', status: down ? 'firing' : 'resolved',
        labels: { monitor: name, url: str(body.monitor?.url) }, annotations: { message: str(body.heartbeat?.msg ?? body.msg) } }];
    }
    default: {
      const list: any[] = Array.isArray(body) ? body : Array.isArray(body.alerts) ? body.alerts : [body];
      return list.map((a): Normalized => {
        const title = str(a.title ?? a.summary ?? a.name ?? a.message ?? a.description);
        if (!title) throw badRequest('Each alert needs a "title" (or summary / name / message)');
        const status = isResolved(a.status ?? a.event_action ?? a.action ?? a.state) ? 'resolved' : 'firing';
        return {
          fingerprint: str(a.fingerprint ?? a.dedupeKey ?? a.dedup_key ?? a.key) || undefined, title: title.slice(0, 300), severity: mapSeverity(a.severity ?? a.priority), status,
          labels: strMap(a.labels), annotations: { ...strMap(a.annotations ?? a.details), ...(a.description && a.description !== title ? { description: str(a.description) } : {}) }, service: a.service ? str(a.service) : undefined,
        };
      });
    }
  }
}

// ---- rule specs --------------------------------------------------------------------------------------
const set = z.object({ severity: z.enum(['minor', 'major', 'critical']).optional(), service: z.string().optional(), titlePrefix: z.string().max(100).optional(), labels: z.record(z.string(), z.string()).optional() });
export const ruleSpecs = {
  enrich: z.object({ match: matcherList.default([]), set }),
  group: z.object({ match: matcherList.default([]), by: z.array(z.string()).min(1).max(10), title: z.string().max(200).optional() }),
  inhibit: z.object({ source: matcherList.min(1), target: matcherList.min(1), equal: z.array(z.string()).max(10).default([]) }),
  route: z.object({ match: matcherList.default([]), policyId: z.string().optional(), teamId: z.string().optional(), action: z.enum(['route', 'ignore']).default('route') }),
} as const;
export type RuleKind = keyof typeof ruleSpecs;

export class SignalService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  // ---- integrations --------------------------------------------------------------------------
  private toIntegration(r: any) {
    return {
      id: r.id, name: r.name, kind: r.kind as IntegrationKind, serviceId: r.service_id as string | null, defaultSeverity: r.default_severity as Severity,
      staleAfterMin: r.stale_after_min as number | null, enabled: !!r.enabled, tokenPrefix: r.token_prefix as string, received: r.received as number,
      lastReceivedAt: r.last_received_at as number | null, createdAt: r.created_at,
    };
  }
  createIntegration(orgId: string, i: { name: string; kind: IntegrationKind; serviceId?: string | null; defaultSeverity?: Severity; staleAfterMin?: number | null }) {
    if (i.serviceId) this.app.catalog.get(orgId, i.serviceId);
    const token = `vgi_${randomKey(24)}`;
    const id = newId('int');
    this.db.run('INSERT INTO integrations (id,org_id,name,kind,token_hash,token_prefix,service_id,default_severity,stale_after_min,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, orgId, i.name, i.kind, sha256(token), token.slice(0, 10), i.serviceId ?? null, i.defaultSeverity ?? 'major', i.staleAfterMin ?? null, now());
    return { ...this.getIntegration(orgId, id), token, url: `${this.app.config.publicUrl}/api/v1/ingest/${token}` };
  }
  getIntegration(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM integrations WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Integration');
    return this.toIntegration(r);
  }
  listIntegrations(orgId: string) { return this.db.all('SELECT * FROM integrations WHERE org_id = ? ORDER BY created_at', orgId).map((r) => this.toIntegration(r)); }
  updateIntegration(orgId: string, id: string, i: { name?: string; serviceId?: string | null; defaultSeverity?: Severity; staleAfterMin?: number | null; enabled?: boolean }) {
    const cur = this.getIntegration(orgId, id);
    if (i.serviceId) this.app.catalog.get(orgId, i.serviceId);
    const pick = <T>(v: T | undefined, d: T) => (v === undefined ? d : v);
    this.db.run('UPDATE integrations SET name=?,service_id=?,default_severity=?,stale_after_min=?,enabled=? WHERE id=?', pick(i.name, cur.name), pick(i.serviceId, cur.serviceId),
      pick(i.defaultSeverity, cur.defaultSeverity), pick(i.staleAfterMin, cur.staleAfterMin), pick(i.enabled, cur.enabled), id);
    return this.getIntegration(orgId, id);
  }
  rotateIntegrationToken(orgId: string, id: string) {
    this.getIntegration(orgId, id);
    const token = `vgi_${randomKey(24)}`;
    this.db.run('UPDATE integrations SET token_hash = ?, token_prefix = ? WHERE id = ?', sha256(token), token.slice(0, 10), id);
    return { token, url: `${this.app.config.publicUrl}/api/v1/ingest/${token}` };
  }
  deleteIntegration(orgId: string, id: string) {
    if (!this.db.run('DELETE FROM integrations WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Integration');
  }

  /** Fires a clearly-labelled sample alert through the real pipeline. */
  sendTest(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM integrations WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Integration');
    return this.process(orgId, r as any, { fingerprint: `test-${id}`, title: 'Vigil test alert', severity: 'minor', status: 'firing', labels: { test: 'true' }, annotations: { message: 'Sample alert from the integration test button' } });
  }

  /** Entry point for POST /ingest/:token. */
  async ingest(token: string, body: unknown) {
    const integ = this.db.get('SELECT * FROM integrations WHERE token_hash = ?', sha256(token));
    if (!integ || !integ.enabled) throw notFound('Integration');
    const b = body as any;
    // SNS subscription handshake (CloudWatch): confirm by fetching the signed URL on an amazonaws.com host.
    if (integ.kind === 'cloudwatch' && b?.Type === 'SubscriptionConfirmation' && typeof b.SubscribeURL === 'string') {
      const u = new URL(b.SubscribeURL);
      if (u.protocol !== 'https:' || !/(^|\.)amazonaws\.com(\.cn)?$/.test(u.hostname)) throw badRequest('Refusing to confirm subscription: unexpected host');
      await assertPublicHost(u.hostname, this.app.config.allowPrivateTargets);
      await fetch(u, { signal: AbortSignal.timeout(8000) }).catch(() => undefined);
      return { accepted: 0, confirmed: true, alerts: [] };
    }
    const items = normalize(integ.kind, body);
    this.db.run('UPDATE integrations SET received = received + ?, last_received_at = ? WHERE id = ?', Math.max(1, items.length), now(), integ.id);
    const alerts = items.slice(0, 500).map((n) => this.process(integ.org_id, integ as any, n));
    return { accepted: alerts.length, alerts };
  }

  // ---- the pipeline ---------------------------------------------------------------------------------
  private rules(orgId: string, kind: RuleKind) {
    return this.db.all('SELECT * FROM alert_rules WHERE org_id = ? AND kind = ? AND enabled = 1 ORDER BY position, created_at', orgId, kind)
      .map((r) => ({ id: r.id as string, name: r.name as string, spec: parseJson<any>(r.spec, {}) }));
  }
  private fingerprintOf(kind: string, n: Normalized) { return n.fingerprint ?? createHash('sha256').update(`${kind}|${n.title}|${labelKey(n.labels)}`).digest('hex').slice(0, 16); }

  process(orgId: string, integ: { id: string; kind: string; service_id: string | null; default_severity: string; stale_after_min: number | null }, n: Normalized) {
    const t = now();
    let labels = { ...n.labels };
    let severity: Severity = n.severity ?? (integ.default_severity as Severity);
    let title = n.title;
    let serviceName = n.service;
    for (const r of this.rules(orgId, 'enrich')) {
      if (!matchLabels(compile(r.spec.match), labels)) continue;
      if (r.spec.set?.severity) severity = r.spec.set.severity;
      if (r.spec.set?.service) serviceName = r.spec.set.service;
      if (r.spec.set?.titlePrefix) title = `${r.spec.set.titlePrefix}${title}`;
      if (r.spec.set?.labels) labels = { ...labels, ...r.spec.set.labels };
    }
    if (serviceName) labels.service ??= serviceName;
    const serviceId = (serviceName ? this.app.catalog.byName(orgId, serviceName)?.id : null) ?? this.app.catalog.resolveByLabels(orgId, labels) ?? integ.service_id ?? null;
    const fp = this.fingerprintOf(integ.kind, { ...n, labels });
    const existing = this.db.get("SELECT * FROM alerts WHERE org_id = ? AND fingerprint = ? AND status != 'resolved' ORDER BY last_at DESC LIMIT 1", orgId, fp);

    if (n.status === 'resolved') {
      if (!existing) return { alertId: null, status: 'ignored', note: 'No matching firing alert' };
      this.resolveAlert(orgId, existing, 'source');
      return { alertId: existing.id as string, status: 'resolved' as const, incidentId: existing.incident_id as string | null };
    }

    if (existing) {
      const newSev = SEV_RANK[severity] > SEV_RANK[existing.severity as Severity] ? severity : (existing.severity as Severity);
      this.db.run('UPDATE alerts SET count = count + 1, last_at = ?, title = ?, severity = ?, annotations = ?, labels = ? WHERE id = ?',
        t, title, newSev, JSON.stringify(n.annotations), JSON.stringify(labels), existing.id);
      const reason = this.suppression(orgId, labels, existing.id);
      if (existing.status === 'suppressed' && !reason) {
        this.db.run("UPDATE alerts SET status = 'firing', note = NULL WHERE id = ?", existing.id);
        this.app.bus.emit({ type: 'alert.firing', orgId, data: { alertId: existing.id, title, severity: newSev, promoted: true } });
        this.attach(orgId, this.db.get('SELECT * FROM alerts WHERE id = ?', existing.id), integ);
      } else if (existing.status === 'firing') {
        const inc = existing.incident_id ? this.db.get('SELECT status FROM incidents WHERE id = ?', existing.incident_id) : null;
        if (!inc || inc.status === 'resolved') this.attach(orgId, this.db.get('SELECT * FROM alerts WHERE id = ?', existing.id), integ);
        else if (newSev !== existing.severity) this.app.incidents.setSeverity(orgId, existing.incident_id, newSev, 'system');
      }
      const cur = this.db.get('SELECT * FROM alerts WHERE id = ?', existing.id)!;
      return { alertId: existing.id as string, status: cur.status as string, deduped: true, count: cur.count as number, incidentId: cur.incident_id as string | null };
    }

    const id = newId('alt');
    const reason = this.suppression(orgId, labels, id);
    this.db.run('INSERT INTO alerts (id,org_id,integration_id,fingerprint,source,title,severity,status,labels,annotations,count,first_at,last_at,service_id,note,stale_after_min) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, orgId, integ.id, fp, integ.kind, title.slice(0, 300), severity, reason ? 'suppressed' : 'firing', JSON.stringify(labels), JSON.stringify(n.annotations), 1, t, t, serviceId, reason, integ.stale_after_min);
    const row = this.db.get('SELECT * FROM alerts WHERE id = ?', id)!;
    if (!reason) {
      this.app.bus.emit({ type: 'alert.firing', orgId, data: { alertId: id, title, severity, serviceId } });
      this.attach(orgId, row, integ);
    } else this.app.bus.emit({ type: 'alert.suppressed', orgId, data: { alertId: id, title, reason } });
    const cur = this.db.get('SELECT * FROM alerts WHERE id = ?', id)!;
    return { alertId: id, status: cur.status as string, incidentId: cur.incident_id as string | null, ...(reason ? { suppressedBy: reason } : {}) };
  }

  /** Why an alert should not page anyone right now (silence, inhibition, ignore rule), or null. */
  private suppression(orgId: string, labels: Record<string, string>, selfId: string): string | null {
    const t = now();
    for (const s of this.db.all('SELECT * FROM silences WHERE org_id = ? AND starts_at <= ? AND ends_at >= ?', orgId, t, t)) {
      if (matchLabels(compile(parseJson<string[]>(s.matchers, [])), labels)) return `silenced by ${s.id}${s.comment ? ` (${s.comment})` : ''}`;
    }
    for (const r of this.rules(orgId, 'inhibit')) {
      if (!matchLabels(compile(r.spec.target), labels)) continue;
      const src = compile(r.spec.source);
      const culprit = this.db.all("SELECT id, labels FROM alerts WHERE org_id = ? AND status = 'firing' AND id != ?", orgId, selfId)
        .find((a) => { const l = parseJson<Record<string, string>>(a.labels, {}); return matchLabels(src, l) && (r.spec.equal as string[]).every((k) => l[k] === labels[k]); });
      if (culprit) return `inhibited by ${culprit.id} (${r.name})`;
    }
    for (const r of this.rules(orgId, 'route')) if (r.spec.action === 'ignore' && matchLabels(compile(r.spec.match), labels)) return `ignored by rule "${r.name}"`;
    return null;
  }

  /** Folds a firing alert into an incident (grouped by rule, otherwise one incident per fingerprint). */
  private attach(orgId: string, alert: any, integ: { kind: string }) {
    const labels = parseJson<Record<string, string>>(alert.labels, {});
    const group = this.rules(orgId, 'group').find((r) => matchLabels(compile(r.spec.match), labels));
    const dedupeKey = group ? `grp:${group.id}:${labelKey(labels, group.spec.by)}` : `alert:${alert.fingerprint}`;
    const svc = alert.service_id ? this.app.catalog.getAny(alert.service_id) : null;
    const policyId = this.routePolicy(orgId, labels, svc?.teamId ?? null);
    const groupTitle = group?.spec.title ? String(group.spec.title).replace(/\{\{\s*(\w+)\s*\}\}/g, (_: string, k: string) => labels[k] ?? '') : null;
    const res = this.app.incidents.open({
      orgId, title: groupTitle ?? alert.title, severity: alert.severity, source: 'api', dedupeKey, actor: `integration:${alert.integration_id ?? integ.kind}`,
      message: this.describe(alert), serviceId: alert.service_id, labels: [`source:${alert.source}`], policyId,
    });
    this.db.run('UPDATE alerts SET incident_id = ? WHERE id = ?', res.incident.id, alert.id);
    if (res.deduped) this.app.incidents.addUpdate(orgId, res.incident.id, 'system', 'note', `Alert joined this incident: ${alert.title}`, true);
    return res.incident.id as string;
  }
  private describe(a: any) {
    const ann = parseJson<Record<string, string>>(a.annotations, {});
    return [a.title, ann.description ?? ann.message ?? ann.body ?? ann.reason, ann.url].filter(Boolean).join(' — ');
  }
  private routePolicy(orgId: string, labels: Record<string, string>, teamId: string | null): string | null {
    for (const r of this.rules(orgId, 'route')) {
      if (r.spec.action === 'ignore' || !matchLabels(compile(r.spec.match), labels)) continue;
      if (r.spec.policyId) return r.spec.policyId as string;
      if (r.spec.teamId) { const p = this.db.get('SELECT policy_id FROM teams WHERE id = ? AND org_id = ?', r.spec.teamId, orgId)?.policy_id; if (p) return p as string; }
    }
    if (teamId) return (this.db.get('SELECT policy_id FROM teams WHERE id = ?', teamId)?.policy_id as string | null) ?? null;
    return null;
  }

  resolveAlert(orgId: string, a: any, by: string) {
    if (a.status === 'resolved') return;
    this.db.run("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE id = ?", now(), a.id);
    this.app.bus.emit({ type: 'alert.resolved', orgId, data: { alertId: a.id, title: a.title, by, incidentId: a.incident_id } });
    if (!a.incident_id) return;
    const left = this.db.get("SELECT COUNT(*) AS n FROM alerts WHERE incident_id = ? AND status = 'firing'", a.incident_id)!.n as number;
    const inc = this.db.get('SELECT * FROM incidents WHERE id = ?', a.incident_id);
    if (!left && inc && inc.status !== 'resolved') this.app.incidents.resolve(orgId, inc.id, 'system', by === 'stale' ? 'All alerts cleared (stale alert auto-resolved)' : 'All linked alerts resolved');
  }

  /** Called every tick: alerts a source stopped refreshing are resolved automatically. */
  sweepStale() {
    const t = now();
    for (const a of this.db.all("SELECT * FROM alerts WHERE status = 'firing' AND stale_after_min IS NOT NULL AND last_at < ? - stale_after_min * 60000", t)) this.resolveAlert(a.org_id, a, 'stale');
  }

  // ---- alert queries & manual actions -------------------------------------------------------------
  private toAlert(r: any) {
    return {
      id: r.id as string, fingerprint: r.fingerprint as string, source: r.source as string, title: r.title as string, severity: r.severity as Severity, status: r.status as string,
      labels: parseJson<Record<string, string>>(r.labels, {}), annotations: parseJson<Record<string, string>>(r.annotations, {}), count: r.count as number,
      firstAt: r.first_at as number, lastAt: r.last_at as number, resolvedAt: r.resolved_at as number | null, incidentId: r.incident_id as string | null,
      serviceId: r.service_id as string | null, integrationId: r.integration_id as string | null, note: r.note as string | null,
    };
  }
  listAlerts(orgId: string, f: { status?: string; q?: string; match?: string[]; serviceId?: string; incidentId?: string; integrationId?: string; limit: number; before?: number }) {
    const where = ['org_id = ?']; const p: unknown[] = [orgId];
    if (f.status) (where.push('status = ?'), p.push(f.status));
    if (f.q) (where.push('title LIKE ?'), p.push(`%${f.q}%`));
    if (f.serviceId) (where.push('service_id = ?'), p.push(f.serviceId));
    if (f.incidentId) (where.push('incident_id = ?'), p.push(f.incidentId));
    if (f.integrationId) (where.push('integration_id = ?'), p.push(f.integrationId));
    if (f.before) (where.push('last_at < ?'), p.push(f.before));
    let items = this.db.all(`SELECT * FROM alerts WHERE ${where.join(' AND ')} ORDER BY last_at DESC LIMIT ?`, ...p, f.match?.length ? 2000 : f.limit).map((r) => this.toAlert(r));
    if (f.match?.length) { const m = compile(f.match); items = items.filter((a) => matchLabels(m, a.labels)).slice(0, f.limit); }
    return { items, nextCursor: items.length === f.limit ? String(items[items.length - 1]!.lastAt) : null };
  }
  getAlert(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM alerts WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Alert');
    return this.toAlert(r);
  }
  resolveManually(orgId: string, id: string, actor: string) {
    this.getAlert(orgId, id);
    this.resolveAlert(orgId, this.db.get('SELECT * FROM alerts WHERE id = ?', id)!, actor);
    return this.getAlert(orgId, id);
  }
  attachToIncident(orgId: string, id: string, incidentId: string, actor: string) {
    this.getAlert(orgId, id); this.app.incidents.get(orgId, incidentId);
    this.db.run('UPDATE alerts SET incident_id = ? WHERE id = ?', incidentId, id);
    this.app.incidents.addUpdate(orgId, incidentId, actor, 'note', `Alert ${id} attached manually`, true);
    return this.getAlert(orgId, id);
  }
  detach(orgId: string, id: string) { this.getAlert(orgId, id); this.db.run('UPDATE alerts SET incident_id = NULL WHERE id = ?', id); return this.getAlert(orgId, id); }
  stats(orgId: string, days = 7) {
    const since = now() - days * 86_400_000;
    const total = this.db.get('SELECT COUNT(*) AS n, COALESCE(SUM(count),0) AS events FROM alerts WHERE org_id = ? AND first_at >= ?', orgId, since)!;
    const suppressed = this.db.get("SELECT COUNT(*) AS n FROM alerts WHERE org_id = ? AND first_at >= ? AND status = 'suppressed'", orgId, since)!.n as number;
    const incidents = this.db.get('SELECT COUNT(DISTINCT incident_id) AS n FROM alerts WHERE org_id = ? AND first_at >= ? AND incident_id IS NOT NULL', orgId, since)!.n as number;
    const noisy = this.db.all('SELECT title, source, SUM(count) AS events FROM alerts WHERE org_id = ? AND first_at >= ? GROUP BY title, source ORDER BY events DESC LIMIT 5', orgId, since);
    const bySource = this.db.all('SELECT source, COUNT(*) AS alerts FROM alerts WHERE org_id = ? AND first_at >= ? GROUP BY source', orgId, since);
    const alerts = total.n as number;
    return { windowDays: days, alerts, rawEvents: total.events as number, suppressed, incidents, noiseReductionPct: alerts ? +(((alerts - incidents) / alerts) * 100).toFixed(1) : 0, topNoisy: noisy, bySource };
  }

  // ---- silences ------------------------------------------------------------------------------------
  createSilence(orgId: string, i: { matchers: string[]; startsAt?: number; endsAt?: number; durationMin?: number; comment?: string }, actor: string) {
    const start = i.startsAt ?? now();
    const end = i.endsAt ?? start + (i.durationMin ?? 60) * 60_000;
    if (end <= start) throw badRequest('endsAt must be after startsAt');
    if (!i.matchers.length) throw badRequest('A silence needs at least one matcher');
    const id = newId('sil');
    this.db.run('INSERT INTO silences (id,org_id,matchers,starts_at,ends_at,comment,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)', id, orgId, JSON.stringify(i.matchers), start, end, i.comment ?? '', actor, now());
    // alerts already firing that match are suppressed immediately
    for (const a of this.db.all("SELECT * FROM alerts WHERE org_id = ? AND status = 'firing'", orgId)) {
      if (start <= now() && matchLabels(compile(i.matchers), parseJson(a.labels, {}))) this.db.run("UPDATE alerts SET status = 'suppressed', note = ? WHERE id = ?", `silenced by ${id}`, a.id);
    }
    return this.getSilence(orgId, id);
  }
  private toSilence(r: any) { const t = now(); return { id: r.id, matchers: parseJson<string[]>(r.matchers, []), startsAt: r.starts_at, endsAt: r.ends_at, comment: r.comment, createdBy: r.created_by, state: r.ends_at < t ? 'expired' : r.starts_at > t ? 'pending' : 'active' }; }
  getSilence(orgId: string, id: string) { const r = this.db.get('SELECT * FROM silences WHERE id = ? AND org_id = ?', id, orgId); if (!r) throw notFound('Silence'); return this.toSilence(r); }
  listSilences(orgId: string, state?: string) { const all = this.db.all('SELECT * FROM silences WHERE org_id = ? ORDER BY ends_at DESC LIMIT 200', orgId).map((r) => this.toSilence(r)); return state ? all.filter((s) => s.state === state) : all; }
  expireSilence(orgId: string, id: string) { this.getSilence(orgId, id); this.db.run('UPDATE silences SET ends_at = ? WHERE id = ?', now() - 1, id); }

  // ---- rules ---------------------------------------------------------------------------------------
  private toRule(r: any) { return { id: r.id as string, name: r.name as string, kind: r.kind as RuleKind, position: r.position as number, spec: parseJson<any>(r.spec, {}), enabled: !!r.enabled }; }
  createRule(orgId: string, i: { name: string; kind: RuleKind; spec: unknown; position?: number; enabled?: boolean }) {
    const parsed = ruleSpecs[i.kind].safeParse(i.spec);
    if (!parsed.success) throw badRequest('Invalid rule spec', parsed.error.issues.map((x) => ({ path: x.path.join('.'), message: x.message })));
    const spec = parsed.data as any;
    if (i.kind === 'route') {
      if (spec.policyId) this.app.alerts.getPolicy(orgId, spec.policyId);
      if (spec.teamId) this.app.catalog.getTeam(orgId, spec.teamId);
    }
    const id = newId('rul');
    this.db.run('INSERT INTO alert_rules (id,org_id,name,kind,position,spec,enabled,created_at) VALUES (?,?,?,?,?,?,?,?)', id, orgId, i.name, i.kind, i.position ?? 0, JSON.stringify(spec), i.enabled ?? true, now());
    return this.getRule(orgId, id);
  }
  getRule(orgId: string, id: string) { const r = this.db.get('SELECT * FROM alert_rules WHERE id = ? AND org_id = ?', id, orgId); if (!r) throw notFound('Rule'); return this.toRule(r); }
  listRules(orgId: string, kind?: string) { return this.db.all(`SELECT * FROM alert_rules WHERE org_id = ? ${kind ? 'AND kind = ?' : ''} ORDER BY kind, position, created_at`, ...(kind ? [orgId, kind] : [orgId])).map((r) => this.toRule(r)); }
  updateRule(orgId: string, id: string, i: { name?: string; spec?: unknown; position?: number; enabled?: boolean }) {
    const cur = this.getRule(orgId, id);
    let spec = cur.spec;
    if (i.spec !== undefined) { const p = ruleSpecs[cur.kind].safeParse(i.spec); if (!p.success) throw badRequest('Invalid rule spec', p.error.issues); spec = p.data; }
    this.db.run('UPDATE alert_rules SET name=?,spec=?,position=?,enabled=? WHERE id=?', i.name ?? cur.name, JSON.stringify(spec), i.position ?? cur.position, i.enabled ?? cur.enabled, id);
    return this.getRule(orgId, id);
  }
  deleteRule(orgId: string, id: string) { if (!this.db.run('DELETE FROM alert_rules WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Rule'); }
  /** Dry-run: what would happen to an alert with these labels? */
  simulate(orgId: string, labels: Record<string, string>, severity: Severity = 'major') {
    const enrich = this.rules(orgId, 'enrich').filter((r) => matchLabels(compile(r.spec.match), labels)).map((r) => r.name);
    const group = this.rules(orgId, 'group').find((r) => matchLabels(compile(r.spec.match), labels));
    const suppressed = this.suppression(orgId, labels, 'simulation');
    const svc = this.app.catalog.resolveByLabels(orgId, labels);
    const policyId = this.routePolicy(orgId, labels, svc ? this.app.catalog.getAny(svc)?.teamId ?? null : null);
    return { severity, matchedEnrichRules: enrich, groupRule: group?.name ?? null, groupKey: group ? labelKey(labels, group.spec.by) : null, suppressedBecause: suppressed, policyId, serviceId: svc };
  }
}
