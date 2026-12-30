// Policy-friendly internal endpoints.
//
// These mirror the public game API but use distinct path prefixes so Cilium
// L7 network policies can grant fine-grained access:
//   /internal/score/read   — list scores  (GET)
//   /internal/score/write  — submit score (POST)
//   /internal/user/session — create user  (GET)
//   /internal/user/stats   — user stats   (GET + POST)
//   /internal/config/read  — read config  (GET)
//
// The public game API stays untouched.

import { Router } from 'express';
import { getClientConfig } from './client-config.js';
import { listScoresHandler, submitScoreHandler } from './highscores.js';
import { createUserHandler, listUserStatsHandler, updateUserStatsHandler } from './user.js';

export function internalRouter() {
  const router = Router();

  // ---------- scores ----------

  router.get('/score/read', async (req, res, next) => {
    try {
      await listScoresHandler(req, res, 'internal');
    } catch (err) {
      next(err);
    }
  });

  router.post('/score/write', async (req, res, next) => {
    try {
      await submitScoreHandler(req, res, 'internal');
    } catch (err) {
      next(err);
    }
  });

  // ---------- users ----------

  router.get('/user/session', async (req, res, next) => {
    try {
      const { id } = await createUserHandler(req, 'internal');
      res.json({ id });
    } catch (err) {
      next(err);
    }
  });

  router.get('/user/stats', async (req, res, next) => {
    try {
      await listUserStatsHandler(req, res, 'internal');
    } catch (err) {
      next(err);
    }
  });

  router.post('/user/stats', async (req, res, next) => {
    try {
      await updateUserStatsHandler(req, res, 'internal');
    } catch (err) {
      next(err);
    }
  });

  // ---------- config ----------

  router.get('/config/read', (_req, res) => {
    res.json(getClientConfig());
  });

  return router;
}

export default internalRouter;
