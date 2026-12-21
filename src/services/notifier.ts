import type { App } from '../app.js';
import { connect } from 'node:net';
import { assertPublicHost } from '../net-guard.js';
import { hmacHex, now, sleep } from '../util.js';

export interface Notification {
  event: string;
  orgId: string;
  incidentId?: string;
  title: string;
  severity?: string;
  message: string;
  monitor?: { id: string; name: string; target: string } | null;
  onCall?: Array<{ name: string; email: string }>;
  url?: string;
  service?: string | null;
  runbookUrl?: string | null;
}

export interface DeliveryResult { ok: boolean; attempts: number; detail: string }

const COLORS: Record<string, number> = { 'incident.opened': 0xe5484d, 'incident.acknowledged': 0xf5a524, 'incident.resolved': 0x30a46c, test: 0x3b82f6 };

export class Notifier {
  constructor(private app: App) {}

  /** `{{title}}`, `{{monitor.name}}` ... substitution; `escape` makes values safe inside a JSON string. */
  private render(template: string, n: Notification, escape = false) {
    const flat: Record<string, any> = { ...n, onCall: (n.onCall ?? []).map((u) => u.name).join(', ') };
    return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path: string) => {
      const v = path.split('.').reduce((o: any, k) => (o === null || o === undefined ? undefined : o[k]), flat);
      const out = v === undefined || v === null ? '' : String(v);
      return escape ? JSON.stringify(out).slice(1, -1) : out;
    });
  }

  private text(n: Notification, c?: Record<string, any>) {
    if (c?.template) return this.render(String(c.template), n);
    const icon = n.event === 'incident.resolved' ? '✅' : n.event === 'incident.acknowledged' ? '👀' : n.event === 'test' ? '🔔' : '🚨';
    const oncall = n.onCall?.length ? `\nOn call: ${n.onCall.map((u) => u.name).join(', ')}` : '';
    return `${icon} [${n.event}] ${n.title}${n.severity ? ` (${n.severity})` : ''}\n${n.message}${oncall}${n.url ? `\n${n.url}` : ''}`;
  }

  private async post(url: string, body: unknown, headers: Record<string, string> = {}) {
    await assertPublicHost(new URL(url).hostname, this.app.config.allowPrivateTargets);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Vigil-Notifier/1.0', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  private async postRaw(url: string, body: string, headers: Record<string, string>) {
    await assertPublicHost(new URL(url).hostname, this.app.config.allowPrivateTargets);
    const res = await fetch(url, { method: 'POST', headers: { 'user-agent': 'Vigil-Notifier/1.0', ...headers }, body, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
  private form(o: Record<string, string>) { return new URLSearchParams(o).toString(); }
  private static SEV_PD: Record<string, string> = { critical: 'critical', major: 'error', minor: 'warning' };
  private static SEV_OG: Record<string, string> = { critical: 'P1', major: 'P3', minor: 'P5' };

  private async sendOnce(ch: { type: string; config: Record<string, any> }, n: Notification) {
    const c = ch.config;
    switch (ch.type) {
      case 'webhook': {
        const ts = String(Math.floor(Date.now() / 1000));
        const body = { ...n, ts: Number(ts) };
        const headers: Record<string, string> = { 'x-vigil-event': n.event, 'x-vigil-timestamp': ts, ...(c.headers ?? {}) };
        if (c.bodyTemplate) {
          const raw = this.render(String(c.bodyTemplate), n, true);
          if (c.secret) headers['x-vigil-signature'] = `sha256=${hmacHex(c.secret, `${ts}.${raw}`)}`;
          return this.postRaw(c.url, raw, { 'content-type': 'application/json', ...headers });
        }
        if (c.secret) headers['x-vigil-signature'] = `sha256=${hmacHex(c.secret, `${ts}.${JSON.stringify(body)}`)}`;
        return this.post(c.url, body, headers);
      }
      case 'pagerduty': {
        const action = n.event === 'incident.resolved' ? 'resolve' : n.event === 'incident.acknowledged' ? 'acknowledge' : 'trigger';
        return this.post(c.apiUrl ?? 'https://events.pagerduty.com/v2/enqueue', {
          routing_key: c.routingKey, event_action: action, dedup_key: n.incidentId ?? `vigil-${n.event}`,
          payload: { summary: `${n.title}${n.severity ? ` (${n.severity})` : ''}`.slice(0, 1000), source: n.monitor?.name ?? n.service ?? 'vigil', severity: Notifier.SEV_PD[n.severity ?? 'major'] ?? 'error', custom_details: { message: n.message, runbook: n.runbookUrl ?? undefined } },
          links: n.url ? [{ href: n.url, text: 'Open in Vigil' }] : undefined,
        });
      }
      case 'opsgenie': {
        const base = c.apiUrl ?? (c.region === 'eu' ? 'https://api.eu.opsgenie.com' : 'https://api.opsgenie.com');
        const auth = { authorization: `GenieKey ${c.apiKey}` };
        const alias = n.incidentId ?? 'vigil-test';
        if (n.event === 'incident.resolved') return this.post(`${base}/v2/alerts/${encodeURIComponent(alias)}/close?identifierType=alias`, { source: 'Vigil', note: n.message }, auth);
        if (n.event === 'incident.acknowledged') return this.post(`${base}/v2/alerts/${encodeURIComponent(alias)}/acknowledge?identifierType=alias`, { source: 'Vigil', note: n.message }, auth);
        return this.post(`${base}/v2/alerts`, { message: n.title.slice(0, 130), alias, description: n.message, priority: Notifier.SEV_OG[n.severity ?? 'major'] ?? 'P3', source: 'Vigil', details: { url: n.url ?? '', service: n.service ?? '' } }, auth);
      }
      case 'twilio': {
        const base = c.apiUrl ?? 'https://api.twilio.com';
        const basic = `Basic ${Buffer.from(`${c.accountSid}:${c.authToken}`).toString('base64')}`;
        const body = this.text(n, c).slice(0, 320);
        for (const to of c.to as string[]) await this.postRaw(`${base}/2010-04-01/Accounts/${c.accountSid}/Messages.json`, this.form({ To: to, From: c.from, Body: body }), { authorization: basic, 'content-type': 'application/x-www-form-urlencoded' });
        return;
      }
      case 'ntfy': {
        const prio = n.severity === 'critical' ? '5' : n.severity === 'major' ? '4' : '3';
        return this.postRaw(`${(c.server ?? 'https://ntfy.sh').replace(/\/$/, '')}/${encodeURIComponent(c.topic)}`, this.text(n, c), {
          title: n.title.replace(/[^\x20-\x7E]/g, '').slice(0, 200) || 'Vigil', priority: prio, tags: n.event === 'incident.resolved' ? 'white_check_mark' : 'rotating_light', ...(n.url ? { click: n.url } : {}), ...(c.token ? { authorization: `Bearer ${c.token}` } : {}),
        });
      }
      case 'pushover':
        return this.postRaw(c.apiUrl ?? 'https://api.pushover.net/1/messages.json', this.form({ token: c.token, user: c.user, title: n.title.slice(0, 250), message: this.text(n, c).slice(0, 1024), priority: n.severity === 'critical' ? '1' : n.severity === 'minor' ? '-1' : '0', ...(n.url ? { url: n.url } : {}) }), { 'content-type': 'application/x-www-form-urlencoded' });
      case 'googlechat':
        return this.post(c.url, { text: this.text(n, c) });
      case 'mattermost':
        return this.post(c.url, { text: this.text(n, c), username: 'Vigil' });
      case 'slack':
        return this.post(c.url, { text: this.text(n, c), attachments: [{ color: n.event === 'incident.resolved' ? 'good' : 'danger', text: n.message }] });
      case 'discord':
        return this.post(c.url, { content: this.text(n, c), embeds: [{ title: n.title, description: n.message, color: COLORS[n.event] ?? 0x808080 }] });
      case 'teams':
        return this.post(c.url, { '@type': 'MessageCard', '@context': 'https://schema.org/extensions', summary: n.title, themeColor: n.event === 'incident.resolved' ? '30A46C' : 'E5484D', title: n.title, text: n.message });
      case 'email':
        for (const to of c.to as string[]) await this.email(n.orgId, to, `[Vigil] ${n.title}`, this.text(n));
        return;
      default:
        throw new Error(`Unknown channel type ${ch.type}`);
    }
  }

  /** Delivers with retry/backoff and records the outcome in the alert log. */
  async deliver(ch: { id: string; type: string; config: Record<string, any> }, n: Notification): Promise<DeliveryResult> {
    if (n.event !== 'test') {
      const skip = this.filtered(ch.config, n);
      if (skip) { this.log(n, ch, 'skipped', 0, skip); return { ok: true, attempts: 0, detail: `skipped: ${skip}` }; }
    }
    const delays = this.app.config.notifyRetryDelaysMs;
    let last = '';
    for (let i = 0; i < Math.max(1, delays.length); i++) {
      if (delays[i]) await sleep(delays[i]!);
      try {
        await this.sendOnce(ch, n);
        this.log(n, ch, 'delivered', i + 1, 'ok');
        return { ok: true, attempts: i + 1, detail: 'ok' };
      } catch (e: any) {
        last = e?.message ?? String(e);
      }
    }
    this.log(n, ch, 'failed', Math.max(1, delays.length), last);
    return { ok: false, attempts: Math.max(1, delays.length), detail: last };
  }

  /** Per-channel routing filters: minimum severity and quiet hours (critical can break through). */
  private filtered(c: Record<string, any>, n: Notification): string | null {
    const rank: Record<string, number> = { minor: 1, major: 2, critical: 3 };
    if (c.minSeverity && n.severity && rank[n.severity]! < rank[c.minSeverity]!) return `severity ${n.severity} below channel minimum ${c.minSeverity}`;
    const q = c.quietHours as { from: string; to: string; utcOffsetMin?: number; allowCritical?: boolean } | undefined;
    if (q) {
      const d = new Date(Date.now() + (q.utcOffsetMin ?? 0) * 60_000);
      const cur = d.getUTCHours() * 60 + d.getUTCMinutes();
      const [fh, fm] = q.from.split(':').map(Number) as [number, number];
      const [th, tm] = q.to.split(':').map(Number) as [number, number];
      const a = fh * 60 + fm, b = th * 60 + tm;
      const inside = a < b ? cur >= a && cur < b : cur >= a || cur < b;
      if (inside && !((q.allowCritical ?? true) && n.severity === 'critical')) return `quiet hours ${q.from}-${q.to}`;
    }
    return null;
  }

  private log(n: Notification, ch: { id: string; type: string }, status: string, attempts: number, detail: string) {
    this.app.db.run('INSERT INTO alert_log (org_id,incident_id,channel_id,channel_type,event,ts,status,attempts,detail) VALUES (?,?,?,?,?,?,?,?,?)',
      n.orgId, n.incidentId ?? null, ch.id, ch.type, n.event, now(), status, attempts, detail);
  }

  /** Queues an email in the outbox and relays it through SMTP when SMTP_URL is configured. */
  async email(orgId: string | null, to: string, subject: string, body: string) {
    const id = this.app.db.run('INSERT INTO outbox (org_id,to_addr,subject,body,ts) VALUES (?,?,?,?,?)', orgId, to, subject, body, now()).lastId;
    if (!this.app.config.smtpUrl) return;
    try {
      await this.smtp(to, subject, body);
      this.app.db.run("UPDATE outbox SET status = 'sent' WHERE id = ?", id);
    } catch (e) {
      this.app.db.run("UPDATE outbox SET status = 'failed' WHERE id = ?", id);
      this.app.log.warn('smtp delivery failed', { err: e });
    }
  }

  /** Tiny plain-text SMTP client (relay on a trusted network / local MTA). */
  private smtp(to: string, subject: string, body: string) {
    const u = new URL(this.app.config.smtpUrl!);
    const from = this.app.config.smtpFrom;
    return new Promise<void>((resolve, reject) => {
      const s = connect({ host: u.hostname, port: Number(u.port || 25), timeout: 8000 });
      const script = [
        `HELO vigil`, `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, `DATA`,
        `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject.replace(/[\r\n]/g, ' ')}\r\n\r\n${body.replace(/^\./gm, '..')}\r\n.`, `QUIT`,
      ];
      let step = -1;
      let buf = '';
      s.on('data', (d) => {
        buf += d.toString();
        if (!buf.endsWith('\n')) return;
        const code = Number(buf.slice(0, 3));
        buf = '';
        if (code >= 400) { s.destroy(); return reject(new Error(`SMTP ${code}`)); }
        if (++step < script.length) s.write(script[step] + '\r\n');
        else { s.end(); resolve(); }
      });
      s.on('error', reject);
      s.on('timeout', () => { s.destroy(); reject(new Error('SMTP timeout')); });
    });
  }
}
