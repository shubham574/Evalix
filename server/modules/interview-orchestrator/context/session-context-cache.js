const env = require('../../../config/env');

/**
 * Bounded in-process cache for IMMUTABLE per-session context used on every interview turn:
 *  - the internal orchestrator blueprint (a blueprint is locked once a session uses it, and
 *    the key includes the session's blueprintChecksum, so a regenerated blueprint never hits);
 *  - the candidate analysis snapshot the session was created from (keyed by its _id).
 *
 * Mutable session state (InterviewSession, SessionMemory, turns) is NEVER cached: MongoDB
 * stays the source of truth. Each process has its own cache, so multiple instances are safe;
 * a miss simply reads MongoDB. Values are treated as read-only by callers.
 */
class TtlLruCache {
  constructor({ maxEntries, ttlMs }) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
      if (entry) this.map.delete(key);
      this.misses += 1;
      return undefined;
    }
    // refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    while (this.map.size > this.maxEntries) {
      this.map.delete(this.map.keys().next().value);
    }
  }

  clear() {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

const cache = new TtlLruCache({
  maxEntries: env.INTERVIEW_CONTEXT_CACHE_MAX_ENTRIES,
  ttlMs: env.INTERVIEW_CONTEXT_CACHE_TTL_MS,
});

/** Get-or-load. `loader` returning null/undefined is not cached. */
const getOrLoad = async (key, loader) => {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const value = await loader();
  if (value !== null && value !== undefined) cache.set(key, value);
  return value;
};

const blueprintKey = (session) =>
  session?.blueprintId ? `bp:${String(session.blueprintId)}:${session.blueprintChecksum || 'nochecksum'}` : null;

const analysisKey = (analysisId) => (analysisId ? `an:${String(analysisId)}` : null);

module.exports = {
  TtlLruCache,
  getOrLoad,
  blueprintKey,
  analysisKey,
  clearSessionContextCache: () => cache.clear(),
  sessionContextCacheStats: () => ({ size: cache.map.size, hits: cache.hits, misses: cache.misses }),
};
