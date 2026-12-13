const mongoose = require('mongoose');
const AppError = require('../common/errors/AppError');
const { CandidateFact } = require('./models/candidateFact.model');
const { CandidateEpisode } = require('./models/candidateEpisode.model');
const { CandidateProcedure } = require('./models/candidateProcedure.model');
const { CandidateInterviewModel } = require('./models/candidateInterviewModel.model');
const { MemoryConsolidationJob } = require('./models/memoryConsolidationJob.model');
const { rebuildCandidateModel } = require('./consolidation/consolidation.service');
const { getWorkingMemoryService } = require('./working/working-memory.service');
const { computeFactConfidence } = require('./consolidation/merge-rules');
const InterviewSession = require('../interview-orchestrator/session/interviewSession.model');
const SessionMemory = require('../interview-orchestrator/memory/sessionMemory.model');

/**
 * Candidate-facing memory review, correction and deletion. Every query is scoped by the
 * authenticated Clerk userId; an id belonging to someone else is indistinguishable from a
 * missing one (404). InterviewTurn evidence is never modified or deleted here: memory only
 * holds references to it.
 */
const KINDS = {
  facts: CandidateFact,
  episodes: CandidateEpisode,
  procedures: CandidateProcedure,
};

const modelFor = (kind) => {
  const M = KINDS[kind];
  if (!M) throw new AppError(400, `Unknown memory kind '${kind}'`, 'INVALID_MEMORY_KIND');
  return M;
};

const assertId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError(404, 'Memory item not found', 'MEMORY_NOT_FOUND');
};

const getCandidateMemory = async (userId, { limit = 100 } = {}) => {
  const n = Math.min(200, Math.max(1, Number(limit) || 100));
  const [model, facts, episodes, procedures] = await Promise.all([
    CandidateInterviewModel.findOne({ userId }).lean(),
    CandidateFact.find({ userId }).sort({ lastObservedAt: -1 }).limit(n).lean(),
    CandidateEpisode.find({ userId }).sort({ occurredAt: -1 }).limit(n).lean(),
    CandidateProcedure.find({ userId }).sort({ lastObservedAt: -1 }).limit(n).lean(),
  ]);
  return { model, facts, episodes, procedures };
};

/**
 * Record the candidate's correction. The original evidence is kept (it is what they said);
 * the correction is stored next to it, takes precedence in retrieval, and a fact is flagged
 * for clarification so Shristi can confirm it naturally in the next interview.
 */
const correctMemoryItem = async (userId, kind, id, text) => {
  assertId(id);
  const correction = String(text || '').trim();
  if (correction.length < 3 || correction.length > 1000) {
    throw new AppError(400, 'Correction must be 3-1000 characters', 'INVALID_CORRECTION');
  }
  const M = modelFor(kind);
  const doc = await M.findOne({ _id: id, userId });
  if (!doc) throw new AppError(404, 'Memory item not found', 'MEMORY_NOT_FOUND');
  doc.candidateCorrection = { text: correction, correctedAt: new Date() };
  if (kind === 'facts') {
    doc.needsClarification = true;
    doc.evidence.push({ sourceType: 'CANDIDATE_CORRECTION', quote: correction.slice(0, 300), observedAt: new Date() });
    doc.confidence = computeFactConfidence({ status: doc.status, evidence: doc.evidence });
  }
  doc.version += 1;
  await doc.save();
  await rebuildCandidateModel(userId);
  return doc.toObject();
};

const deleteMemoryItem = async (userId, kind, id) => {
  assertId(id);
  const M = modelFor(kind);
  const res = await M.deleteOne({ _id: id, userId });
  if (!res.deletedCount) throw new AppError(404, 'Memory item not found', 'MEMORY_NOT_FOUND');
  if (kind === 'episodes') {
    await CandidateEpisode.updateMany({ userId, relatedEpisodeIds: id }, { $pull: { relatedEpisodeIds: new mongoose.Types.ObjectId(id) } });
  }
  await rebuildCandidateModel(userId);
  return { deleted: 1 };
};

/**
 * Delete ALL long-term memory of a candidate (their request, or account deletion). Interview
 * history itself (sessions/turns/evaluations) is governed by its own retention policy and is
 * not touched here. Sessions that existed before the deletion are never consolidated again;
 * interviews started afterwards build new memory (while CANDIDATE_MEMORY_ENABLED is on).
 */
const deleteAllCandidateMemory = async (userId) => {
  if (!userId) throw new AppError(400, 'userId required', 'INVALID_USER');
  const now = new Date();
  const [facts, episodes, procedures, model] = await Promise.all([
    CandidateFact.deleteMany({ userId }),
    CandidateEpisode.deleteMany({ userId }),
    CandidateProcedure.deleteMany({ userId }),
    CandidateInterviewModel.deleteMany({ userId }),
  ]);
  // Tombstone: earlier sessions are never consolidated again (the reconcile sweep would
  // otherwise rebuild memory from them). Jobs are neutralised, not deleted, so a job that is
  // mid-flight fails its fenced cursor update and its whole batch rolls back.
  await CandidateInterviewModel.create({ userId, memoryDeletedAt: now });
  const jobs = await MemoryConsolidationJob.updateMany(
    { userId },
    {
      $set: {
        status: 'COMPLETED',
        finalized: true,
        rerunRequested: false,
        consolidatedThroughTurn: Number.MAX_SAFE_INTEGER,
        lockedBy: null,
        lockedAt: null,
        leaseExpiresAt: null,
        lastReason: 'DELETED_BY_CANDIDATE',
      },
    }
  );
  // Sessions still running carry retrieved history in SessionMemory: clear it too.
  const active = await InterviewSession.find({ userId, status: { $nin: ['COMPLETED', 'ABANDONED', 'FAILED'] } }).select('_id').lean();
  if (active.length) {
    await SessionMemory.updateMany({ sessionId: { $in: active.map((s) => s._id) } }, { $set: { longTermContext: null } });
  }
  const redis = await getWorkingMemoryService().removeAllForUser(userId);
  return {
    facts: facts.deletedCount,
    episodes: episodes.deletedCount,
    procedures: procedures.deletedCount,
    models: model.deletedCount,
    jobsNeutralised: jobs.modifiedCount,
    workingMemoryKeys: redis.ok ? redis.value : 0,
  };
};

module.exports = { getCandidateMemory, correctMemoryItem, deleteMemoryItem, deleteAllCandidateMemory, KINDS };
