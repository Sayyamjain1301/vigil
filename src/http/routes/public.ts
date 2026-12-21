import { z } from 'zod';
import type { Router } from '../route.js';

export function publicRoutes(r: Router) {
  const hb = z.object({ status: z.enum(['up', 'down']).default('up'), message: z.string().max(500).optional() });
  r.add({ method: 'POST', path: '/heartbeat/:token', tag: 'Heartbeat', summary: 'Ping a heartbeat monitor (cron / worker liveness). Use status=down to report failure.', auth: 'public', status: 200, body: hb, limitPerMin: 600,
    handler: (c) => c.app.monitors.recordHeartbeat(c.params.token!, c.body.status, c.body.message) });
  r.add({ method: 'GET', path: '/heartbeat/:token', tag: 'Heartbeat', summary: 'Ping a heartbeat monitor via GET (curl-friendly)', auth: 'public', limitPerMin: 600,
    handler: (c) => c.app.monitors.recordHeartbeat(c.params.token!) });

  r.add({ method: 'GET', path: '/public/status/:slug', tag: 'Public', summary: 'Status page as JSON', auth: 'public', handler: (c) => c.app.statusPages.publicView(c.params.slug!) });
  r.add({ method: 'POST', path: '/public/status/:slug/subscribe', tag: 'Public', summary: 'Subscribe an email to incident updates (double opt-in)', auth: 'public', limitPerMin: 10, status: 202,
    body: z.object({ email: z.email() }), handler: (c) => c.app.statusPages.subscribe(c.params.slug!, c.body.email) });
  r.add({ method: 'GET', path: '/public/confirm/:token', tag: 'Public', summary: 'Confirm subscription', auth: 'public', limitPerMin: 30, handler: (c) => { c.app.statusPages.confirm(c.params.token!); return { confirmed: true }; } });
  r.add({ method: 'GET', path: '/public/unsubscribe/:token', tag: 'Public', summary: 'Unsubscribe', auth: 'public', limitPerMin: 30, handler: (c) => { c.app.statusPages.unsubscribe(c.params.token!); return { unsubscribed: true }; } });

  // Server-Sent Events: live stream of everything that happens in an organisation.
  r.add({ method: 'GET', path: '/orgs/:orgId/stream', tag: 'Realtime', summary: 'Live event stream (Server-Sent Events)', auth: 'org', raw: true,
    handler: (c) => {
      const { reply, req, org } = c;
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'access-control-allow-origin': c.app.config.corsOrigin, 'x-accel-buffering': 'no' });
      res.write(`event: hello\ndata: ${JSON.stringify({ orgId: org!.id })}\n\n`);
      const off = c.app.bus.on((e) => { if (e.orgId === org!.id) res.write(`event: ${e.type}\ndata: ${JSON.stringify({ ts: e.ts, ...e.data })}\n\n`); });
      const ka = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
      req.raw.on('close', () => { off(); clearInterval(ka); });
    } });
}
