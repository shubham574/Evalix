const express = require('express');
const rateLimit = require('express-rate-limit');
const env = require('../../../config/env');
const AppError = require('../../common/errors/AppError');
const { protect } = require('../../../middleware/auth');
const service = require('../candidate-memory.service');

/**
 * Candidate-facing memory transparency: see, correct and delete what Evalix remembers.
 * Always the caller's own memory (req.auth.userId); there is no way to address another user.
 * Reads stay available when CANDIDATE_MEMORY_ENABLED is off, so a candidate can still review
 * and delete memory created while it was on.
 */
const router = express.Router();

const memoryLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => Number(process.env.CANDIDATE_MEMORY_RATE_MAX_PER_MINUTE) || 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `cim:${req.auth?.userId || rateLimit.ipKeyGenerator(req.ip)}`,
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const userIdOf = (req) => {
  const id = req.auth?.userId;
  if (!id) throw new AppError(401, 'Authentication required', 'UNAUTHENTICATED');
  return id;
};

router.use(protect, memoryLimiter);

router.get(
  '/me',
  wrap(async (req, res) => {
    const data = await service.getCandidateMemory(userIdOf(req), { limit: req.query.limit });
    res.json({ success: true, data: { enabled: env.CANDIDATE_MEMORY_ENABLED, ...data } });
  })
);

router.patch(
  '/me/:kind/:id',
  wrap(async (req, res) => {
    const item = await service.correctMemoryItem(userIdOf(req), req.params.kind, req.params.id, req.body?.correction);
    res.json({ success: true, data: item });
  })
);

router.delete(
  '/me/:kind/:id',
  wrap(async (req, res) => {
    const result = await service.deleteMemoryItem(userIdOf(req), req.params.kind, req.params.id);
    res.json({ success: true, data: result });
  })
);

router.delete(
  '/me',
  wrap(async (req, res) => {
    if (req.body?.confirm !== 'DELETE_ALL_MEMORY') {
      throw new AppError(400, "Send { confirm: 'DELETE_ALL_MEMORY' } to delete all memory", 'CONFIRMATION_REQUIRED');
    }
    const result = await service.deleteAllCandidateMemory(userIdOf(req));
    res.json({ success: true, data: result });
  })
);

module.exports = router;
