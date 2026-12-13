const env = require('../../../config/env');
const { startTimer, recordDuration } = require('../../common/observability/metrics');
const { getRedisManager } = require('../redis/redis-manager');
const { createWorkingMemoryRepository, workingKey } = require('./working-memory.repository');
const SessionMemory = require('../../interview-orchestrator/memory/sessionMemory.model');
const { getTimeSnapshot } = require('../../interview-orchestrator/runtime/time-manager');

/**
 * Working memory = the live interview's short-term state, served from Redis when it is
 * provably current and from MongoDB otherwise.
 *
 * Freshness rule: a Redis snapshot is used only when its version equals the session's current
 * (stateVersion, totalTurnCount), read from MongoDB at the start of every turn anyway. Every
 * committed change that can alter memory (legacy turn, Live transcript, start/pause/resume/end)
 * moves that pair, so a snapshot that missed a write is detected and never reaches the planner.
 * A miss, a stale snapshot, a Redis outage or a timeout all fall back to MongoDB and repair
 * Redis in the background. Redis is never written inside a MongoDB transaction: only after the
 * commit, so an aborted or retried transaction cannot leak into working memory.
 */
const TERMINAL_TTL_SECONDS = 600;
const TERMINAL_STATUSES = new Set(['COMPLETED', 'ABANDONED', 'TERMINATED', 'FAILED', 'EXPIRED', 'CANCELLED']);

const versionOf = (session) => ({
  stateVersion: Number(session?.stateVersion) || 0,
  totalTurnCount: Number(session?.totalTurnCount) || 0,
});

const stripMemory = (memory) => {
  if (!memory) return null;
  // Idempotency ledger and Mongo internals stay in MongoDB: writes always go through Mongo.
  // eslint-disable-next-line no-unused-vars
  const { appliedTurnKeys, __v, ...rest } = memory;
  return JSON.parse(JSON.stringify(rest));
};

/**
 * Build the working-memory snapshot for a committed session state.
 * `memory` is the SessionMemory object as of that commit.
 */
const projectWorkingMemory = ({ session, memory, now = new Date(), strategy = null, maxRecentTurns = env.REDIS_MEMORY_MAX_RECENT_TURNS }) => {
  const m = stripMemory(memory) || {};
  const qid = session.activePrompt?.questionId || session.currentQuestionId || null;
  const forQuestion = (list) => (list || []).filter((c) => qid && c.questionId === qid).map((c) => c.concept);
  let remainingTimeSeconds = null;
  try {
    remainingTimeSeconds = getTimeSnapshot(session, now).remainingSessionSeconds;
  } catch {
    remainingTimeSeconds = null;
  }
  const missing = forQuestion(m.conceptsMissing);
  return {
    schemaVersion: 1,
    sessionObjectId: String(session._id),
    sessionId: session.sessionId || null,
    version: versionOf(session),
    status: session.status,
    practiceMode: session.practiceMode || 'REALISTIC_MOCK',
    currentStageId: session.currentStageId || null,
    currentQuestion: qid
      ? {
          questionId: qid,
          questionText: String(session.activePrompt?.text || '').slice(0, 800),
          competencyId: session.activePrompt?.competencyId || null,
          isFollowUp: Boolean(session.activePrompt?.isFollowUp),
        }
      : null,
    followUpCount: Number(session.currentFollowUpCount || 0),
    askedQuestionIds: (session.askedQuestionIds || []).slice(-50),
    remainingTimeSeconds,
    conversationSummary: m.rollingSummary || '',
    recentTurns: (m.recentTurnWindow || []).slice(-Math.max(1, maxRecentTurns)).map((t) => ({
      turnNumber: t.turnNumber,
      speaker: t.speaker,
      questionId: t.questionId || null,
      text: t.textSnippet,
    })),
    demonstratedConcepts: forQuestion(m.conceptsCovered).slice(-15),
    unexploredConcepts: missing.slice(-10),
    currentStrategy: {
      objective: qid ? `Assess ${session.activePrompt?.competencyId || 'the current competency'} via ${qid}` : null,
      nextFocus: missing[0] || null,
      lastAction: strategy?.action || null,
      lastFollowUpType: strategy?.followUpType || null,
      difficulty: m.performanceTrend?.currentDifficulty || 'SAME',
    },
    candidateHistory: m.longTermContext || null,
    // Full bounded SessionMemory (minus the idempotency ledger) so the planner sees exactly
    // what it would have read from MongoDB.
    memory: m,
    writtenAt: now.toISOString(),
  };
};

const createWorkingMemoryService = ({
  redisManager = getRedisManager(),
  ttlSeconds = env.REDIS_SESSION_MEMORY_TTL_SECONDS,
  loadMemoryFromMongo = (sessionObjectId) => SessionMemory.findOne({ sessionId: sessionObjectId }).lean(),
  clock = () => new Date(),
} = {}) => {
  const repo = createWorkingMemoryRepository(redisManager);
  const stats = { hits: 0, misses: 0, stale: 0, unavailable: 0, writes: 0, staleRejected: 0, writeFailures: 0 };
  const keyFor = (session) => workingKey({ userId: session.userId, sessionObjectId: session._id });
  const ttlFor = (session) => (TERMINAL_STATUSES.has(session.status) ? TERMINAL_TTL_SECONDS : ttlSeconds);

  /**
   * Publish the committed state. Call only AFTER the MongoDB commit. Never throws.
   * @returns {Promise<{ ok: boolean, result?: string, reason?: string }>}
   */
  const publish = async ({ session, memory, strategy = null }) => {
    if (!redisManager.enabled || !session?._id || !session.userId) return { ok: false, reason: 'DISABLED' };
    const stop = startTimer('memory.redis.write');
    const snapshot = projectWorkingMemory({ session, memory, now: clock(), strategy });
    const { stateVersion, totalTurnCount } = snapshot.version;
    const res = await repo.write({ key: keyFor(session), stateVersion, totalTurnCount, snapshot, ttlSeconds: ttlFor(session) });
    stop({ outcome: res.ok ? res.result : res.reason });
    if (!res.ok) stats.writeFailures += 1;
    else if (res.result === 'STALE_REJECTED') stats.staleRejected += 1;
    else stats.writes += 1;
    return res;
  };

  /**
   * Working memory for the CURRENT committed state of `session` (a document just read from
   * MongoDB). Redis when fresh, MongoDB otherwise (+ background repair).
   * @returns {Promise<{ memory: object|null, snapshot: object|null, source: 'redis'|'mongo' }>}
   */
  const get = async (session) => {
    const want = versionOf(session);
    if (redisManager.enabled) {
      const stop = startTimer('memory.redis.read');
      const res = await repo.read({ key: keyFor(session), ttlSeconds: ttlFor(session) });
      if (!res.ok) {
        stats.unavailable += 1;
        stop({ outcome: res.reason });
      } else if (res.value && res.value.stateVersion === want.stateVersion && res.value.totalTurnCount === want.totalTurnCount) {
        stats.hits += 1;
        stop({ outcome: 'hit' });
        return { memory: res.value.snapshot.memory || null, snapshot: res.value.snapshot, source: 'redis' };
      } else {
        if (res.value) stats.stale += 1;
        else stats.misses += 1;
        stop({ outcome: res.value ? 'stale' : 'miss' });
        // A snapshot AHEAD of MongoDB cannot come from a committed write (e.g. a session that
        // was reset in Mongo); drop it so the repair below is not rejected as stale.
        if (res.value && (res.value.stateVersion > want.stateVersion || res.value.totalTurnCount > want.totalTurnCount)) {
          await repo.remove(keyFor(session));
        }
      }
    }
    const stopMongo = startTimer('memory.mongo.read');
    const memory = await loadMemoryFromMongo(session._id);
    stopMongo();
    if (redisManager.enabled && redisManager.isReady() && memory) void publish({ session, memory });
    return { memory, snapshot: null, source: 'mongo' };
  };

  /** Rebuild working memory from MongoDB (Redis key expired, Redis restarted, Live reconnect). */
  const recover = async (session) => {
    const memory = await loadMemoryFromMongo(session._id);
    if (!memory) return { ok: false, reason: 'NO_SESSION_MEMORY', memory: null };
    const res = await publish({ session, memory });
    return { ...res, memory, snapshot: projectWorkingMemory({ session, memory, now: clock() }) };
  };

  const invalidate = (session) => repo.remove(keyFor(session));
  const removeAllForUser = (userId) => repo.removeAllForUser({ userId });

  return { get, publish, recover, invalidate, removeAllForUser, keyFor, stats };
};

let defaultService = null;
const getWorkingMemoryService = () => {
  if (!defaultService) defaultService = createWorkingMemoryService();
  return defaultService;
};
const setWorkingMemoryService = (svc) => {
  defaultService = svc;
};

const recordQueueDelay = (ms) => recordDuration('memory.consolidation.queue_delay', ms);

module.exports = {
  createWorkingMemoryService,
  getWorkingMemoryService,
  setWorkingMemoryService,
  projectWorkingMemory,
  versionOf,
  recordQueueDelay,
};
