import { randomBytes } from 'node:crypto';

export interface Config {
  port: number;
  host: string;
  dbPath: string;
  jwtSecret: string;
  jwtTtlS: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
  publicUrl: string;
  corsOrigin: string;
  retentionDays: number;
  schedulerTickMs: number;
  maxConcurrentChecks: number;
  rateLimitPerMin: number;
  authRateLimitPerMin: number;
  minIntervalS: number;
  maxMonitorsPerOrg: number;
  allowPrivateTargets: boolean;
  notifyRetryDelaysMs: number[];
  smtpUrl: string | null;
  smtpFrom: string;
  metricsToken: string | null;
  lockoutThreshold: number;
  lockoutMinutes: number;
  flapWindowMin: number;
  flapThreshold: number;
}

const int = (v: string | undefined, d: number) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};
const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : ['1', 'true', 'yes'].includes(v.toLowerCase()));

export function loadConfig(overrides: Partial<Config> = {}, env: NodeJS.ProcessEnv = process.env): Config {
  const secret = env.JWT_SECRET ?? randomBytes(32).toString('hex');
  const base: Config = {
    port: int(env.PORT, 8080),
    host: env.HOST ?? '0.0.0.0',
    dbPath: env.DB_PATH ?? './data/vigil.db',
    jwtSecret: secret,
    jwtTtlS: int(env.JWT_TTL_SECONDS, 60 * 60 * 12),
    logLevel: (env.LOG_LEVEL as Config['logLevel']) ?? 'info',
    publicUrl: env.PUBLIC_URL ?? 'http://localhost:8080',
    corsOrigin: env.CORS_ORIGIN ?? '*',
    retentionDays: int(env.RETENTION_DAYS, 90),
    schedulerTickMs: int(env.SCHEDULER_TICK_MS, 1000),
    maxConcurrentChecks: int(env.MAX_CONCURRENT_CHECKS, 50),
    rateLimitPerMin: int(env.RATE_LIMIT_PER_MIN, 600),
    authRateLimitPerMin: int(env.AUTH_RATE_LIMIT_PER_MIN, 20),
    minIntervalS: int(env.MIN_INTERVAL_SECONDS, 10),
    maxMonitorsPerOrg: int(env.MAX_MONITORS_PER_ORG, 200),
    allowPrivateTargets: bool(env.ALLOW_PRIVATE_TARGETS, false),
    notifyRetryDelaysMs: (env.NOTIFY_RETRY_DELAYS_MS ?? '0,2000,10000').split(',').map((s) => int(s, 0)),
    smtpUrl: env.SMTP_URL ?? null,
    smtpFrom: env.SMTP_FROM ?? 'vigil@localhost',
    metricsToken: env.METRICS_TOKEN ?? null,
    lockoutThreshold: int(env.LOCKOUT_THRESHOLD, 5),
    lockoutMinutes: int(env.LOCKOUT_MINUTES, 15),
    flapWindowMin: int(env.FLAP_WINDOW_MINUTES, 10),
    flapThreshold: int(env.FLAP_THRESHOLD, 6),
  };
  return { ...base, ...overrides };
}
