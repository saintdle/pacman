// Lightweight Prometheus metrics — no external dependencies.
// Counters are bounded by route/status/role labels; no user data.

import { config } from './config/index.js';

const counters = {};
const histogramBuckets = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
const histograms = {};

function labelString(labels) {
  return Object.entries(labels)
    .map(([k, v]) => `${k}="${v}"`)
    .join(',');
}

export function incCounter(name, labels = {}) {
  const key = `${name}{${labelString(labels)}}`;
  if (!counters[key]) counters[key] = { name, labels: { ...labels }, value: 0 };
  counters[key].value += 1;
}

export function observeHistogram(name, value, labels = {}) {
  const base = `${name}{${labelString(labels)}}`;
  if (!histograms[base]) {
    histograms[base] = {
      name,
      labels: { ...labels },
      sum: 0,
      count: 0,
      buckets: histogramBuckets.map((le) => ({ le, count: 0 })),
    };
  }
  const h = histograms[base];
  h.sum += value;
  h.count += 1;
  for (const bucket of h.buckets) {
    if (value <= bucket.le) bucket.count += 1;
  }
}

export function getMetricsSummary() {
  const http = { total: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0, avgDurationMs: null };
  const gameplay = {
    scoreReads: 0,
    scoreWrites: 0,
    userSessions: 0,
    userStatReads: 0,
    userStatWrites: 0,
    dbOperations: 0,
  };
  const upstreams = {};

  const ensureUpstream = (target) => {
    if (!upstreams[target]) {
      upstreams[target] = {
        requests: 0,
        status2xx: 0,
        status403: 0,
        status4xx: 0,
        status5xx: 0,
        errors: 0,
        avgLatencyMs: null,
      };
    }
    return upstreams[target];
  };

  for (const entry of Object.values(counters)) {
    const { name, labels, value } = entry;
    if (name === 'pacman_http_requests_total') {
      if (labels.route === 'health') continue;
      http.total += value;
      const code = Number.parseInt(labels.status, 10);
      if (code >= 200 && code < 300) http.status2xx += value;
      else if (code >= 300 && code < 400) http.status3xx += value;
      else if (code >= 400 && code < 500) http.status4xx += value;
      else if (code >= 500 && code < 600) http.status5xx += value;

      if (labels.method === 'GET' && (labels.route === '/highscores/list' || labels.route === '/internal/score/read')) {
        gameplay.scoreReads += value;
      } else if (labels.method === 'POST' && (labels.route === '/highscores' || labels.route === '/internal/score/write')) {
        gameplay.scoreWrites += value;
      } else if (labels.method === 'GET' && (labels.route === '/user/id' || labels.route === '/internal/user/session')) {
        gameplay.userSessions += value;
      } else if (labels.method === 'GET' && (labels.route === '/user/stats' || labels.route === '/internal/user/stats')) {
        gameplay.userStatReads += value;
      } else if (labels.method === 'POST' && (labels.route === '/user/stats' || labels.route === '/internal/user/stats')) {
        gameplay.userStatWrites += value;
      }
    } else if (name === 'pacman_db_operations_total') {
      gameplay.dbOperations += value;
    } else if (name === 'pacman_upstream_requests_total') {
      const target = labels.target || 'unknown';
      const bucket = ensureUpstream(target);
      bucket.requests += value;
      if (labels.status === 'error') {
        bucket.errors += value;
      } else {
        const code = Number.parseInt(labels.status, 10);
        if (code >= 200 && code < 300) bucket.status2xx += value;
        else if (code >= 400 && code < 500) {
          bucket.status4xx += value;
          if (code === 403) bucket.status403 += value;
        } else if (code >= 500 && code < 600) bucket.status5xx += value;
      }
    }
  }

  let httpDurationSum = 0;
  let httpDurationCount = 0;
  const upstreamLatency = {};

  for (const h of Object.values(histograms)) {
    if (h.name === 'pacman_http_request_duration_ms') {
      if (h.labels.route === 'health') continue;
      httpDurationSum += h.sum;
      httpDurationCount += h.count;
    } else if (h.name === 'pacman_upstream_latency_ms') {
      const target = h.labels.target || 'unknown';
      if (!upstreamLatency[target]) upstreamLatency[target] = { sum: 0, count: 0 };
      upstreamLatency[target].sum += h.sum;
      upstreamLatency[target].count += h.count;
    }
  }

  if (httpDurationCount > 0) {
    http.avgDurationMs = Math.round((httpDurationSum / httpDurationCount) * 10) / 10;
  }
  for (const [target, stats] of Object.entries(upstreamLatency)) {
    if (stats.count > 0) {
      ensureUpstream(target).avgLatencyMs = Math.round((stats.sum / stats.count) * 10) / 10;
    }
  }

  return { http, gameplay, upstreams };
}

const COUNTER_HELP = {
  pacman_http_requests_total: 'Total HTTP requests',
  pacman_db_operations_total: 'Total database operations',
  pacman_upstream_requests_total: 'Total upstream service requests',
  pacman_demo_faults_total: 'Total demo fault injections',
  pacman_score_submissions_total: 'Total high-score submissions',
  pacman_user_stat_updates_total: 'Total user stat updates',
};

const HISTOGRAM_HELP = {
  pacman_http_request_duration_ms: 'HTTP server request duration in milliseconds',
  pacman_upstream_latency_ms: 'Upstream request latency in milliseconds',
};

export function renderMetrics() {
  const lines = [];
  const role = config.APP_ROLE;

  const countersByName = new Map();
  for (const [key, entry] of Object.entries(counters)) {
    const name = entry.name;
    const innerLabels = key.slice(key.indexOf('{') + 1, key.lastIndexOf('}'));
    const withRole = innerLabels ? `role="${role}",${innerLabels}` : `role="${role}"`;
    if (!countersByName.has(name)) countersByName.set(name, []);
    countersByName.get(name).push(`${name}{${withRole}} ${entry.value}`);
  }

  for (const name of new Set([...Object.keys(COUNTER_HELP), ...countersByName.keys()])) {
    if (COUNTER_HELP[name]) lines.push(`# HELP ${name} ${COUNTER_HELP[name]}`);
    lines.push(`# TYPE ${name} counter`);
    for (const sample of countersByName.get(name) ?? []) lines.push(sample);
  }

  const histogramsByName = new Map();
  for (const [base, h] of Object.entries(histograms)) {
    const name = base.slice(0, base.indexOf('{'));
    const innerLabels = base.slice(base.indexOf('{') + 1, base.lastIndexOf('}'));
    const withRole = innerLabels ? `role="${role}",${innerLabels}` : `role="${role}"`;
    if (!histogramsByName.has(name)) histogramsByName.set(name, []);
    const family = histogramsByName.get(name);
    for (const bucket of h.buckets) {
      family.push(`${name}_bucket{${withRole},le="${bucket.le}"} ${bucket.count}`);
    }
    family.push(`${name}_bucket{${withRole},le="+Inf"} ${h.count}`);
    family.push(`${name}_sum{${withRole}} ${h.sum}`);
    family.push(`${name}_count{${withRole}} ${h.count}`);
  }

  for (const name of new Set([...Object.keys(HISTOGRAM_HELP), ...histogramsByName.keys()])) {
    if (HISTOGRAM_HELP[name]) lines.push(`# HELP ${name} ${HISTOGRAM_HELP[name]}`);
    lines.push(`# TYPE ${name} histogram`);
    for (const sample of histogramsByName.get(name) ?? []) lines.push(sample);
  }

  lines.push('');
  return lines.join('\n');
}

// Fixed identities for known API routes let metrics recover the route when
// early middleware responds before routing or Express unwinds an error and
// clears req.baseUrl. Keep this an explicit method/path allowlist so unknown
// URLs never become metric labels.
const KNOWN_ROUTES = new Map([
  ['GET /version', '/version'],
  ['GET /metrics', '/metrics'],
  ['GET /demo/status', '/demo/status'],
  ['POST /demo/incidents', '/demo/incidents'],
  ['POST /demo/incidents/file-probe', '/demo/incidents/file-probe'],
  ['POST /demo/incidents/exec-probe', '/demo/incidents/exec-probe'],
  ['GET /config', '/config'],
  ['GET /config/schema', '/config/schema'],
  ['POST /config', '/config'],
  ['GET /internal/score/read', '/internal/score/read'],
  ['POST /internal/score/write', '/internal/score/write'],
  ['GET /internal/user/session', '/internal/user/session'],
  ['GET /internal/user/stats', '/internal/user/stats'],
  ['POST /internal/user/stats', '/internal/user/stats'],
  ['GET /internal/config/read', '/internal/config/read'],
  ['GET /highscores/list', '/highscores/list'],
  ['POST /highscores', '/highscores'],
  ['GET /user/id', '/user/id'],
  ['GET /user/stats', '/user/stats'],
  ['POST /user/stats', '/user/stats'],
  ['GET /location/metadata', '/location/metadata'],
]);

function knownRouteLabel(method, path) {
  // Mirror Express's case-insensitive, non-strict routes and GET-to-HEAD behavior,
  // while keeping this fixed allowlist as the only source of metric identities.
  const routeMethod = method === 'HEAD' ? 'GET' : method;
  const routePath = path.toLowerCase().replace(/\/$/, '');
  return KNOWN_ROUTES.get(`${routeMethod} ${routePath}`);
}

export function routeLabel(req) {
  const path = (req.originalUrl || req.path || '/').split('?')[0];
  if (path === '/metrics') return '/metrics';
  if (path === '/healthz' || path.startsWith('/readyz')) return 'health';

  if (req.baseUrl && req.route?.path) {
    const matchedPath = `${req.baseUrl}${req.route.path === '/' ? '' : req.route.path}`;
    return knownRouteLabel(req.method, matchedPath) || matchedPath;
  }

  const known = knownRouteLabel(req.method, path);
  if (known && (!req.baseUrl || !req.route)) return known;

  if (
    path === '/'
    || path === '/favicon.ico'
    || path.startsWith('/data/')
    || path.startsWith('/fonts/')
    || path.startsWith('/img/')
    || path.startsWith('/js/')
    || path.startsWith('/mp3/')
    || path.startsWith('/wav/')
    || path.endsWith('.css')
    || path.endsWith('.js')
    || path.endsWith('.html')
    || path.endsWith('.manifest')
  ) {
    return 'static';
  }

  return 'unknown';
}

// Express middleware — counts every request by method, route group, and status.
export function metricsMiddleware() {
  return (req, res, next) => {
    const start = performance.now();
    res.on('finish', () => {
      const route = routeLabel(req);
      incCounter('pacman_http_requests_total', {
        method: req.method,
        route,
        status: String(res.statusCode),
      });
      observeHistogram('pacman_http_request_duration_ms', performance.now() - start, {
        method: req.method,
        route,
      });
    });
    next();
  };
}
