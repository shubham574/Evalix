/**
 * Candidate Intelligence Model — the ONE memory interface used by M5's text/legacy turn path,
 * Gemini Live (token/reconnect context and transcript commits) and the session lifecycle.
 *
 *   working memory   (Redis, versioned cache of SessionMemory; MongoDB authoritative)
 *   episodic memory  (CandidateEpisode)      what happened in earlier interviews
 *   semantic memory  (CandidateFact + CandidateInterviewModel)  what is known about the candidate
 *   procedural memory (CandidateProcedure)   how the candidate works
 *
 * Nothing here is allowed to fail an interview: every function degrades to the pre-CIM
 * behaviour (MongoDB SessionMemory only) on any error.
 */
const env = require('../../config/env');
const { getWorkingMemoryService } = require('./working/working-memory.service');

const log = (msg, err) => console.warn(`[candidate-memory] ${msg}${err ? `: ${err.message}` : ''}`);

/** Memory for the current committed session state (Redis when provably fresh, else Mongo). */
const getWorkingMemory = async (session) => {
  try {
    return await getWorkingMemoryService().get(session);
  } catch (err) {
    log('working memory read failed; using MongoDB', err);
    const SessionMemory = require('../interview-orchestrator/memory/sessionMemory.model');
    return { memory: await SessionMemory.findOne({ sessionId: session._id }).lean(), snapshot: null, source: 'mongo' };
  }
};

/**
 * Call after a turn (legacy or Live) has COMMITTED. Publishes working memory and, when due,
 * requests background consolidation into long-term memory. Fire-and-forget safe.
 */
const afterTurnCommitted = async ({ session, memory, strategy = null }) => {
  const results = {};
  try {
    results.working = await getWorkingMemoryService().publish({ session, memory, strategy });
  } catch (err) {
    log('working memory publish failed', err);
  }
  if (env.CANDIDATE_MEMORY_ENABLED) {
    try {
      const { maybeRequestMidSessionConsolidation } = require('./consolidation/consolidation-trigger');
      results.consolidation = await maybeRequestMidSessionConsolidation(session);
    } catch (err) {
      log('consolidation trigger failed', err);
    }
  }
  return results;
};

/** Rebuild working memory from MongoDB (Live reconnect, Redis key lost). */
const recoverSessionMemory = async (session) => {
  try {
    return await getWorkingMemoryService().recover(session);
  } catch (err) {
    log('working memory recovery failed', err);
    return { ok: false, reason: 'ERROR' };
  }
};

/**
 * Long-term context for a NEW session (bounded, evidence-backed). Returns null when CIM is
 * disabled, the candidate has no history, or retrieval fails.
 */
const buildLongTermContextForNewSession = async ({ userId, blueprint, analysisDoc = null, targetRole = null }) => {
  if (!env.CANDIDATE_MEMORY_ENABLED || !userId) return null;
  try {
    const { retrieveCandidateMemory } = require('./retrieval/candidate-memory-retriever.service');
    const retrieved = await retrieveCandidateMemory({ userId, blueprint, analysisDoc, targetRole });
    return retrieved.context;
  } catch (err) {
    log('long-term retrieval failed; starting without history', err);
    return null;
  }
};

/** Enqueue final consolidation (call inside the completing transaction when possible). */
const requestFinalConsolidation = async (session, dbSession = null) => {
  if (!env.CANDIDATE_MEMORY_ENABLED) return null;
  const { requestConsolidation } = require('./consolidation/consolidation-trigger');
  return requestConsolidation(session, { reason: 'SESSION_ENDED', dbSession });
};

module.exports = {
  getWorkingMemory,
  afterTurnCommitted,
  recoverSessionMemory,
  buildLongTermContextForNewSession,
  requestFinalConsolidation,
};
