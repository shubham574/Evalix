const env = require('../../../config/env');
const { MemoryConsolidationJob } = require('../models/memoryConsolidationJob.model');
const { JOB_QUEUES, wakeQueue } = require('../../common/jobs/job-wake');

/**
 * Idempotent "please consolidate this session" requests. One job document per session:
 *   - absent            -> created QUEUED
 *   - COMPLETED         -> re-queued (new turns since the cursor will be processed)
 *   - FAILED            -> re-queued with a fresh attempt budget only on the FINAL request
 *   - QUEUED/RETRY_WAIT -> untouched (already pending)
 *   - PROCESSING        -> rerunRequested=true (the worker re-queues it when it finishes)
 */
const jobKey = (sessionObjectId) => `cim:${String(sessionObjectId)}`;

const requestConsolidation = async (session, { reason = 'REQUESTED', dbSession = null } = {}) => {
  if (!session?._id || !session.userId) return null;
  const opts = dbSession ? { session: dbSession } : {};
  const now = new Date();
  const job = await MemoryConsolidationJob.findOneAndUpdate(
    { idempotencyKey: jobKey(session._id) },
    {
      $setOnInsert: {
        idempotencyKey: jobKey(session._id),
        sessionObjectId: session._id,
        userId: session.userId,
        status: 'QUEUED',
        nextAttemptAt: now,
        requestedAt: now,
        maximumAttempts: env.CANDIDATE_MEMORY_MAX_ATTEMPTS,
        lastReason: reason,
      },
    },
    { upsert: true, returnDocument: 'after', ...opts }
  ).lean();

  const isFinal = reason === 'SESSION_ENDED';
  if (job.status === 'COMPLETED' || (job.status === 'FAILED' && isFinal)) {
    await MemoryConsolidationJob.updateOne(
      { _id: job._id, status: job.status },
      {
        $set: {
          status: 'QUEUED',
          nextAttemptAt: now,
          requestedAt: now,
          lastReason: reason,
          ...(job.status === 'FAILED' ? { attemptCount: 0, lastErrorCode: null, lastErrorMessage: null } : {}),
        },
      },
      opts
    );
  } else if (job.status === 'PROCESSING') {
    await MemoryConsolidationJob.updateOne({ _id: job._id, status: 'PROCESSING' }, { $set: { rerunRequested: true, lastReason: reason } }, opts);
  }
  // Wake is only a latency hint; if it fires before the surrounding transaction commits the
  // worker finds nothing and the next poll picks the job up.
  wakeQueue(JOB_QUEUES.CANDIDATE_MEMORY);
  return job;
};

/**
 * Called after every committed turn (fire-and-forget). Requests consolidation once at least
 * CANDIDATE_MEMORY_MIDSESSION_BATCH_ANSWERS new answers exist past the job cursor, so long
 * interviews are consolidated in batches instead of one huge extraction at the end.
 */
const maybeRequestMidSessionConsolidation = async (session) => {
  const batchAnswers = Number(env.CANDIDATE_MEMORY_MIDSESSION_BATCH_ANSWERS) || 0;
  if (batchAnswers <= 0 || !session?._id) return { requested: false, reason: 'DISABLED' };
  const job = await MemoryConsolidationJob.findOne({ sessionObjectId: session._id })
    .select('status consolidatedThroughTurn')
    .lean();
  if (job && ['QUEUED', 'PROCESSING', 'RETRY_WAIT'].includes(job.status)) return { requested: false, reason: 'PENDING' };
  const pendingTurns = (Number(session.totalTurnCount) || 0) - (job?.consolidatedThroughTurn || 0);
  // ~2 turns per exchange (interviewer + candidate).
  if (pendingTurns < batchAnswers * 2) return { requested: false, reason: 'NOT_DUE', pendingTurns };
  await requestConsolidation(session, { reason: 'MID_SESSION_BATCH' });
  return { requested: true, pendingTurns };
};

module.exports = { requestConsolidation, maybeRequestMidSessionConsolidation, jobKey };
