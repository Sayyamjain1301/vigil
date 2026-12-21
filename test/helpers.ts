import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { App } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { buildServer } from '../src/http/server.js';

export interface Harness {
  app: App;
  inject: (method: string, url: string, opts?: { body?: unknown; token?: string; key?: string; headers?: Record<string, string> }) => Promise<{ status: number; json: any; text: string; headers: Record<string, any> }>;
  register: (email?: string, orgName?: string) => Promise<{ token: string; orgId: string; userId: string }>;
  close: () => Promise<void>;
}

export async function harness(over: Partial<Config> = {}): Promise<Harness> {
  const config = loadConfig({
    dbPath: ':memory:', logLevel: 'silent', allowPrivateTargets: true, minIntervalS: 1, notifyRetryDelaysMs: [0],
    jwtSecret: 'test-secret', rateLimitPerMin: 100_000, authRateLimitPerMin: 100_000, lockoutThreshold: 3, ...over,
  }, {});
  const app = new App(config);
  const { fastify, router } = await buildServer(app);
  await fastify.ready();
  let n = 0;
  return {
    app,
    async inject(method, url, opts = {}) {
      const headers: Record<string, string> = {};
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (opts.key) headers['x-api-key'] = opts.key;
      Object.assign(headers, opts.headers ?? {});
      const res = await fastify.inject({ method: method as any, url, headers, payload: opts.body as any });
      let json: any = null;
      try { json = JSON.parse(res.body); } catch { /* not json */ }
      return { status: res.statusCode, json, text: res.body, headers: res.headers };
    },
    async register(email = `user${++n}@example.com`, orgName = `Org ${n}`) {
      const r = await fastify.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { email, name: 'Tester', password: 'Passw0rdXYZ', orgName } });
      const j = r.json();
      return { token: j.token, orgId: j.orgId, userId: j.user.id };
    },
    async close() { router.limiter.close(); await fastify.close(); await app.close(); },
  };
}

export interface Target { url: string; setStatus: (n: number) => void; setBody: (s: string) => void; setDelay: (ms: number) => void; close: () => Promise<void>; hits: () => number }

/** Local HTTP server whose behaviour tests can flip at runtime. */
export async function target(): Promise<Target> {
  let status = 200, body = 'ok', delay = 0, hits = 0;
  const s: Server = createServer((_req, res) => {
    hits++;
    setTimeout(() => { res.writeHead(status, { 'content-type': 'text/plain' }); res.end(body); }, delay);
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
    setStatus: (n) => (status = n), setBody: (b) => (body = b), setDelay: (d) => (delay = d), hits: () => hits,
    close: () => new Promise((r) => { s.closeAllConnections(); s.close(() => r()); }),
  };
}

export interface Receiver { url: string; requests: Array<{ headers: IncomingMessage['headers']; body: string }>; close: () => Promise<void> }
export async function receiver(): Promise<Receiver> {
  const requests: Receiver['requests'] = [];
  const s = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => { requests.push({ headers: req.headers, body: b }); res.writeHead(200); res.end('ok'); });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, requests, close: () => new Promise((r) => { s.closeAllConnections(); s.close(() => r()); }) };
}

export async function waitFor<T>(fn: () => T | undefined | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
}
