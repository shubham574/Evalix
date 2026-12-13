const crypto = require('crypto');
const env = require('../../../config/env');

/**
 * Redis storage for working memory. One HASH per active session:
 *
 *   {prefix}:user:{userHash}:session:{sessionObjectId}:working
 *     sv   -> session.stateVersion the snapshot was built from
 *     tc   -> session.totalTurnCount the snapshot was built from
 *     data -> JSON working-memory snapshot
 *
 * The user segment is a truncated SHA-256 of the Clerk user id: keys stay namespaced per user
 * (bulk deletion is one SCAN) without putting an identifier in plain text in the keyspace.
 *
 * Writes are atomic and monotonic (Lua): a snapshot older than the stored one in either version
 * dimension is rejected, so a slow writer can never overwrite newer state.
 */
const userHash = (userId) => crypto.createHash('sha256').update(String(userId)).digest('hex').slice(0, 24);

const workingKey = ({ userId, sessionObjectId, prefix = env.REDIS_KEY_PREFIX }) =>
  `${prefix}:user:${userHash(userId)}:session:${String(sessionObjectId)}:working`;

const userPattern = ({ userId, prefix = env.REDIS_KEY_PREFIX }) => `${prefix}:user:${userHash(userId)}:*`;

// Returns 1 = written, 2 = same version already stored (TTL refreshed), 0 = rejected as stale.
const WRITE_IF_NEWER = `
local cur = redis.call('HMGET', KEYS[1], 'sv', 'tc')
local nsv = tonumber(ARGV[1])
local ntc = tonumber(ARGV[2])
if cur[1] then
  local sv = tonumber(cur[1])
  local tc = tonumber(cur[2])
  if nsv < sv or ntc < tc then return 0 end
  if nsv == sv and ntc == tc then
    redis.call('EXPIRE', KEYS[1], ARGV[4])
    return 2
  end
end
redis.call('HSET', KEYS[1], 'sv', ARGV[1], 'tc', ARGV[2], 'data', ARGV[3])
redis.call('EXPIRE', KEYS[1], ARGV[4])
return 1
`;

const WRITE_RESULT = { 0: 'STALE_REJECTED', 1: 'WRITTEN', 2: 'UNCHANGED' };

const createWorkingMemoryRepository = (redisManager) => {
  /** @returns {Promise<{ ok: boolean, result?: string, reason?: string }>} */
  const write = async ({ key, stateVersion, totalTurnCount, snapshot, ttlSeconds }) => {
    const res = await redisManager.run((c) =>
      c.eval(WRITE_IF_NEWER, {
        keys: [key],
        arguments: [String(stateVersion), String(totalTurnCount), JSON.stringify(snapshot), String(ttlSeconds)],
      })
    );
    if (!res.ok) return res;
    return { ok: true, result: WRITE_RESULT[Number(res.value)] || 'UNKNOWN' };
  };

  /** Read + slide the TTL atomically. `value` is null on a miss. */
  const read = async ({ key, ttlSeconds }) => {
    const res = await redisManager.run((c) => c.multi().hGetAll(key).expire(key, ttlSeconds).exec());
    if (!res.ok) return res;
    const hash = res.value?.[0];
    if (!hash || !hash.data) return { ok: true, value: null };
    try {
      return {
        ok: true,
        value: { stateVersion: Number(hash.sv), totalTurnCount: Number(hash.tc), snapshot: JSON.parse(hash.data) },
      };
    } catch {
      return { ok: true, value: null, corrupt: true };
    }
  };

  const remove = async (key) => redisManager.run((c) => c.unlink(key));

  /** Delete every key of one user (memory deletion / account deletion). */
  const removeAllForUser = async ({ userId, prefix }) =>
    redisManager.run(async (c) => {
      let removed = 0;
      for await (const keys of c.scanIterator({ MATCH: userPattern({ userId, prefix }), COUNT: 200 })) {
        const batch = Array.isArray(keys) ? keys : [keys];
        if (batch.length) removed += await c.unlink(batch);
      }
      return removed;
    });

  return { write, read, remove, removeAllForUser };
};

module.exports = { createWorkingMemoryRepository, workingKey, userPattern, userHash, WRITE_IF_NEWER };
