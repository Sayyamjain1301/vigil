import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const now = () => Date.now();
export const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString('base64url')}`;
export const randomKey = (bytes = 24) => randomBytes(bytes).toString('base64url');
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const hmacHex = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const A = Buffer.from(a);
  const B = Buffer.from(b);
  return A.length === B.length && timingSafeEqual(A, B);
}

const scryptAsync = (pw: string, salt: Buffer) =>
  new Promise<Buffer>((res, rej) => scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scryptAsync(pw, salt);
  return `scrypt$${salt.toString('base64url')}$${h.toString('base64url')}`;
}
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, s, h] = stored.split('$');
  if (alg !== 'scrypt' || !s || !h) return false;
  const calc = await scryptAsync(pw, Buffer.from(s, 'base64url'));
  const exp = Buffer.from(h, 'base64url');
  return calc.length === exp.length && timingSafeEqual(calc, exp);
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
export function signJwt(payload: Record<string, unknown>, secret: string, ttlS: number): string {
  const iat = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ ...payload, iat, exp: iat + ttlS });
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}
export function verifyJwt(token: string, secret: string): Record<string, any> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, b, s] = parts as [string, string, string];
  const expected = createHmac('sha256', secret).update(`${h}.${b}`).digest('base64url');
  if (!safeEqual(s, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(b, 'base64url').toString());
    if (typeof p.exp !== 'number' || p.exp < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch {
    return null;
  }
}

export const slugify = (s: string) =>
  s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'org';

export const parseJson = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== 'string') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

/** Minimal JSONPath: $.a.b[0]['c'] */
export function jsonPath(obj: unknown, path: string): unknown {
  const re = /\.([A-Za-z0-9_\-]+)|\[(\d+)\]|\['([^']+)'\]/g;
  let cur: any = obj;
  for (const m of path.replace(/^\$/, '').matchAll(re)) {
    const key = m[1] ?? m[3] ?? Number(m[2]);
    if (cur === null || cur === undefined) return undefined;
    cur = cur[key as any];
  }
  return cur;
}

export function percentile(sortedAsc: number[], p: number): number | null {
  if (!sortedAsc.length) return null;
  const rank = Math.ceil((p / 100) * sortedAsc.length) - 1;
  return sortedAsc[Math.min(Math.max(rank, 0), sortedAsc.length - 1)]!;
}

export const escapeHtml = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const DAY = 86_400_000;
