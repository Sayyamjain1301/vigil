import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPrivateIp } from '../src/net-guard.js';
import { onCallUser } from '../src/services/oncall.js';
import { hashPassword, jsonPath, percentile, signJwt, slugify, verifyJwt, verifyPassword } from '../src/util.js';
import { Logger } from '../src/logger.js';

test('jwt: round trip, tamper and expiry', () => {
  const t = signJwt({ sub: 'u1' }, 'secret', 60);
  assert.equal(verifyJwt(t, 'secret')?.sub, 'u1');
  assert.equal(verifyJwt(t, 'other'), null);
  const [h, , s] = t.split('.');
  const forged = `${h}.${Buffer.from(JSON.stringify({ sub: 'admin', exp: 9999999999 })).toString('base64url')}.${s}`;
  assert.equal(verifyJwt(forged, 'secret'), null);
  assert.equal(verifyJwt(signJwt({ sub: 'u1' }, 'secret', -10), 'secret'), null);
});

test('password hashing verifies and salts', async () => {
  const a = await hashPassword('Correct1Horse');
  const b = await hashPassword('Correct1Horse');
  assert.notEqual(a, b);
  assert.ok(await verifyPassword('Correct1Horse', a));
  assert.ok(!(await verifyPassword('wrong', a)));
});

test('jsonPath resolves nested keys and indexes', () => {
  const o = { a: { b: [{ c: 5 }, { c: 7 }] }, 'x-y': 1 };
  assert.equal(jsonPath(o, '$.a.b[1].c'), 7);
  assert.equal(jsonPath(o, "$['x-y']"), 1);
  assert.equal(jsonPath(o, '$.a.z.q'), undefined);
});

test('percentile uses nearest-rank', () => {
  const v = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(percentile(v, 50), 50);
  assert.equal(percentile(v, 95), 100);
  assert.equal(percentile([], 50), null);
});

test('slugify', () => assert.equal(slugify('  Acme Corp — Prod! '), 'acme-corp-prod'));

test('on-call rotation cycles and overrides win', () => {
  const rot = { startAt: 0, shiftHours: 24, userIds: ['a', 'b', 'c'] };
  const H = 3_600_000;
  assert.equal(onCallUser(rot, [], 0), 'a');
  assert.equal(onCallUser(rot, [], 25 * H), 'b');
  assert.equal(onCallUser(rot, [], 49 * H), 'c');
  assert.equal(onCallUser(rot, [], 73 * H), 'a');
  assert.equal(onCallUser(rot, [{ userId: 'z', from: 20 * H, to: 30 * H }], 25 * H), 'z');
  assert.equal(onCallUser({ ...rot, userIds: [] }, [], 5), null);
});

test('SSRF guard classifies private ranges', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.16.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1']) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.ok(!isPrivateIp(ip), ip);
});

test('logger redacts secrets', () => {
  const lines: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (s: string) => (lines.push(s), true);
  try { new Logger('info').info('x', { password: 'p', nested: { apiKey: 'k', ok: 1 } }); } finally { process.stdout.write = orig; }
  assert.ok(!lines.join('').includes('"p"') && !lines.join('').includes('"k"'));
  assert.ok(lines.join('').includes('[redacted]'));
});
