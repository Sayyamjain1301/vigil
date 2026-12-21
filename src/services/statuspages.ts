import { z } from 'zod';
import type { App } from '../app.js';
import { conflict, notFound } from '../errors.js';
import { DAY, escapeHtml, newId, now, parseJson, randomKey, slugify } from '../util.js';

export const componentSchema = z.object({ name: z.string().min(1).max(100), monitorId: z.string(), description: z.string().max(300).optional() });
export type Component = z.infer<typeof componentSchema>;

const ORDER = ['operational', 'degraded', 'partial_outage', 'major_outage'] as const;
const LABEL: Record<string, string> = { operational: 'Operational', degraded: 'Degraded performance', partial_outage: 'Partial outage', major_outage: 'Major outage', maintenance: 'Under maintenance' };

export class StatusPageService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  private toPage(r: any) {
    return { id: r.id, slug: r.slug, title: r.title, description: r.description, components: parseJson<Component[]>(r.components, []), published: !!r.published, createdAt: r.created_at, url: `${this.app.config.publicUrl}/status/${r.slug}` };
  }
  private checkComponents(orgId: string, comps: Component[]) { for (const c of comps) this.app.monitors.get(orgId, c.monitorId); }

  create(orgId: string, i: { title: string; slug?: string; description?: string; components: Component[]; published?: boolean }) {
    this.checkComponents(orgId, i.components);
    const slug = slugify(i.slug ?? i.title);
    if (this.db.get('SELECT 1 FROM status_pages WHERE slug = ?', slug)) throw conflict(`Slug "${slug}" is taken`);
    const id = newId('pg');
    this.db.run('INSERT INTO status_pages (id,org_id,slug,title,description,components,published,created_at) VALUES (?,?,?,?,?,?,?,?)',
      id, orgId, slug, i.title, i.description ?? '', JSON.stringify(i.components), i.published ?? true, now());
    return this.get(orgId, id);
  }
  get(orgId: string, id: string) {
    const r = this.db.get('SELECT * FROM status_pages WHERE id = ? AND org_id = ?', id, orgId);
    if (!r) throw notFound('Status page');
    return this.toPage(r);
  }
  list(orgId: string) { return this.db.all('SELECT * FROM status_pages WHERE org_id = ? ORDER BY created_at', orgId).map((r) => this.toPage(r)); }
  update(orgId: string, id: string, i: { title?: string; description?: string; components?: Component[]; published?: boolean }) {
    const cur = this.get(orgId, id);
    if (i.components) this.checkComponents(orgId, i.components);
    this.db.run('UPDATE status_pages SET title=?, description=?, components=?, published=? WHERE id=?',
      i.title ?? cur.title, i.description ?? cur.description, JSON.stringify(i.components ?? cur.components), i.published ?? cur.published, id);
    return this.get(orgId, id);
  }
  delete(orgId: string, id: string) {
    if (!this.db.run('DELETE FROM status_pages WHERE id = ? AND org_id = ?', id, orgId).changes) throw notFound('Status page');
  }
  listSubscribers(orgId: string, id: string) {
    this.get(orgId, id);
    return this.db.all('SELECT id, email, confirmed, created_at AS createdAt FROM subscribers WHERE page_id = ? ORDER BY created_at', id);
  }

  private componentStatus(monitorStatus: string): string {
    return ({ up: 'operational', degraded: 'degraded', down: 'major_outage', maintenance: 'maintenance', unknown: 'operational' } as Record<string, string>)[monitorStatus] ?? 'operational';
  }

  /** Public view: components with live status, 90-day history, active incidents and maintenance. */
  publicView(slug: string) {
    const r = this.db.get('SELECT * FROM status_pages WHERE slug = ? AND published = 1', slug);
    if (!r) throw notFound('Status page');
    const page = this.toPage(r);
    const t = now();
    const components = page.components.map((c) => {
      const m = this.app.monitors.getAny(c.monitorId);
      return {
        name: c.name, description: c.description ?? '', monitorId: c.monitorId,
        status: m ? this.componentStatus(m.status) : 'operational',
        uptime90d: m ? this.app.analytics.uptime(m.id, t - 90 * DAY).uptimePct : null,
        history: m ? this.app.analytics.dailyHistory(m.id, 90) : [],
      };
    });
    const worst = components.reduce((w, c) => Math.max(w, ORDER.indexOf(c.status as any)), 0);
    const down = components.filter((c) => c.status === 'major_outage').length;
    const overall = down > 0 && down < components.length ? 'partial_outage' : ORDER[worst]!;
    const ids = page.components.map((c) => c.monitorId);
    const incidents = this.db.all('SELECT * FROM incidents WHERE org_id = ? AND public = 1 AND created_at >= ? ORDER BY created_at DESC LIMIT 50', r.org_id, t - 14 * DAY)
      .filter((i) => i.monitor_id === null || ids.includes(i.monitor_id))
      .map((i) => ({ id: i.id, title: i.title, status: i.status, severity: i.severity, createdAt: i.created_at, resolvedAt: i.resolved_at,
        state: i.public_state, updates: this.app.incidents.timeline(i.id).filter((u: any) => u.kind !== 'alert' && !u.internal).map((u: any) => ({ ts: u.ts, message: u.message })) }));
    const maintenance = this.app.monitors.listMaintenance(r.org_id).filter((w) => w.endsAt >= t && (!w.monitorIds.length || w.monitorIds.some((m) => ids.includes(m))));
    return { page: { title: page.title, description: page.description, slug: page.slug }, status: overall, statusLabel: LABEL[overall], components, incidents, maintenance, generatedAt: t };
  }

  renderHtml(slug: string): string {
    const v = this.publicView(slug);
    const color: Record<string, string> = { operational: '#30a46c', degraded: '#f5a524', partial_outage: '#f76b15', major_outage: '#e5484d', maintenance: '#3b82f6' };
    const bar = (h: { date: string; uptimePct: number | null }) => {
      const c = h.uptimePct === null ? '#d4d4d8' : h.uptimePct >= 99.5 ? '#30a46c' : h.uptimePct >= 95 ? '#f5a524' : '#e5484d';
      return `<i title="${h.date}: ${h.uptimePct === null ? 'no data' : h.uptimePct + '%'}" style="background:${c}"></i>`;
    };
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(v.page.title)} — Status</title><link rel="alternate" type="application/atom+xml" href="/status/${escapeHtml(slug)}/feed.atom">
<style>body{font:15px/1.5 system-ui,sans-serif;background:#fafafa;color:#18181b;margin:0}main{max-width:760px;margin:0 auto;padding:32px 16px}
.banner{padding:18px 20px;border-radius:10px;color:#fff;font-weight:600;font-size:18px}.card{background:#fff;border:1px solid #e4e4e7;border-radius:10px;padding:16px 20px;margin:16px 0}
.row{display:flex;justify-content:space-between;align-items:center;gap:8px}.bars{display:flex;gap:2px;margin-top:10px}.bars i{flex:1;height:28px;border-radius:2px}
.muted{color:#71717a;font-size:13px}h2{font-size:16px;margin:28px 0 8px}.pill{font-size:12px;padding:2px 8px;border-radius:99px;color:#fff}</style></head><body><main>
<h1>${escapeHtml(v.page.title)}</h1><p class="muted">${escapeHtml(v.page.description)}</p>
<div class="banner" style="background:${color[v.status]}">${v.statusLabel}</div>
${v.maintenance.length ? `<h2>Scheduled maintenance</h2>${v.maintenance.map((m) => `<div class="card"><b>${escapeHtml(m.name)}</b><div class="muted">${new Date(m.startsAt).toUTCString()} → ${new Date(m.endsAt).toUTCString()}</div></div>`).join('')}` : ''}
<h2>Components</h2>${v.components.map((c) => `<div class="card"><div class="row"><b>${escapeHtml(c.name)}</b><span class="pill" style="background:${color[c.status]}">${LABEL[c.status]}</span></div>
<div class="muted">${escapeHtml(c.description)}</div><div class="bars">${c.history.map(bar).join('')}</div><div class="row muted"><span>90 days ago</span><span>${c.uptime90d ?? '–'}% uptime</span><span>Today</span></div></div>`).join('')}
<h2>Past incidents (14 days)</h2>${v.incidents.length ? v.incidents.map((i) => `<div class="card"><div class="row"><b>${escapeHtml(i.title)}</b><span class="pill" style="background:${i.status === 'resolved' ? '#30a46c' : '#e5484d'}">${i.status}</span></div>
<div class="muted">${new Date(i.createdAt).toUTCString()}</div>${i.updates.map((u: any) => `<div class="muted">• ${escapeHtml(u.message)}</div>`).join('')}</div>`).join('') : '<p class="muted">No incidents reported.</p>'}
<h2>Subscribe to updates</h2><form id="f" class="row"><input name="email" type="email" required placeholder="you@example.com" style="flex:1;padding:8px"><button style="padding:8px 14px">Subscribe</button></form><p id="m" class="muted"></p>
<script>f.onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/v1/public/status/${escapeHtml(slug)}/subscribe',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:f.email.value})});m.textContent=r.ok?'Check your inbox to confirm.':'Could not subscribe.'}</script>
<p class="muted">Powered by Vigil · updated ${new Date(v.generatedAt).toUTCString()}</p></main></body></html>`;
  }

  atomFeed(slug: string): string {
    const v = this.publicView(slug);
    const base = this.app.config.publicUrl;
    return `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>${escapeHtml(v.page.title)} status</title>
<id>${base}/status/${slug}</id><updated>${new Date(v.generatedAt).toISOString()}</updated><link href="${base}/status/${slug}"/>
${v.incidents.map((i) => `<entry><id>${base}/status/${slug}#${i.id}</id><title>${escapeHtml(i.title)} [${i.status}]</title><updated>${new Date(i.resolvedAt ?? i.createdAt).toISOString()}</updated>
<content type="text">${escapeHtml(i.updates.map((u: any) => u.message).join('\n'))}</content></entry>`).join('')}</feed>`;
  }

  badge(monitorId: string, kind: 'status' | 'uptime'): string | null {
    const m = this.app.monitors.getAny(monitorId);
    if (!m) return null;
    const published = this.db.all('SELECT components FROM status_pages WHERE org_id = ? AND published = 1', m.orgId).some((p) => parseJson<Component[]>(p.components, []).some((c) => c.monitorId === m.id));
    if (!published) return null;
    const label = kind === 'uptime' ? 'uptime 30d' : 'status';
    const u = this.app.analytics.uptime(m.id, now() - 30 * DAY).uptimePct;
    const value = kind === 'uptime' ? (u === null ? 'n/a' : `${u}%`) : m.status;
    const col = kind === 'uptime' ? (u === null ? '#9ca3af' : u >= 99.9 ? '#30a46c' : u >= 99 ? '#f5a524' : '#e5484d') : ({ up: '#30a46c', degraded: '#f5a524', down: '#e5484d' } as Record<string, string>)[m.status] ?? '#9ca3af';
    const w1 = label.length * 6.5 + 14, w2 = value.length * 6.5 + 14;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w1 + w2}" height="20" role="img" aria-label="${escapeHtml(label)}: ${escapeHtml(value)}"><rect width="${w1}" height="20" fill="#52525b"/><rect x="${w1}" width="${w2}" height="20" fill="${col}"/>
<g fill="#fff" font-family="Verdana,sans-serif" font-size="11" text-anchor="middle"><text x="${w1 / 2}" y="14">${escapeHtml(label)}</text><text x="${w1 + w2 / 2}" y="14">${escapeHtml(value)}</text></g></svg>`;
  }

  // ---- subscribers ----------------------------------------------------------------------------
  async subscribe(slug: string, email: string) {
    const p = this.db.get('SELECT id, title FROM status_pages WHERE slug = ? AND published = 1', slug);
    if (!p) throw notFound('Status page');
    email = email.toLowerCase();
    const existing = this.db.get('SELECT token, confirmed FROM subscribers WHERE page_id = ? AND email = ?', p.id, email);
    if (existing?.confirmed) return { ok: true };
    const token = existing?.token ?? randomKey(18);
    if (!existing) this.db.run('INSERT INTO subscribers (id,page_id,email,token,created_at) VALUES (?,?,?,?,?)', newId('sub'), p.id, email, token, now());
    await this.app.notifier.email(null, email, `Confirm your subscription to ${p.title}`, `Confirm: ${this.app.config.publicUrl}/api/v1/public/confirm/${token}`);
    return { ok: true };
  }
  confirm(token: string) {
    if (!this.db.run('UPDATE subscribers SET confirmed = 1 WHERE token = ?', token).changes) throw notFound('Subscription');
  }
  unsubscribe(token: string) {
    if (!this.db.run('DELETE FROM subscribers WHERE token = ?', token).changes) throw notFound('Subscription');
  }
}
