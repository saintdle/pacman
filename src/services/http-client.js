import { incCounter, observeHistogram } from '../metrics.js';
import { config } from '../config/index.js';
import { demoAuthorized } from '../demo/guard.js';
import {
  FAULT_HEADER_NAMES,
  operationForRequest,
  parseFaultHeaders,
  recordDemoFault,
} from '../middleware/demo-fault.js';

const DEFAULT_TIMEOUT_MS = 2000;

function targetRoleForPath(pathname) {
  if (pathname.startsWith('/internal/score/')) return 'score';
  if (pathname.startsWith('/internal/user/')) return 'user';
  return null;
}

function recordForwardedFaultIfTriggered(method, pathname, headers, resStatus, resOk, payload) {
  const fault = parseFaultHeaders({ headers });
  if (!fault) return;
  const targetRole = targetRoleForPath(pathname);
  const operation = operationForRequest({ method, path: pathname });
  if (!targetRole || fault.role !== targetRole || fault.operation !== operation) return;

  if (resStatus >= 500 && resStatus <= 599 && payload?.error === 'demo fault injected') {
    recordDemoFault({ role: fault.role, operation: fault.operation, delayMs: fault.delayMs, status: resStatus });
  } else if (resOk && fault.delayMs > 0 && !fault.status) {
    recordDemoFault({ role: fault.role, operation: fault.operation, delayMs: fault.delayMs, status: null });
  }
}

export function upstreamTarget(url) {
  const parsed = url instanceof URL ? url : new URL(url);
  if (!parsed.hostname) return 'unknown';
  if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1') {
    return parsed.host;
  }
  return parsed.hostname;
}

export async function requestJson(
  baseUrl,
  path,
  { method = 'GET', body, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, recordMetrics = true } = {},
) {
  const url = new URL(path, baseUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();
  const target = upstreamTarget(url);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      // Fetch only strips Authorization/Cookie on a cross-origin redirect, not
      // our custom demo token header, so a redirecting backend could otherwise
      // leak it to an arbitrary Location. Refuse to follow any redirect instead.
      redirect: 'error',
    });
    const text = await res.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { error: text };
      }
    }

    const elapsed = performance.now() - start;
    if (recordMetrics) {
      incCounter('pacman_upstream_requests_total', { target, method, status: String(res.status) });
      observeHistogram('pacman_upstream_latency_ms', elapsed, { target, method });
    }
    recordForwardedFaultIfTriggered(method, url.pathname, headers, res.status, res.ok, payload);

    return { ok: res.ok, status: res.status, payload };
  } catch (err) {
    if (recordMetrics) {
      incCounter('pacman_upstream_requests_total', { target, method, status: 'error' });
      observeHistogram('pacman_upstream_latency_ms', performance.now() - start, { target, method });
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

// Forwards the demo token and any unconsumed, allowlisted fault headers to an
// internal backend only when the inbound request is itself demo-authorized.
// A fault already consumed by this role was deleted from req.headers by
// demoFaultMiddleware, so it is never re-sent downstream.
function demoForwardHeaders(req) {
  if (!demoAuthorized(req)) return {};

  const tokenHeader = config.DEMO_TOKEN_HEADER.toLowerCase();
  const headers = { [tokenHeader]: req.headers[tokenHeader] };
  for (const name of FAULT_HEADER_NAMES) {
    if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  }
  return headers;
}

export function passThroughHeaders(req) {
  return {
    'x-forwarded-host': req.hostname,
    'x-forwarded-for': req.ip,
    'user-agent': req.headers['user-agent'] ?? 'pacman-internal-client',
    ...(req.headers.referer ? { referer: req.headers.referer } : {}),
    ...demoForwardHeaders(req),
  };
}