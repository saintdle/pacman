import { Router } from 'express';
import { config } from '../config/index.js';
import { passThroughHeaders, requestJson } from '../services/http-client.js';
import { incCounter } from '../metrics.js';
import { getListOptions, paginate } from './list-options.js';
import { parseSafeInteger } from './score-validation.js';

function upstreamPath(path, req) {
  const query = new URLSearchParams(req.query).toString();
  return query ? `${path}?${query}` : path;
}

export function normalizeName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().slice(0, 32);
  return name || null;
}

export async function createUserHandler(req, source) {
  incCounter('pacman_db_operations_total', { op: 'createUser', source });
  return req.app.locals.db.createUser(normalizeName(req.query.name));
}

export async function updateUserStatsHandler(req, res, source) {
  const userId = req.body?.userId;
  if (!userId || typeof userId !== 'string') {
    return res.status(400).json({ error: 'userId required' });
  }

  incCounter('pacman_db_operations_total', { op: 'updateUserStats', source });
  incCounter('pacman_user_stat_updates_total', { source });

  await req.app.locals.db.updateUserStats(userId, {
    cloud: req.body.cloud,
    name: normalizeName(req.body.name),
    zone: req.body.zone,
    host: req.body.host,
    score: parseSafeInteger(req.body.score),
    level: parseSafeInteger(req.body.level),
    lives: parseSafeInteger(req.body.lives),
    elapsedTime: parseSafeInteger(req.body.elapsedTime),
    referer: req.headers.referer,
    user_agent: req.headers['user-agent'],
    hostname: req.hostname,
    ip_addr: req.ip,
  });

  return res.json({ rs: 'success' });
}

export async function listUserStatsHandler(req, res, source) {
  incCounter('pacman_db_operations_total', { op: 'listUserStats', source });
  const options = getListOptions(req, config.LIVE_STATS_PAGE_SIZE);
  const stats = await req.app.locals.db.listUserStats({
    maxAgeSeconds: config.LIVE_STATS_MAX_AGE_SECONDS,
    includeSimulated: options.includeSimulated,
  });
  return res.json(options.hasPagination ? paginate(stats, options) : stats);
}

export function userRouter() {
  const router = Router();

  router.get('/id', async (req, res, next) => {
    try {
      if (config.APP_ROLE === 'web' && config.USER_SERVICE_URL) {
        const upstream = await requestJson(config.USER_SERVICE_URL, upstreamPath('/internal/user/session', req), {
          headers: passThroughHeaders(req),
        });
        return res.status(upstream.status).json(upstream.payload?.id ?? upstream.payload);
      }

      const { id } = await createUserHandler(req, 'public');
      // Backwards-compat note: legacy clients received a bare Mongo ObjectId string.
      // Modern adapters return a UUID string. The shape stays "bare string in JSON".
      res.json(id);
    } catch (err) {
      next(err);
    }
  });

  router.post('/stats', async (req, res) => {
    try {
      if (config.APP_ROLE === 'web' && config.USER_SERVICE_URL) {
        const upstream = await requestJson(config.USER_SERVICE_URL, '/internal/user/stats', {
          method: 'POST',
          body: req.body,
          headers: passThroughHeaders(req),
        });
        return res.status(upstream.status).json(upstream.payload);
      }

      await updateUserStatsHandler(req, res, 'public');
    } catch (err) {
      req.log?.error({ err }, 'failed to update user stats');
      res.status(err.status ?? 500).json({ rs: 'error' });
    }
  });

  router.get('/stats', async (req, res, next) => {
    try {
      if (config.APP_ROLE === 'web' && config.USER_SERVICE_URL) {
        const upstream = await requestJson(config.USER_SERVICE_URL, upstreamPath('/internal/user/stats', req), {
          headers: passThroughHeaders(req),
        });
        return res.status(upstream.status).json(upstream.payload);
      }

      await listUserStatsHandler(req, res, 'public');
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export default userRouter;
