import { z } from 'zod';
import type { Router } from './route.js';

export function buildOpenApi(router: Router, publicUrl: string) {
  const paths: Record<string, any> = {};
  for (const s of router.specs) {
    const url = '/api/v1' + s.path.replace(/:([A-Za-z]+)/g, '{$1}');
    const params = [...s.path.matchAll(/:([A-Za-z]+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    const op: any = {
      tags: [s.tag], summary: s.summary, parameters: params,
      security: s.auth === 'public' ? [] : [{ bearer: [] }, { apiKey: [] }],
      responses: { [String(s.status ?? (s.method === 'POST' ? 201 : 200))]: { description: 'Success' }, '400': { description: 'Validation error' }, '401': { description: 'Unauthenticated' }, '403': { description: 'Forbidden' }, '429': { description: 'Rate limited' } },
    };
    if (s.auth === 'org') op['x-minimum-role'] = s.role ?? (s.method === 'GET' ? 'viewer' : 'member');
    if (s.body) op.requestBody = { required: true, content: { 'application/json': { schema: z.toJSONSchema(s.body, { unrepresentable: 'any' }) } } };
    if (s.query) {
      const js: any = z.toJSONSchema(s.query, { unrepresentable: 'any', io: 'input' });
      for (const [name, schema] of Object.entries(js.properties ?? {})) op.parameters.push({ name, in: 'query', required: (js.required ?? []).includes(name), schema });
    }
    (paths[url] ??= {})[s.method.toLowerCase()] = op;
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Vigil API', version: '1.0.0', description: 'Uptime monitoring, incident management, on-call and status pages.' },
    servers: [{ url: publicUrl }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' } } },
    paths,
  };
}
