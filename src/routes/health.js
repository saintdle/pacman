import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { config } from '../config/index.js';
import { requestJson, upstreamTarget } from '../services/http-client.js';
import { getMetricsSummary } from '../metrics.js';
import { FAULT_BOUNDS, getDemoFaultSummary } from '../middleware/demo-fault.js';

const READINESS_PROBE_HEADER = 'x-pacman-readiness-path';
const READINESS_NODE_ID = randomUUID();
const UPSTREAM_PROBE_TIMEOUT_MS = 1500;
const UPSTREAMS = [
  ['score', 'SCORE_SERVICE_URL'],
  ['user', 'USER_SERVICE_URL'],
];

function describeArchitecture(role, dbType, upstreams) {
  const upstreamNames = Object.keys(upstreams);
  if (role === 'web' && upstreamNames.length > 0) {
    const delegated = upstreamNames.join(' and ');
    const fullSplit = upstreamNames.includes('score') && upstreamNames.includes('user');
    return {
      mode: fullSplit ? 'split-role' : 'partial-split',
      description: fullSplit
        ? 'Web frontend proxies score and user API traffic to separate backend services.'
        : `Web frontend proxies ${delegated} API traffic to backend services and handles remaining routes locally (${dbType}).`,
    };
  }
  if (role === 'web') {
    return {
      mode: 'all-in-one',
      description: `Single web service serving the UI, API, and ${dbType} persistence directly.`,
    };
  }
  return {
    mode: 'role-service',
    description: `Dedicated ${role} backend service backed by ${dbType}.`,
  };
}

async function probeUpstream(url, probePath) {
  if (!url) return null;
  const start = performance.now();
  const target = upstreamTarget(url);
  try {
    const { ok, status } = await requestJson(url, '/readyz', {
      headers: {
        connection: 'close',
        [READINESS_PROBE_HEADER]: probePath.join(','),
      },
      timeoutMs: UPSTREAM_PROBE_TIMEOUT_MS,
      recordMetrics: false,
    });
    return { url, target, healthy: ok, status, latencyMs: Math.round(performance.now() - start) };
  } catch {
    return { url, target, healthy: false, status: 'unreachable', latencyMs: Math.round(performance.now() - start) };
  }
}

async function probeConfiguredUpstreams(probePath) {
  const results = await Promise.all(UPSTREAMS.map(async ([name, configKey]) => {
    const result = await probeUpstream(config[configKey], probePath);
    return result ? [name, result] : null;
  }));
  return Object.fromEntries(results.filter((entry) => entry !== null));
}

export function healthRouter() {
  const router = Router();

  router.get('/healthz', (_req, res) => {
    res.json({
      status: 'ok',
      version: config.APP_VERSION,
      commit: config.COMMIT_SHA,
    });
  });

  router.get('/readyz', async (req, res) => {
    const probePath = req.get(READINESS_PROBE_HEADER)?.split(',').filter(Boolean) ?? [];
    const cycleDetected = probePath.includes(READINESS_NODE_ID);
    const shouldProbeUpstreams = config.APP_ROLE === 'web'
      && config.READINESS_CHECK_UPSTREAMS
      && probePath.length === 0
      && !cycleDetected;
    const [databaseHealthy, upstreams] = await Promise.all([
      req.app.locals.db.healthcheck().catch(() => false),
      shouldProbeUpstreams ? probeConfiguredUpstreams([...probePath, READINESS_NODE_ID]) : {},
    ]);
    const ready = databaseHealthy && Object.values(upstreams).every((upstream) => upstream.healthy);
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not-ready' });
  });

  router.get('/readyz/details', async (req, res) => {
    const [ok, upstreams] = await Promise.all([
      req.app.locals.db.healthcheck().catch(() => false),
      config.APP_ROLE === 'web' ? probeConfiguredUpstreams([READINESS_NODE_ID]) : {},
    ]);

    const allUpstreamsHealthy = Object.values(upstreams).every((u) => u.healthy);
    const ready = ok && allUpstreamsHealthy;

    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not-ready',
      role: config.APP_ROLE,
      version: config.APP_VERSION,
      variant: config.APP_VARIANT,
      commit: config.COMMIT_SHA,
      builtAt: config.BUILD_DATE,
      host: process.env.HOSTNAME || os.hostname(),
      uptimeSeconds: Math.floor(process.uptime()),
      architecture: describeArchitecture(config.APP_ROLE, config.DB_TYPE, upstreams),
      database: { type: config.DB_TYPE, healthy: ok },
      upstreams,
      config: {
        maxLevel: config.MAX_LEVEL,
        allowClientOverride: config.ALLOW_CLIENT_CONFIG_OVERRIDE,
        ghostsReleaseAll: config.GHOSTS_RELEASE_ALL,
        ghostDifficulty: config.GHOST_DIFFICULTY,
        ebeeMode: config.EBEE_MODE,
        allowEbeeModeOverride: config.ALLOW_CLIENT_EBEE_MODE_OVERRIDE,
      },
      metrics: getMetricsSummary(),
      demo: {
        enabled: config.DEMO_SECURITY_MODE,
        fileProbeEnabled: config.DEMO_FILE_PROBE_ENABLED,
        execProbeEnabled: config.DEMO_EXEC_PROBE_ENABLED,
        faultBounds: FAULT_BOUNDS,
        faults: getDemoFaultSummary(),
      },
    });
  });

  return router;
}

export default healthRouter;
