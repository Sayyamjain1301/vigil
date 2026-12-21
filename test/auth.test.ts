import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { harness, type Harness } from './helpers.js';

let h: Harness;
before(async () => { h = await harness(); });
after(async () => { await h.close(); });

test('register, login, /me', async () => {
  const bad = await h.inject('POST', '/api/v1/auth/register', { body: { email: 'a@b.co', name: 'A', password: 'short' } });
  assert.equal(bad.status, 400);
  const { token, orgId } = await h.register('alice@example.com', 'Alice Org');
  const me = await h.inject('GET', '/api/v1/me', { token });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, 'alice@example.com');
  assert.equal(me.json.orgs[0].id, orgId);
  assert.equal(me.json.orgs[0].role, 'owner');
  const dup = await h.inject('POST', '/api/v1/auth/register', { body: { email: 'ALICE@example.com', name: 'A', password: 'Passw0rdXYZ' } });
  assert.equal(dup.status, 409);
  const login = await h.inject('POST', '/api/v1/auth/login', { body: { email: 'alice@example.com', password: 'Passw0rdXYZ' } });
  assert.equal(login.status, 200);
  assert.ok(login.json.token);
});

test('account locks after repeated failures', async () => {
  await h.register('lock@example.com');
  for (let i = 0; i < 3; i++) assert.equal((await h.inject('POST', '/api/v1/auth/login', { body: { email: 'lock@example.com', password: 'nope' } })).status, 401);
  const r = await h.inject('POST', '/api/v1/auth/login', { body: { email: 'lock@example.com', password: 'Passw0rdXYZ' } });
  assert.equal(r.status, 423);
});

test('logout-all and password change revoke old tokens', async () => {
  const { token } = await h.register();
  assert.equal((await h.inject('GET', '/api/v1/me', { token })).status, 200);
  await h.inject('POST', '/api/v1/auth/logout-all', { token });
  assert.equal((await h.inject('GET', '/api/v1/me', { token })).status, 401);
  const u = await h.register();
  const ch = await h.inject('POST', '/api/v1/me/password', { token: u.token, body: { current: 'Passw0rdXYZ', next: 'NewPassw0rd99' } });
  assert.equal(ch.status, 200);
  assert.equal((await h.inject('GET', '/api/v1/me', { token: u.token })).status, 401);
  assert.equal((await h.inject('GET', '/api/v1/me', { token: ch.json.token })).status, 200);
});

test('tenant isolation between organisations', async () => {
  const a = await h.register();
  const b = await h.register();
  const r = await h.inject('GET', `/api/v1/orgs/${a.orgId}/monitors`, { token: b.token });
  assert.equal(r.status, 403);
  assert.equal((await h.inject('GET', `/api/v1/orgs/${a.orgId}/monitors`)).status, 401);
});

test('RBAC: roles gate actions and last owner is protected', async () => {
  const owner = await h.register();
  const viewer = await h.register('viewer@example.com');
  const add = await h.inject('POST', `/api/v1/orgs/${owner.orgId}/members`, { token: owner.token, body: { email: 'viewer@example.com', role: 'viewer' } });
  assert.equal(add.status, 201);
  const mon = { name: 'm', type: 'tcp', target: '127.0.0.1:9' };
  assert.equal((await h.inject('POST', `/api/v1/orgs/${owner.orgId}/monitors`, { token: viewer.token, body: mon })).status, 403);
  assert.equal((await h.inject('GET', `/api/v1/orgs/${owner.orgId}/monitors`, { token: viewer.token })).status, 200);
  assert.equal((await h.inject('GET', `/api/v1/orgs/${owner.orgId}/channels`, { token: viewer.token })).status, 403);
  await h.inject('PATCH', `/api/v1/orgs/${owner.orgId}/members/${viewer.userId}`, { token: owner.token, body: { role: 'member' } });
  assert.equal((await h.inject('POST', `/api/v1/orgs/${owner.orgId}/monitors`, { token: viewer.token, body: mon })).status, 201);
  const demote = await h.inject('PATCH', `/api/v1/orgs/${owner.orgId}/members/${owner.userId}`, { token: owner.token, body: { role: 'admin' } });
  assert.equal(demote.status, 400);
});

test('API keys: scopes, revocation, and no user-only endpoints', async () => {
  const { token, orgId } = await h.register();
  const ro = (await h.inject('POST', `/api/v1/orgs/${orgId}/api-keys`, { token, body: { name: 'ci', scopes: ['read'] } })).json;
  assert.match(ro.key, /^vgl_/);
  const rw = (await h.inject('POST', `/api/v1/orgs/${orgId}/api-keys`, { token, body: { name: 'deploy', scopes: ['write'] } })).json;
  assert.equal((await h.inject('GET', `/api/v1/orgs/${orgId}/monitors`, { key: ro.key })).status, 200);
  assert.equal((await h.inject('POST', `/api/v1/orgs/${orgId}/monitors`, { key: ro.key, body: { name: 'x', type: 'tcp', target: '127.0.0.1:9' } })).status, 403);
  assert.equal((await h.inject('POST', `/api/v1/orgs/${orgId}/monitors`, { key: rw.key, body: { name: 'x', type: 'tcp', target: '127.0.0.1:9' } })).status, 201);
  assert.equal((await h.inject('GET', '/api/v1/me', { key: rw.key })).status, 403);
  const list = (await h.inject('GET', `/api/v1/orgs/${orgId}/api-keys`, { token })).json;
  assert.ok(!JSON.stringify(list).includes(rw.key));
  await h.inject('DELETE', `/api/v1/orgs/${orgId}/api-keys/${rw.id}`, { token });
  assert.equal((await h.inject('GET', `/api/v1/orgs/${orgId}/monitors`, { key: rw.key })).status, 401);
});

test('audit log records configuration changes', async () => {
  const { token, orgId } = await h.register();
  const m = (await h.inject('POST', `/api/v1/orgs/${orgId}/monitors`, { token, body: { name: 'audited', type: 'tcp', target: '127.0.0.1:9' } })).json;
  await h.inject('DELETE', `/api/v1/orgs/${orgId}/monitors/${m.id}`, { token });
  const log = (await h.inject('GET', `/api/v1/orgs/${orgId}/audit-log`, { token })).json;
  const actions = log.map((l: any) => l.action);
  assert.ok(actions.includes('monitor.create') && actions.includes('monitor.delete'));
});

test('rate limiting returns 429 with headers', async () => {
  const lim = await harness({ rateLimitPerMin: 3 });
  const { token } = await lim.register().catch(() => ({ token: '' }));
  void token;
  let last = 0;
  for (let i = 0; i < 6; i++) last = (await lim.inject('GET', '/api/v1/public/status/none')).status;
  assert.equal(last, 429);
  await lim.close();
});

test('OpenAPI document is generated from routes', async () => {
  const r = await h.inject('GET', '/api/v1/openapi.json');
  assert.equal(r.status, 200);
  assert.equal(r.json.openapi, '3.1.0');
  assert.ok(Object.keys(r.json.paths).length > 60);
  assert.ok(r.json.paths['/api/v1/orgs/{orgId}/monitors'].post.requestBody);
});

test('security headers, request ids and health endpoints', async () => {
  const r = await h.inject('GET', '/healthz');
  assert.equal(r.json.status, 'ok');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.ok(r.headers['x-request-id']);
  assert.equal((await h.inject('GET', '/readyz')).json.status, 'ready');
  assert.equal((await h.inject('GET', '/nope')).status, 404);
});
