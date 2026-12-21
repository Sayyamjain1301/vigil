const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 } as const;
type Level = keyof typeof LEVELS;
const REDACT = /pass(word)?|secret|token|authorization|api[-_]?key/i;

function redact(v: unknown, depth = 0): unknown {
  if (depth > 4 || v === null || typeof v !== 'object') return v;
  if (v instanceof Error) return { name: v.name, message: v.message };
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) out[k] = REDACT.test(k) ? '[redacted]' : redact(val, depth + 1);
  return out;
}

export class Logger {
  constructor(
    private level: Level = 'info',
    private bindings: Record<string, unknown> = {},
  ) {}
  child(b: Record<string, unknown>) {
    return new Logger(this.level, { ...this.bindings, ...b });
  }
  private write(level: Level, msg: string, fields?: Record<string, unknown>) {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const line = JSON.stringify({ level, time: new Date().toISOString(), msg, ...this.bindings, ...(redact(fields) as object) });
    (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
  }
  debug(msg: string, f?: Record<string, unknown>) { this.write('debug', msg, f); }
  info(msg: string, f?: Record<string, unknown>) { this.write('info', msg, f); }
  warn(msg: string, f?: Record<string, unknown>) { this.write('warn', msg, f); }
  error(msg: string, f?: Record<string, unknown>) { this.write('error', msg, f); }
}
