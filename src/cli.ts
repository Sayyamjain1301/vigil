#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONF = join(homedir(), '.config', 'vigil', 'config.json');
type Conf = { url?: string; key?: string; org?: string };
const load = (): Conf => { try { return JSON.parse(readFileSync(CONF, 'utf8')); } catch { return {}; } };
const save = (c: Conf) => { mkdirSync(join(homedir(), '.config', 'vigil'), { recursive: true }); writeFileSync(CONF, JSON.stringify(c, null, 2), { mode: 0o600 }); };

const HELP = `vigil — command line for the Vigil API

  vigil login <url> <api-key> <org-id>     store credentials (~/.config/vigil/config.json, mode 600)
  vigil status                              overview of the organisation
  vigil monitors                            list monitors
  vigil add <name> <http|tcp|dns|tls> <target> [intervalS]
  vigil check <monitor-id>                  run a check right now
  vigil pause|resume <monitor-id>
  vigil incidents [--all]                   list active incidents
  vigil ack|resolve <incident-id>           acknowledge / resolve
  vigil trigger <dedupe-key> <title>        raise an incident through the inbound event API
  vigil export > backup.json                export configuration
  vigil alerts [--all]                      firing alerts (add --all for resolved / suppressed too)
  vigil silence <matchers> [minutes]        silence alerts, e.g. vigil silence "env=staging,team=web" 120
  vigil oncall                              who is on call right now
  vigil services                            service catalogue with live health
  vigil deploy <service> <version> [env]    record a deployment (call from CI)
  vigil dora [days]                         DORA metrics
  vigil config-export > vigil.json          export the org as a declarative spec
  vigil apply <file.json> [--yes] [--prune] reconcile the org against a spec (dry-run unless --yes)
  vigil postmortem <incident-id>            print a Markdown post-mortem
  vigil heartbeat <url>                     ping a heartbeat URL (for cron jobs)
`;

async function call(c: Conf, method: string, path: string, body?: unknown) {
  if (!c.url || !c.key || !c.org) throw new Error('Not logged in. Run: vigil login <url> <api-key> <org-id>');
  const r = await fetch(`${c.url}/api/v1/orgs/${c.org}${path}`, { method, headers: { 'x-api-key': c.key, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 204) return {};
  const j: any = await r.json();
  if (!r.ok) throw new Error(j.error?.message ?? `HTTP ${r.status}`);
  return j;
}
const ICON: Record<string, string> = { up: '●', down: '✖', degraded: '▲', unknown: '○', maintenance: '◆' };

async function main() {
  const [cmd, ...a] = process.argv.slice(2);
  const c = load();
  switch (cmd) {
    case 'login': { const [url, key, org] = a; if (!url || !key || !org) throw new Error('usage: vigil login <url> <api-key> <org-id>'); save({ url: url.replace(/\/$/, ''), key, org }); console.log('Credentials saved.'); break; }
    case 'status': { const o = await call(c, 'GET', '/overview'); console.log(JSON.stringify(o, null, 2)); break; }
    case 'monitors': { const l = await call(c, 'GET', '/monitors?limit=200'); for (const m of l.items) console.log(`${ICON[m.status] ?? '?'} ${m.id}  ${m.name.padEnd(28)} ${m.type.padEnd(9)} ${m.status.padEnd(11)} ${m.target}`); break; }
    case 'add': { const [name, type, target, i] = a; const m = await call(c, 'POST', '/monitors', { name, type, target, intervalS: i ? Number(i) : 60 }); console.log(`Created ${m.id}${m.heartbeatUrl ? `\nHeartbeat URL: ${m.heartbeatUrl}` : ''}`); break; }
    case 'check': console.log(JSON.stringify(await call(c, 'POST', `/monitors/${a[0]}/check`), null, 2)); break;
    case 'pause': case 'resume': await call(c, 'POST', `/monitors/${a[0]}/${cmd}`); console.log('ok'); break;
    case 'incidents': { const l = await call(c, 'GET', `/incidents?limit=50${a.includes('--all') ? '' : '&status=active'}`); for (const i of l.items) console.log(`${i.id}  ${i.severity.padEnd(8)} ${i.status.padEnd(13)} ${i.title}`); if (!l.items.length) console.log('No incidents.'); break; }
    case 'ack': console.log((await call(c, 'POST', `/incidents/${a[0]}/acknowledge`)).status); break;
    case 'resolve': console.log((await call(c, 'POST', `/incidents/${a[0]}/resolve`, {})).status); break;
    case 'trigger': console.log(JSON.stringify(await call(c, 'POST', '/events', { action: 'trigger', dedupeKey: a[0], title: a.slice(1).join(' ') || a[0] }))); break;
    case 'export': console.log(JSON.stringify(await call(c, 'GET', '/export'), null, 2)); break;
    case 'alerts': { const l = await call(c, 'GET', `/alerts?limit=100${a.includes('--all') ? '' : '&status=firing'}`); for (const x of l.items) console.log(`${x.id}  ${x.severity.padEnd(8)} ${x.status.padEnd(10)} x${String(x.count).padEnd(4)} ${x.title}`); if (!l.items.length) console.log('No alerts.'); break; }
    case 'silence': { const [m, min] = a; if (!m) throw new Error('usage: vigil silence "label=value,label2=~regex" [minutes]'); const s2 = await call(c, 'POST', '/silences', { matchers: m.split(',').map((x) => x.trim()).filter(Boolean), durationMin: min ? Number(min) : 60 }); console.log(`Silence ${s2.id} active until ${new Date(s2.endsAt).toLocaleString()}`); break; }
    case 'oncall': { for (const x of await call(c, 'GET', '/oncall/now')) console.log(`${x.schedule.padEnd(24)} ${x.user ? `${x.user.name} <${x.user.email}>` : 'NOBODY'}${x.until ? `  (until ${new Date(x.until).toLocaleString()})` : ''}`); break; }
    case 'services': { const o = await call(c, 'GET', '/catalog/overview'); for (const x of o.services) console.log(`${x.status === 'operational' ? '●' : x.status === 'degraded' ? '▲' : '✖'} T${x.tier}  ${x.name.padEnd(28)} ${x.status}${x.impactedByDependency ? `  (impacted by ${x.upstreamIssues.map((u: any) => u.name).join(', ')})` : ''}`); if (!o.services.length) console.log('No services registered.'); break; }
    case 'deploy': { const [service, version, environment] = a; if (!service || !version) throw new Error('usage: vigil deploy <service> <version> [environment]'); const d = await call(c, 'POST', '/deployments', { service, version, ...(environment ? { environment } : {}) }); console.log(`Recorded ${d.id}`); break; }
    case 'dora': console.log(JSON.stringify(await call(c, 'GET', `/dora?days=${a[0] ?? 30}`), null, 2)); break;
    case 'config-export': console.log(JSON.stringify(await call(c, 'GET', '/config/export'), null, 2)); break;
    case 'apply': {
      const file = a.find((x) => !x.startsWith('--')); if (!file) throw new Error('usage: vigil apply <file.json> [--yes] [--prune]');
      const out = await call(c, 'POST', `/config/apply?dryRun=${a.includes('--yes') ? 'false' : 'true'}&prune=${a.includes('--prune')}`, JSON.parse(readFileSync(file, 'utf8')));
      const sym: Record<string, string> = { create: '+', update: '~', delete: '-', unchanged: '=', error: '!' };
      for (const p of out.plan) console.log(`${sym[p.action]} ${p.kind.padEnd(10)} ${p.name}${p.detail ? `  — ${p.detail}` : ''}`);
      console.log(`${out.dryRun ? 'Dry run (nothing changed; add --yes to apply). ' : 'Applied. '}${Object.entries(out.summary).map(([k, v]) => `${v} ${k}`).join(', ')}`);
      if (out.summary.error) process.exitCode = 1;
      break;
    }
    case 'postmortem': { const r = await fetch(`${c.url}/api/v1/orgs/${c.org}/incidents/${a[0]}/postmortem.md`, { headers: { 'x-api-key': c.key ?? '' } }); console.log(await r.text()); break; }
    case 'heartbeat': { const r = await fetch(a[0]!); console.log(r.ok ? 'ok' : `failed: HTTP ${r.status}`); process.exitCode = r.ok ? 0 : 1; break; }
    default: console.log(HELP);
  }
}
main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
