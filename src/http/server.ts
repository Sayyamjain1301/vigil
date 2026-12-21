import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import type { App } from '../app.js';
import { HttpError, notFound } from '../errors.js';
import { safeEqual } from '../util.js';
import { dashboardHtml } from './dashboard.js';
import { buildOpenApi } from './openapi.js';
import { Router } from './route.js';
import { alertingRoutes } from './routes/alerting.js';
import { authRoutes } from './routes/auth.js';
import { incidentRoutes } from './routes/incidents.js';
import { insightRoutes } from './routes/insights.js';
import { monitorRoutes } from './routes/monitors.js';
import { publicRoutes } from './routes/public.js';
import { catalogRoutes } from './routes/catalog.js';
import { platformRoutes } from './routes/platform.js';
import { reliabilityRoutes } from './routes/reliability.js';
import { responseRoutes } from './routes/response.js';
import { signalRoutes } from './routes/signals.js';

export async function buildServer(app: App): Promise<{ fastify: FastifyInstance; router: Router }> {
  const f = Fastify({ logger: false, bodyLimit: 1_048_576, trustProxy: true });
  // Accept an empty body with a JSON content-type (e.g. action endpoints like /acknowledge).
  f.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = String(body);
    if (!text.trim()) return done(null, {});
    try { done(null, JSON.parse(text)); } catch { const e: any = new Error('Invalid JSON body'); e.statusCode = 400; done(e, undefined); }
  });
  // Some senders (AWS SNS, UptimeRobot) do not use application/json.
  f.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
    try { done(null, JSON.parse(String(body))); } catch { done(null, { raw: String(body) }); }
  });
  f.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });
  const router = new Router();
  [authRoutes, monitorRoutes, incidentRoutes, alertingRoutes, insightRoutes, publicRoutes, signalRoutes, catalogRoutes, responseRoutes, reliabilityRoutes, platformRoutes].forEach((reg) => reg(router));

  f.addHook('onRequest', async (req, reply) => {
    const id = (req.headers['x-request-id'] as string) || randomUUID();
    (req as any).rid = id;
    (req as any).t0 = performance.now();
    reply.header('x-request-id', id)
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('x-frame-options', 'SAMEORIGIN')
      .header('access-control-allow-origin', app.config.corsOrigin)
      .header('access-control-allow-headers', 'authorization,content-type,x-api-key,x-request-id')
      .header('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') return reply.status(204).send();
  });
  f.addHook('onResponse', async (req, reply) => {
    app.log.debug('request', { rid: (req as any).rid, method: req.method, url: req.url.split('?')[0], status: reply.statusCode, ms: Math.round(performance.now() - (req as any).t0) });
  });

  f.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'bad_request', message: 'Validation failed', details: err.issues } });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: { code: err.code ?? 'bad_request', message: err.message } });
    app.log.error('unhandled error', { rid: (req as any).rid, err });
    return reply.status(500).send({ error: { code: 'internal', message: 'Internal server error', requestId: (req as any).rid } });
  });
  f.setNotFoundHandler((req, reply) => reply.status(404).send({ error: { code: 'not_found', message: `Route ${req.method} ${req.url} not found` } }));

  router.mount(f, app);

  // ---- operational endpoints -------------------------------------------------------------
  f.get('/healthz', async () => ({ status: 'ok', uptimeS: Math.round(process.uptime()) }));
  f.get('/readyz', async (_req, reply) => {
    try { app.db.get('SELECT 1'); return { status: 'ready' }; } catch { return reply.status(503).send({ status: 'unavailable' }); }
  });
  f.get('/metrics', async (req, reply) => {
    const tok = app.config.metricsToken;
    if (tok && !safeEqual(String(req.headers.authorization ?? ''), `Bearer ${tok}`)) return reply.status(401).send('unauthorized');
    return reply.header('content-type', 'text/plain; version=0.0.4').send(app.analytics.prometheus());
  });
  const spec = buildOpenApi(router, app.config.publicUrl);
  f.get('/api/v1/openapi.json', async () => spec);
  f.get('/docs', async (_req, reply) => reply.header('content-type', 'text/html').send(
    `<!doctype html><html><head><title>Vigil API</title><meta charset="utf-8"></head><body><redoc spec-url="/api/v1/openapi.json"></redoc><script src="https://cdn.redoc.ly/redoc/latest/bundles/redoc.standalone.js"></script></body></html>`));

  // ---- public pages ----------------------------------------------------------------------------
  f.get('/status/:slug', async (req, reply) => reply.header('content-type', 'text/html; charset=utf-8').header('cache-control', 'public, max-age=15').send(app.statusPages.renderHtml((req.params as any).slug)));
  f.get('/status/:slug/feed.atom', async (req, reply) => reply.header('content-type', 'application/atom+xml').send(app.statusPages.atomFeed((req.params as any).slug)));
  f.get('/badge/:file', async (req, reply) => {
    const file = (req.params as any).file as string;
    const id = file.replace(/\.svg$/, '');
    const svg = app.statusPages.badge(id, (req.query as any)?.type === 'uptime' ? 'uptime' : 'status');
    if (!svg) throw notFound('Badge');
    return reply.header('content-type', 'image/svg+xml').header('cache-control', 'public, max-age=60').send(svg);
  });
  f.get('/', async (_req, reply) => reply.header('content-type', 'text/html; charset=utf-8').send(dashboardHtml()));

  return { fastify: f, router };
}
