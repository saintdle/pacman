import { Router } from 'express';
import { config } from '../config/index.js';
import { passThroughHeaders, requestJson } from '../services/http-client.js';
import { incCounter } from '../metrics.js';
import { parseScoreSubmission } from './score-validation.js';
import { getListOptions, paginate } from './list-options.js';

function upstreamPath(path, req) {
  const query = new URLSearchParams(req.query).toString();
  return query ? `${path}?${query}` : path;
}

export async function listScoresHandler(req, res, source) {
  incCounter('pacman_db_operations_total', { op: 'listTopScores', source });
  const options = getListOptions(req, 10);
  const db = req.app.locals.db;

  if (!options.hasPagination) {
    const scores = await db.listTopScores(10, { includeSimulated: options.includeSimulated });
    return res.json(scores);
  }

  if (typeof db.countScores === 'function') {
    const total = await db.countScores({ includeSimulated: options.includeSimulated });
    const totalPages = Math.max(1, Math.ceil(total / options.pageSize));
    const page = Math.min(options.page, totalPages);
    const offset = (page - 1) * options.pageSize;
    const items = await db.listTopScores(options.pageSize, {
      includeSimulated: options.includeSimulated,
      offset,
    });
    return res.json({ items, page, pageSize: options.pageSize, total, totalPages });
  }

  const scores = await db.listTopScores(1000, options);
  return res.json(paginate(scores, options));
}

export async function submitScoreHandler(req, res, source) {
  const submission = parseScoreSubmission(req.body?.score, req.body?.level, config.MAX_LEVEL);
  if (submission.error) return res.status(400).json({ error: submission.error });
  const { score: userScore, level: userLevel } = submission;

  incCounter('pacman_db_operations_total', { op: 'insertScore', source });
  incCounter('pacman_score_submissions_total', { source });

  await req.app.locals.db.insertScore({
    name: req.body?.name,
    cloud: req.body?.cloud,
    zone: req.body?.zone,
    host: req.body?.host,
    score: userScore,
    level: userLevel,
    referer: req.headers.referer,
    user_agent: req.headers['user-agent'],
    hostname: req.hostname,
    ip_addr: req.ip,
  });

  return res.json({
    name: req.body?.name,
    zone: req.body?.zone,
    score: userScore,
    level: userLevel,
    rs: 'success',
  });
}

export function highscoresRouter() {
  const router = Router();

  router.get('/list', async (req, res, next) => {
    try {
      if (config.APP_ROLE === 'web' && config.SCORE_SERVICE_URL) {
        const upstream = await requestJson(config.SCORE_SERVICE_URL, upstreamPath('/internal/score/read', req), {
          headers: passThroughHeaders(req),
        });
        return res.status(upstream.status).json(upstream.payload);
      }

      await listScoresHandler(req, res, 'public');
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res) => {
    try {
      if (config.APP_ROLE === 'web' && config.SCORE_SERVICE_URL) {
        const upstream = await requestJson(config.SCORE_SERVICE_URL, '/internal/score/write', {
          method: 'POST',
          body: req.body,
          headers: passThroughHeaders(req),
        });
        return res.status(upstream.status).json(upstream.payload);
      }

      await submitScoreHandler(req, res, 'public');
    } catch (err) {
      req.log?.error({ err }, 'failed to insert highscore');
      res.status(err.status ?? 500).json({
        name: req.body?.name,
        zone: req.body?.zone,
        score: Number.parseInt(req.body?.score, 10),
        level: Number.parseInt(req.body?.level, 10),
        rs: 'error',
      });
    }
  });

  return router;
}

export default highscoresRouter;
