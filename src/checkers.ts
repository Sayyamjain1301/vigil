import { createConnection } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { promises as dns } from 'node:dns';
import { assertPublicHost } from './net-guard.js';
import { jsonPath } from './util.js';

export type MonitorType = 'http' | 'tcp' | 'dns' | 'tls' | 'heartbeat';
export type CheckStatus = 'up' | 'down' | 'degraded';

export interface CheckOutcome {
  status: CheckStatus;
  latencyMs: number;
  statusCode?: number;
  message: string;
}

export interface CheckTarget {
  type: MonitorType;
  target: string;
  config: Record<string, any>;
  timeoutMs: number;
}

const MAX_BODY = 1_000_000;

function statusAllowed(code: number, expected?: Array<number | string>): boolean {
  if (!expected?.length) return code >= 200 && code < 400;
  return expected.some((e) => {
    if (typeof e === 'number') return e === code;
    const m = /^([1-5])xx$/i.exec(e);
    if (m) return Math.floor(code / 100) === Number(m[1]);
    const r = /^(\d{3})-(\d{3})$/.exec(e);
    return r ? code >= Number(r[1]) && code <= Number(r[2]) : false;
  });
}

async function checkHttp(t: CheckTarget, allowPrivate: boolean): Promise<CheckOutcome> {
  const c = t.config;
  const url = new URL(t.target);
  await assertPublicHost(url.hostname, allowPrivate);
  const started = performance.now();
  const res = await fetch(url, {
    method: c.method ?? 'GET',
    headers: { 'user-agent': 'Vigil-Monitor/1.0', ...(c.headers ?? {}) },
    body: c.body && !['GET', 'HEAD'].includes(c.method ?? 'GET') ? c.body : undefined,
    redirect: c.followRedirects === false ? 'manual' : 'follow',
    signal: AbortSignal.timeout(t.timeoutMs),
  });
  const needBody = c.keyword !== undefined || c.jsonPath !== undefined;
  let text = '';
  if (needBody) text = (await res.text()).slice(0, MAX_BODY);
  else await res.body?.cancel();
  const latencyMs = Math.round(performance.now() - started);

  if (!statusAllowed(res.status, c.expectedStatus)) {
    return { status: 'down', latencyMs, statusCode: res.status, message: `Unexpected status ${res.status}` };
  }
  if (c.keyword !== undefined) {
    const found = text.includes(c.keyword);
    if (c.keywordMode === 'absent' ? found : !found) {
      return { status: 'down', latencyMs, statusCode: res.status, message: `Keyword "${c.keyword}" ${c.keywordMode === 'absent' ? 'present' : 'missing'}` };
    }
  }
  if (c.jsonPath !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 'down', latencyMs, statusCode: res.status, message: 'Response body is not valid JSON' };
    }
    const actual = jsonPath(parsed, c.jsonPath);
    if (c.jsonExpected === undefined ? actual === undefined : JSON.stringify(actual) !== JSON.stringify(c.jsonExpected)) {
      return { status: 'down', latencyMs, statusCode: res.status, message: `JSON assertion failed at ${c.jsonPath} (got ${JSON.stringify(actual)})` };
    }
  }
  if (c.maxLatencyMs && latencyMs > c.maxLatencyMs) {
    return { status: 'degraded', latencyMs, statusCode: res.status, message: `Slow response ${latencyMs}ms > ${c.maxLatencyMs}ms` };
  }
  return { status: 'up', latencyMs, statusCode: res.status, message: `HTTP ${res.status}` };
}

function parseHostPort(target: string, defPort?: number): { host: string; port: number } {
  const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(target);
  if (!m) throw new Error(`Invalid host:port "${target}"`);
  const port = m[3] ? Number(m[3]) : defPort;
  if (!port) throw new Error('Port is required');
  return { host: (m[1] ?? m[2])!, port };
}

async function checkTcp(t: CheckTarget, allowPrivate: boolean): Promise<CheckOutcome> {
  const { host, port } = parseHostPort(t.target);
  await assertPublicHost(host, allowPrivate);
  const started = performance.now();
  await new Promise<void>((resolve, reject) => {
    const s = createConnection({ host, port, timeout: t.timeoutMs });
    s.once('connect', () => (s.destroy(), resolve()));
    s.once('timeout', () => (s.destroy(), reject(new Error('Connection timed out'))));
    s.once('error', reject);
  });
  return { status: 'up', latencyMs: Math.round(performance.now() - started), message: `TCP ${host}:${port} reachable` };
}

async function checkDns(t: CheckTarget): Promise<CheckOutcome> {
  const type = (t.config.recordType ?? 'A') as 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS';
  const started = performance.now();
  const resolver = new dns.Resolver({ timeout: t.timeoutMs, tries: 1 });
  if (t.config.nameserver) resolver.setServers([t.config.nameserver]);
  const recs = (await resolver.resolve(t.target, type)) as any[];
  const flat = recs.map((r) => (typeof r === 'string' ? r : Array.isArray(r) ? r.join('') : r.exchange ?? JSON.stringify(r)));
  const latencyMs = Math.round(performance.now() - started);
  if (t.config.expected && !flat.includes(t.config.expected)) {
    return { status: 'down', latencyMs, message: `${type} record mismatch: expected ${t.config.expected}, got ${flat.join(', ')}` };
  }
  return { status: 'up', latencyMs, message: `${type}: ${flat.join(', ')}` };
}

async function checkTls(t: CheckTarget, allowPrivate: boolean): Promise<CheckOutcome> {
  const { host, port } = parseHostPort(t.target, 443);
  await assertPublicHost(host, allowPrivate);
  const started = performance.now();
  const info = await new Promise<{ validTo: Date; authorized: boolean; authError?: string }>((resolve, reject) => {
    const s = tlsConnect({ host, port, servername: host, rejectUnauthorized: false, timeout: t.timeoutMs }, () => {
      const cert = s.getPeerCertificate();
      const out = { validTo: new Date(cert.valid_to), authorized: s.authorized, authError: s.authorizationError ? String(s.authorizationError) : undefined };
      s.destroy();
      resolve(out);
    });
    s.once('timeout', () => (s.destroy(), reject(new Error('TLS handshake timed out'))));
    s.once('error', reject);
  });
  const latencyMs = Math.round(performance.now() - started);
  const days = Math.floor((info.validTo.getTime() - Date.now()) / 86_400_000);
  if (!info.authorized) return { status: 'down', latencyMs, message: `Certificate invalid: ${info.authError}` };
  if (days < 0) return { status: 'down', latencyMs, message: `Certificate expired ${-days} day(s) ago` };
  if (days < (t.config.critDays ?? 3)) return { status: 'down', latencyMs, message: `Certificate expires in ${days} day(s)` };
  if (days < (t.config.warnDays ?? 14)) return { status: 'degraded', latencyMs, message: `Certificate expires in ${days} day(s)` };
  return { status: 'up', latencyMs, message: `Certificate valid for ${days} more day(s)` };
}

export async function runCheck(t: CheckTarget, opts: { allowPrivate: boolean }): Promise<CheckOutcome> {
  const started = performance.now();
  try {
    switch (t.type) {
      case 'http': return await checkHttp(t, opts.allowPrivate);
      case 'tcp': return await checkTcp(t, opts.allowPrivate);
      case 'dns': return await checkDns(t);
      case 'tls': return await checkTls(t, opts.allowPrivate);
      default: return { status: 'down', latencyMs: 0, message: `Unsupported active check type ${t.type}` };
    }
  } catch (e: any) {
    const name = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'Timed out' : (e?.cause?.code ?? e?.code ?? e?.message ?? 'Check failed');
    return { status: 'down', latencyMs: Math.round(performance.now() - started), message: String(name) };
  }
}
