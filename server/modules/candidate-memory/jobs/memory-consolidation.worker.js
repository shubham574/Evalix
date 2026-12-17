const os = require('os');
const { withLeaseSignal } = require('../../common/jobs/lease-abort');
const { createMemoryExtractor } = require('../extraction/memory-extractor');
const env = require('../../../config/env');
const lease = require('../../common/jobs/lease');
const { LeasePollingWorker } = require('../../common/jobs/polling-worker');
const { JOB_QUEUES } = require('../../common/jobs/job-wake');
const InterviewSession = require('../../interview-orchestrator/session/interviewSession.model');
const { MemoryConsolidationJob } = require('../models/memoryConsolidationJob.model');
const { processConsolidationJob } = require('../consolidation/consolidation.service');
const { requestConsolidation } = require('../consolidation/consolidation-trigger');

const backoffMs = (attempt) => Math.min(10 * 60 * 1000, 15000 * 2 ** Math.max(0, attempt - 1));

const claimNextJob = ({ workerId, leaseMs }) => {
  const now = new Date();
  return MemoryConsolidationJob.findOneAndUpdate(
    lease.claimableFilter(now),
    {
      $set: { status: 'PROCESSING', lockedBy: workerId, lockedAt: now, leaseExpiresAt: new Date(now.getTime() + leaseMs) },
      $inc: { attemptCount: 1 },
    },
    { sort: { nextAttemptAt: 1, createdAt: 1 }, returnDocument: 'after' }
  ).exec();
};

const release = { lockedBy: null, lockedAt: null, leaseExpiresAt: null };

/** Run one claimed job; translate outcomes into fenced state transitions. */
const runJob = async (job, { extractor = null } = {}) => {
  try {
    const result = await processConsolidationJob(job, { extractor });
    const done = await MemoryConsolidationJob.findOneAndUpdate(
      lease.fenceFilter(job),
      { $set: { status: 'COMPLETED', attemptCount: 0, lastErrorCode: null, lastErrorMessage: null, ...release } },
      { returnDocument: 'after' }
    ).lean();
    // A trigger that arrived while we were processing: run again for the new turns.
    if (done?.rerunRequested) {
      await MemoryConsolidationJob.updateOne(
        { _id: job._id, status: 'COMPLETED', rerunRequested: true },
        { $set: { status: 'QUEUED', rerunRequested: false, nextAttemptAt: new Date(), requestedAt: new Date() } }
      );
    }
    return result;
  } catch (err) {
    if (err.code === 'LEASE_LOST') return null; // another worker owns it now; our batch rolled back
    const permanent = err.retryable === false || job.attemptCount >= job.maximumAttempts;
    await MemoryConsolidationJob.updateOne(lease.fenceFilter(job), {
      $set: {
        status: permanent ? 'FAILED' : 'RETRY_WAIT',
        nextAttemptAt: new Date(Date.now() + backoffMs(job.attemptCount)),
        lastErrorCode: String(err.code || 'CONSOLIDATION_ERROR').slice(0, 80),
        lastErrorMessage: String(err.message || '').slice(0, 500),
        ...release,
      },
    });
    console.warn(`[candidate-memory] consolidation ${permanent ? 'failed' : 'will retry'} for job ${job._id}: ${err.message}`);
    return null;
  }
};

/**
 * Safety net for sessions that ended through a path that did not enqueue the job in its
 * completion transaction (Live end, guided practice, inactivity sweeper, pre-CIM sessions).
 * Bounded and sorted: newest ended sessions first, last 7 days only.
 */
const reconcileEndedSessions = async ({ limit = 50 } = {}) => {
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000);
  const ended = await InterviewSession.find({
    status: { $in: ['COMPLETED', 'ABANDONED'] },
    updatedAt: { $gte: since },
    totalTurnCount: { $gt: 1 },
  })
    .sort({ updatedAt: -1 })
    .limit(limit * 4)
    .select('_id userId status totalTurnCount')
    .lean();
  if (!ended.length) return 0;
  const jobs = await MemoryConsolidationJob.find({ sessionObjectId: { $in: ended.map((s) => s._id) } })
    .select('sessionObjectId finalized status')
    .lean();
  const byId = new Map(jobs.map((j) => [String(j.sessionObjectId), j]));
  let requested = 0;
  for (const s of ended) {
    const j = byId.get(String(s._id));
    if (j && (j.finalized || ['QUEUED', 'PROCESSING', 'RETRY_WAIT', 'FAILED'].includes(j.status))) continue;
    await requestConsolidation(s, { reason: 'SESSION_ENDED' });
    requested += 1;
    if (requested >= limit) break;
  }
  return requested;
};

class MemoryConsolidationWorker extends LeasePollingWorker {
  constructor({
    workerId = `cim-${os.hostname()}-${process.pid}`,
    concurrency = env.CANDIDATE_MEMORY_WORKER_CONCURRENCY,
    leaseMs = env.CANDIDATE_MEMORY_JOB_LEASE_MS,
    pollIntervalMs = 5000,
    extractor = null,
    enabled = env.CANDIDATE_MEMORY_ENABLED,
  } = {}) {
    super({
      name: 'Candidate memory consolidation worker',
      workerId,
      concurrency,
      leaseMs,
      pollIntervalMs,
      enabled,
      wakeQueue: JOB_QUEUES.CANDIDATE_MEMORY,
      claim: (args) => claimNextJob(args),
      process: (job, { signal } = {}) =>
        runJob(job, { extractor: this.extractor || (signal ? createMemoryExtractor({ llmProvider: withLeaseSignal(null, signal) }) : null) }),
      renew: (job, ms) => lease.renewLease(MemoryConsolidationJob, job, ms),
      recoverIntervalMs: 60000,
      recover: async () => {
        await lease.failExhaustedExpiredLeases(MemoryConsolidationJob);
        await reconcileEndedSessions();
      },
    });
    this.extractor = extractor;
  }
}

module.exports = { MemoryConsolidationWorker, runJob, claimNextJob, reconcileEndedSessions };
