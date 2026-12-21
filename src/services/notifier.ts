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
}

export interface DeliveryResult { ok: boolean; attempts: number; detail: string }

const COLORS: Record<string, number> = { 'incident.opened': 0xe5484d, 'incident.acknowledged': 0xf5a524, 'incident.resolved': 0x30a46c, test: 0x3b82f6 };

export class Notifier {
  constructor(private app: App) {}

  private text(n: Notification) {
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

  private async sendOnce(ch: { type: string; config: Record<string, any> }, n: Notification) {
    const c = ch.config;
    switch (ch.type) {
      case 'webhook': {
        const ts = String(Math.floor(Date.now() / 1000));
        const body = { ...n, ts: Number(ts) };
        const headers: Record<string, string> = { 'x-vigil-event': n.event, 'x-vigil-timestamp': ts, ...(c.headers ?? {}) };
        if (c.secret) headers['x-vigil-signature'] = `sha256=${hmacHex(c.secret, `${ts}.${JSON.stringify(body)}`)}`;
        return this.post(c.url, body, headers);
      }
      case 'slack':
        return this.post(c.url, { text: this.text(n), attachments: [{ color: n.event === 'incident.resolved' ? 'good' : 'danger', text: n.message }] });
      case 'discord':
        return this.post(c.url, { content: this.text(n), embeds: [{ title: n.title, description: n.message, color: COLORS[n.event] ?? 0x808080 }] });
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
