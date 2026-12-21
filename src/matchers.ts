import { z } from 'zod';

/** Alertmanager-style label matchers: `severity=critical`, `env!=dev`, `service=~api-.*`, `team!~(a|b)`. */
export interface Matcher { label: string; op: '=' | '!=' | '=~' | '!~'; value: string }

const RE = /^\s*([A-Za-z_][A-Za-z0-9_.\-]*)\s*(=~|!~|!=|=)\s*(.*?)\s*$/;

export function parseMatcher(src: string): Matcher {
  const m = RE.exec(src);
  if (!m) throw new Error(`Invalid matcher "${src}" (expected label=value, label!=value, label=~regex or label!~regex)`);
  const value = m[3]!.replace(/^"(.*)"$/, '$1');
  if ((m[2] === '=~' || m[2] === '!~')) {
    if (value.length > 200) throw new Error('Regex matchers are limited to 200 characters');
    try { new RegExp(`^(?:${value})$`); } catch { throw new Error(`Invalid regular expression in matcher "${src}"`); }
  }
  return { label: m[1]!, op: m[2] as Matcher['op'], value };
}

export function matchLabels(matchers: Matcher[], labels: Record<string, string>): boolean {
  return matchers.every((m) => {
    const v = labels[m.label] ?? '';
    switch (m.op) {
      case '=': return v === m.value;
      case '!=': return v !== m.value;
      case '=~': return new RegExp(`^(?:${m.value})$`).test(v);
      case '!~': return !new RegExp(`^(?:${m.value})$`).test(v);
    }
  });
}

export const matcherList = z.array(z.string().min(1).max(300)).max(20).superRefine((arr, ctx) => {
  arr.forEach((s, i) => { try { parseMatcher(s); } catch (e: any) { ctx.addIssue({ code: 'custom', message: e.message, path: [i] }); } });
});

export const compile = (list: string[] | undefined): Matcher[] => (list ?? []).map(parseMatcher);

/** Stable, order-independent fingerprint for a label set. */
export function labelKey(labels: Record<string, string>, keys?: string[]): string {
  const ks = (keys ?? Object.keys(labels)).slice().sort();
  return ks.map((k) => `${k}=${labels[k] ?? ''}`).join(',');
}

/** Minimal IPv4 / exact-match CIDR check used by allow-lists. */
export function ipAllowed(ip: string, list: string[]): boolean {
  if (!list.length) return true;
  const norm = ip.replace(/^::ffff:/, '');
  const toInt = (a: string) => a.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
  return list.some((entry) => {
    if (!entry.includes('/')) return entry === norm;
    const [base, bitsStr] = entry.split('/');
    const bits = Number(bitsStr);
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(base!) || !/^\d+\.\d+\.\d+\.\d+$/.test(norm) || !(bits >= 0 && bits <= 32)) return false;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (toInt(norm) & mask) === (toInt(base!) & mask);
  });
}
