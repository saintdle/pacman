import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../config/index.js';

function constantTimeEqual(a, b) {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

export function demoAuthorized(req) {
  const header = config.DEMO_TOKEN_HEADER.toLowerCase();
  const provided = req.headers[header];
  return (
    config.DEMO_SECURITY_MODE
    && config.DEMO_TOKEN !== ''
    && typeof provided === 'string'
    && constantTimeEqual(provided, config.DEMO_TOKEN)
  );
}

export function requireDemoAccess(req, res) {
  if (demoAuthorized(req)) return true;
  res.status(403).json({ error: 'demo security mode or token is not enabled' });
  return false;
}