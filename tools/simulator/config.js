import { z } from 'zod';

const MAX_SEED = 0xffff_ffff;
const MAX_DURATION_SECONDS = 3600;
const MAX_RULES = 32;
const LOGICAL_OPERATIONS = ['scoreRead', 'scoreWrite', 'userRead', 'userWrite', 'pageView'];

function roleCanHandleOperation(role, operation) {
  if (role === 'web') return true;
  if (role === 'score') return operation === 'scoreRead' || operation === 'scoreWrite';
  return operation === 'userRead' || operation === 'userWrite';
}

function fail(name, message) {
  throw new Error(`${name}: ${message}`);
}

function parseWithSchema(schema, value, prefix) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const messages = result.error.issues.map((issue) => {
    const path = issue.path.length ? `${prefix}.${issue.path.join('.')}` : prefix;
    if (issue.code === 'unrecognized_keys') {
      return `${path}: contains unsupported field "${issue.keys[0]}"`;
    }
    return `${path}: ${issue.message}`;
  });
  throw new Error(messages.join('; '));
}

function parseJsonEnv(raw, present, name, fallback) {
  if (!present) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    fail(name, 'must contain valid JSON');
  }
}

const faultRuleSchema = z
  .object({
    operations: z
      .array(z.enum(LOGICAL_OPERATIONS))
      .min(1)
      .refine((ops) => new Set(ops).size === ops.length, 'must not contain duplicates'),
    targetRole: z.enum(['web', 'score', 'user']),
    errorRate: z.number().finite().min(0).max(1),
    errorStatus: z.number().int().min(500).max(599),
    delayRate: z.number().finite().min(0).max(1),
    delayMs: z
      .object({
        min: z.number().int().min(0).max(10_000),
        max: z.number().int().min(0).max(10_000),
      })
      .strict()
      .refine((d) => d.min <= d.max, 'min must not exceed max'),
  })
  .strict()
  .superRefine((rule, ctx) => {
    for (const op of rule.operations) {
      if (!roleCanHandleOperation(rule.targetRole, op)) {
        ctx.addIssue({
          code: 'custom',
          path: ['targetRole'],
          message: `cannot consume operation "${op}"`,
        });
      }
    }
    if (rule.errorRate + rule.delayRate > 1) {
      ctx.addIssue({ code: 'custom', message: 'errorRate plus delayRate must not exceed 1' });
    }
    if (rule.errorRate === 0 && rule.delayRate === 0) {
      ctx.addIssue({ code: 'custom', message: 'must enable an error or delay fault' });
    }
    if (rule.delayRate > 0 && rule.delayMs.max === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['delayMs'],
        message: 'max must be positive when delayRate is enabled',
      });
    }
  });

const faultsSchema = z
  .object({
    enabled: z.boolean(),
    seed: z.number().int().min(0).max(MAX_SEED),
    durationSeconds: z.number().int().min(0).max(MAX_DURATION_SECONDS),
    rules: z.array(faultRuleSchema).max(MAX_RULES),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.enabled && cfg.durationSeconds < 1) {
      ctx.addIssue({ code: 'custom', path: ['durationSeconds'], message: 'must be at least 1 when enabled' });
    }
    if (cfg.enabled && cfg.rules.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['rules'], message: 'must contain at least one rule when enabled' });
    }
    const seen = new Set();
    for (const rule of cfg.rules) {
      for (const op of rule.operations) {
        if (seen.has(op)) {
          ctx.addIssue({ code: 'custom', path: ['rules'], message: `operation "${op}" appears in multiple rules` });
        }
        seen.add(op);
      }
    }
  });

const probeOpSchema = z
  .object({
    operation: z.enum(['fileProbe', 'execProbe']),
    ratePerSecond: z.number().finite().min(0).max(10),
    maxCount: z.number().int().min(1).max(1000),
  })
  .strict();

const probesSchema = z
  .object({
    enabled: z.boolean(),
    seed: z.number().int().min(0).max(MAX_SEED),
    durationSeconds: z.number().int().min(0).max(MAX_DURATION_SECONDS),
    operations: z.array(probeOpSchema).max(2),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.enabled && cfg.durationSeconds < 1) {
      ctx.addIssue({ code: 'custom', path: ['durationSeconds'], message: 'must be at least 1 when enabled' });
    }
    if (cfg.enabled && cfg.operations.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['operations'], message: 'must contain an operation when enabled' });
    }
    const seen = new Set();
    let totalRate = 0;
    let totalCount = 0;
    for (let i = 0; i < cfg.operations.length; i += 1) {
      const item = cfg.operations[i];
      if (seen.has(item.operation)) {
        ctx.addIssue({ code: 'custom', path: ['operations'], message: `operation "${item.operation}" appears more than once` });
      }
      seen.add(item.operation);
      if (cfg.enabled && item.ratePerSecond === 0) {
        ctx.addIssue({ code: 'custom', path: ['operations', i, 'ratePerSecond'], message: 'must be positive when probes are enabled' });
      }
      totalRate += item.ratePerSecond;
      totalCount += item.maxCount;
    }
    if (totalRate > 10) {
      ctx.addIssue({ code: 'custom', path: ['operations'], message: 'combined ratePerSecond must not exceed 10' });
    }
    if (totalCount > 1000) {
      ctx.addIssue({ code: 'custom', path: ['operations'], message: 'combined maxCount must not exceed 1000' });
    }
  });

const envBool = (fallback) =>
  z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) return fallback;
      const v = raw.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(v)) return true;
      if (['false', '0', 'no', 'off'].includes(v)) return false;
      ctx.addIssue({ code: 'custom', message: 'must be true or false' });
      return z.NEVER;
    });

const envNum = (fallback, { min, max, integerOnly = true }) =>
  z
    .union([z.string(), z.number()])
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) return fallback;
      const str = String(raw).trim();
      if (!str || !/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(str)) {
        ctx.addIssue({ code: 'custom', message: 'must be a number' });
        return z.NEVER;
      }
      const n = Number(str);
      if (!Number.isFinite(n) || n < min || n > max || (integerOnly && !Number.isSafeInteger(n))) {
        ctx.addIssue({
          code: 'custom',
          message: `must be ${integerOnly ? 'an integer' : 'a finite number'} from ${min} through ${max}`,
        });
        return z.NEVER;
      }
      return n;
    });

// Keep credential-related fields out of envSchema so static taint analysis
// does not propagate DEMO_TOKEN taint onto non-secret simulator options.
const envSchema = z
  .object({
    USERS: envNum(25, { min: 1, max: 100 }),
    DURATION_SECONDS: envNum(0, { min: 0, max: MAX_DURATION_SECONDS }),
    MIN_THINK_MS: envNum(750, { min: 0, max: 60_000 }),
    MAX_THINK_MS: envNum(3500, { min: 1, max: 60_000 }),
    MIN_SESSION_SECONDS: envNum(45, { min: 1, max: MAX_DURATION_SECONDS }),
    MAX_SESSION_SECONDS: envNum(180, { min: 1, max: MAX_DURATION_SECONDS }),
    MIN_SESSION_GAP_MS: envNum(250, { min: 0, max: 60_000 }),
    MAX_SESSION_GAP_MS: envNum(3000, { min: 0, max: 60_000 }),
    SCORE_SUBMIT_RATE: envNum(0.08, { min: 0, max: 1, integerOnly: false }),
    FINAL_SCORE_SUBMIT_RATE: envNum(0.7, { min: 0, max: 1, integerOnly: false }),
    HIGH_SCORE_READ_RATE: envNum(0.35, { min: 0, max: 1, integerOnly: false }),
    REQUEST_TIMEOUT_MS: envNum(4000, { min: 100, max: 60_000 }),
    METRICS_INTERVAL_SECONDS: envNum(30, { min: 5, max: MAX_DURATION_SECONDS }),
    PACMAN_BASE_URL: z.string().optional(),
    BASE_URL: z.string().optional(),
    STATIC_PATHS: z.string().optional(),
  })
  .superRefine((e, ctx) => {
    if (e.MAX_THINK_MS < e.MIN_THINK_MS) {
      ctx.addIssue({ code: 'custom', path: ['MAX_THINK_MS'], message: 'must be greater than or equal to MIN_THINK_MS' });
    }
    if (e.MAX_SESSION_SECONDS < e.MIN_SESSION_SECONDS) {
      ctx.addIssue({ code: 'custom', path: ['MAX_SESSION_SECONDS'], message: 'must be greater than or equal to MIN_SESSION_SECONDS' });
    }
    if (e.MAX_SESSION_GAP_MS < e.MIN_SESSION_GAP_MS) {
      ctx.addIssue({ code: 'custom', path: ['MAX_SESSION_GAP_MS'], message: 'must be greater than or equal to MIN_SESSION_GAP_MS' });
    }
  });

const demoSecurityModeSchema = envBool(false);

export function loadSimulatorSettings(env = process.env) {
  const faults = parseWithSchema(
    faultsSchema,
    parseJsonEnv(env.SIM_FAULTS_JSON, Object.hasOwn(env, 'SIM_FAULTS_JSON'), 'SIM_FAULTS_JSON', {
      enabled: false,
      seed: 42,
      durationSeconds: 0,
      rules: [],
    }),
    'SIM_FAULTS_JSON',
  );
  const probes = parseWithSchema(
    probesSchema,
    parseJsonEnv(env.SIM_SECURITY_PROBES_JSON, Object.hasOwn(env, 'SIM_SECURITY_PROBES_JSON'), 'SIM_SECURITY_PROBES_JSON', {
      enabled: false,
      seed: 42,
      durationSeconds: 0,
      operations: [],
    }),
    'SIM_SECURITY_PROBES_JSON',
  );

  const parsedEnv = envSchema.safeParse({
    USERS: env.USERS,
    DURATION_SECONDS: env.DURATION_SECONDS,
    MIN_THINK_MS: env.MIN_THINK_MS,
    MAX_THINK_MS: env.MAX_THINK_MS,
    MIN_SESSION_SECONDS: env.MIN_SESSION_SECONDS,
    MAX_SESSION_SECONDS: env.MAX_SESSION_SECONDS,
    MIN_SESSION_GAP_MS: env.MIN_SESSION_GAP_MS,
    MAX_SESSION_GAP_MS: env.MAX_SESSION_GAP_MS,
    SCORE_SUBMIT_RATE: env.SCORE_SUBMIT_RATE,
    FINAL_SCORE_SUBMIT_RATE: env.FINAL_SCORE_SUBMIT_RATE,
    HIGH_SCORE_READ_RATE: env.HIGH_SCORE_READ_RATE,
    REQUEST_TIMEOUT_MS: env.REQUEST_TIMEOUT_MS,
    METRICS_INTERVAL_SECONDS: env.METRICS_INTERVAL_SECONDS,
    PACMAN_BASE_URL: env.PACMAN_BASE_URL,
    BASE_URL: env.BASE_URL,
    STATIC_PATHS: env.STATIC_PATHS,
  });
  if (!parsedEnv.success) {
    const issue = parsedEnv.error.issues[0];
    fail(issue.path.join('.') || 'env', issue.message);
  }
  const cfg = parsedEnv.data;

  const parsedDemoMode = demoSecurityModeSchema.safeParse(env.DEMO_SECURITY_MODE);
  if (!parsedDemoMode.success) {
    fail('DEMO_SECURITY_MODE', parsedDemoMode.error.issues[0].message);
  }
  const demoSecurityMode = parsedDemoMode.data;

  const demoToken = env.DEMO_TOKEN;
  if (demoToken !== undefined && typeof demoToken !== 'string') {
    fail('DEMO_TOKEN', 'must be a string');
  }
  const demoTokenHeader = env.DEMO_TOKEN_HEADER || 'x-demo-token';
  if (typeof demoTokenHeader !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(demoTokenHeader)) {
    fail('DEMO_TOKEN_HEADER', 'must be a valid HTTP header name');
  }

  if ((faults.enabled || probes.enabled) && !demoSecurityMode) {
    fail('DEMO_SECURITY_MODE', 'must be true when simulator faults or probes are enabled');
  }
  if ((faults.enabled || probes.enabled) && (!demoToken || demoToken.trim() === '')) {
    fail('DEMO_TOKEN', 'must be non-empty when simulator faults or probes are enabled');
  }

  const baseUrl = cfg.PACMAN_BASE_URL || cfg.BASE_URL || 'http://127.0.0.1:8080';
  let parsedBaseUrl;
  try {
    parsedBaseUrl = new URL(baseUrl);
  } catch {
    fail('PACMAN_BASE_URL', 'must be an absolute HTTP or HTTPS URL');
  }
  if (!['http:', 'https:'].includes(parsedBaseUrl.protocol) || parsedBaseUrl.username || parsedBaseUrl.password) {
    fail('PACMAN_BASE_URL', 'must be an HTTP or HTTPS URL without credentials');
  }

  const staticPaths = Object.hasOwn(env, 'STATIC_PATHS')
    ? String(env.STATIC_PATHS).split(',').map((item) => item.trim()).filter(Boolean)
    : undefined;
  if (staticPaths?.some((path) => !path.startsWith('/') || path.startsWith('//'))) {
    fail('STATIC_PATHS', 'entries must be absolute paths on the configured server');
  }

  return {
    baseUrl,
    users: cfg.USERS,
    durationSeconds: cfg.DURATION_SECONDS,
    minThinkMs: cfg.MIN_THINK_MS,
    maxThinkMs: cfg.MAX_THINK_MS,
    minSessionMs: cfg.MIN_SESSION_SECONDS * 1000,
    maxSessionMs: cfg.MAX_SESSION_SECONDS * 1000,
    minSessionGapMs: cfg.MIN_SESSION_GAP_MS,
    maxSessionGapMs: cfg.MAX_SESSION_GAP_MS,
    scoreSubmitRate: cfg.SCORE_SUBMIT_RATE,
    finalScoreSubmitRate: cfg.FINAL_SCORE_SUBMIT_RATE,
    highScoreReadRate: cfg.HIGH_SCORE_READ_RATE,
    timeoutMs: cfg.REQUEST_TIMEOUT_MS,
    metricsIntervalMs: cfg.METRICS_INTERVAL_SECONDS * 1000,
    staticPaths,
    faults,
    probes,
    demoSecurityMode,
    demoToken,
    demoTokenHeader,
    randomSeed: faults.enabled ? faults.seed : probes.enabled ? probes.seed : 42,
  };
}
