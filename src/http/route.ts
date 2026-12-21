import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.js';
import { badRequest, forbidden, tooMany, unauthorized } from '../errors.js';
import { ROLE_RANK, type Role, type Scope } from '../services/accounts.js';
import { sha256, verifyJwt } from '../util.js';
import { RateLimiter } from './ratelimit.js';

export interface Auth {
  kind: 'user' | 'apikey';
  userId?: string;
  keyId?: string;
  keyOrgId?: string;
  scopes?: Scope[];
}

export interface Ctx<B = any, Q = any> {
  app: App;
  req: FastifyRequest;
  reply: FastifyReply;
  body: B;
  query: Q;
  params: Record<string, string>;
  auth: Auth | null;
  org: { id: string; role: Role } | null;
  /** Stable identifier of whoever performs the action, for audit trails. */
  actor: string;
}

export interface RouteSpec<B = any, Q = any> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  summary: string;
  tag: string;
  /** public: no auth. user: JWT only. org: JWT or API key scoped to :orgId. */
  auth: 'public' | 'user' | 'org';
  role?: Role;
  body?: z.ZodType<B>;
  query?: z.ZodType<Q>;
  status?: number;
  limitPerMin?: number;
  /** Handler writes the reply itself (HTML, CSV, SSE ...). */
  raw?: boolean;
  handler: (c: Ctx<B, Q>) => unknown | Promise<unknown>;
}

const keyRole = (scopes: Scope[]): Role => (scopes.includes('admin') ? 'admin' : scopes.includes('write') ? 'member' : 'viewer');

export class Router {
  specs: RouteSpec[] = [];
  limiter = new RateLimiter();
  add<B, Q>(spec: RouteSpec<B, Q>) { this.specs.push(spec as RouteSpec); }

  authenticate(app: App, req: FastifyRequest): Auth | null {
    const hdr = req.headers.authorization;
    const xkey = req.headers['x-api-key'];
    const token = typeof xkey === 'string' ? xkey : hdr?.startsWith('Bearer ') ? hdr.slice(7) : null;
    if (!token) return null;
    if (token.startsWith('vgl_')) {
      const k = app.accounts.authenticateKey(token);
      return k ? { kind: 'apikey', keyId: k.id, keyOrgId: k.orgId, scopes: k.scopes } : null;
    }
    const p = verifyJwt(token, app.config.jwtSecret);
    if (!p) return null;
    const u = app.accounts.getUser(p.sub);
    if (!u || u.token_version !== p.tv) return null;
    return { kind: 'user', userId: u.id };
  }

  mount(f: FastifyInstance, app: App, prefix = '/api/v1') {
    for (const spec of this.specs) {
      f.route({
        method: spec.method,
        url: prefix + spec.path,
        handler: async (req, reply) => {
          const ip = req.ip;
          const hdrKey = (req.headers['x-api-key'] as string) ?? req.headers.authorization ?? ip;
          const lim = spec.limitPerMin ?? app.config.rateLimitPerMin;
          const rl = this.limiter.hit(`${spec.limitPerMin ? spec.path + ':' + ip : sha256(String(hdrKey)).slice(0, 16)}`, lim);
          reply.header('x-ratelimit-limit', rl.limit).header('x-ratelimit-remaining', rl.remaining).header('x-ratelimit-reset', rl.resetS);
          if (!rl.allowed) { reply.header('retry-after', rl.resetS); throw tooMany(); }

          const params = (req.params ?? {}) as Record<string, string>;
          const auth = spec.auth === 'public' ? null : this.authenticate(app, req);
          let org: Ctx['org'] = null;
          if (spec.auth !== 'public') {
            if (!auth) throw unauthorized();
            if (spec.auth === 'user' && auth.kind !== 'user') throw forbidden('This endpoint requires a user session, not an API key');
            if (spec.auth === 'org') {
              const orgId = params.orgId!;
              let role: Role | null;
              if (auth.kind === 'apikey') role = auth.keyOrgId === orgId ? keyRole(auth.scopes ?? []) : null;
              else role = app.accounts.roleOf(orgId, auth.userId!);
              if (!role) throw forbidden('You do not have access to this organisation');
              const need = spec.role ?? (spec.method === 'GET' ? 'viewer' : 'member');
              if (ROLE_RANK[role] < ROLE_RANK[need]) throw forbidden(`Requires ${need} role or higher`);
              app.platform.assertIpAllowed(orgId, req.ip);
              org = { id: orgId, role };
            }
          }
          const parse = <T>(schema: z.ZodType<T> | undefined, data: unknown, what: string) => {
            if (!schema) return undefined as T;
            const r = schema.safeParse(data ?? {});
            if (!r.success) throw badRequest(`Invalid ${what}`, r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
            return r.data;
          };
          const ctx: Ctx = {
            app, req, reply, params, auth, org,
            body: parse(spec.body, req.body, 'request body'),
            query: parse(spec.query, req.query, 'query parameters'),
            actor: auth?.kind === 'user' ? auth.userId! : auth ? `key:${auth.keyId}` : 'anonymous',
          };
          const out = await spec.handler(ctx);
          if (spec.raw) return reply;
          reply.status(spec.status ?? (spec.method === 'POST' ? 201 : 200));
          if (spec.method === 'DELETE' && out === undefined) return reply.status(204).send();
          return out ?? { ok: true };
        },
      });
    }
  }
}

// shared query helpers --------------------------------------------------------------------------
export const pageQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().optional() });
export const boolQ = z.enum(['true', 'false']).transform((v) => v === 'true');
export const idParam = (c: Ctx, name = 'id') => c.params[name]!;
