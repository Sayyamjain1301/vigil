import { z } from 'zod';

export const httpConfig = z.object({
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().max(100_000).optional(),
  expectedStatus: z.array(z.union([z.number().int(), z.string()])).optional(),
  keyword: z.string().max(500).optional(),
  keywordMode: z.enum(['contains', 'absent']).default('contains'),
  jsonPath: z.string().max(200).optional(),
  jsonExpected: z.any().optional(),
  maxLatencyMs: z.number().int().positive().optional(),
  followRedirects: z.boolean().default(true),
});
export const tcpConfig = z.object({}).default({});
export const dnsConfig = z.object({
  recordType: z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS']).default('A'),
  expected: z.string().optional(),
  nameserver: z.string().optional(),
});
export const tlsConfig = z.object({ warnDays: z.number().int().positive().default(14), critDays: z.number().int().nonnegative().default(3) });
export const heartbeatConfig = z.object({ graceS: z.number().int().nonnegative().default(30) });

export const monitorBase = z.object({
  name: z.string().min(1).max(120),
  type: z.enum(['http', 'tcp', 'dns', 'tls', 'heartbeat']),
  target: z.string().max(2000).default(''),
  config: z.record(z.string(), z.any()).default({}),
  intervalS: z.number().int().min(1).max(86_400).default(60),
  timeoutMs: z.number().int().min(100).max(120_000).default(10_000),
  retries: z.number().int().min(0).max(10).default(1),
  severity: z.enum(['minor', 'major', 'critical']).default('major'),
  tags: z.array(z.string().min(1).max(40)).max(20).default([]),
  group: z.string().max(80).nullish(),
  policyId: z.string().nullish(),
  serviceId: z.string().nullish(),
  paused: z.boolean().default(false),
});
export type MonitorInput = z.infer<typeof monitorBase>;

export const channelType = z.enum(['webhook', 'slack', 'discord', 'teams', 'email', 'pagerduty', 'opsgenie', 'twilio', 'ntfy', 'pushover', 'googlechat', 'mattermost']);
