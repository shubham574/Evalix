/**
 * CIM Phase 1 — Redis working memory. Runs against a REAL Redis given by REDIS_TEST_URL
 * (e.g. redis://:password@127.0.0.1:6379); skipped with a message when it is not set.
 * The integration part drives real HTTP turns on an in-memory MongoDB replica set.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const env = require('../config/env');
const { RedisManager, setRedisManager } = require('../modules/candidate-memory/redis/redis-manager');
const {
  createWorkingMemoryService,
  setWorkingMemoryService,
  projectWorkingMemory,
} = require('../modules/candidate-memory/working/working-memory.service');
const { workingKey, userHash } = require('../modules/candidate-memory/working/working-memory.repository');

const REDIS_URL = process.env.REDIS_TEST_URL;
const skip = REDIS_URL ? false : 'REDIS_TEST_URL not set (needs a real Redis)';
env.REDIS_KEY_PREFIX = `evalix-test-${crypto.randomUUID().slice(0, 8)}`;

const memoryDoc = (n = 3) => ({
  sessionId: 'x',
  rollingSummary: 'Candidate explained JWT middleware.',
  recentTurnWindow: Array.from({ length: n }, (_, i) => ({ turnNumber: i + 1, speaker: i % 2 ? 'CANDIDATE' : 'AI', textSnippet: `t${i + 1}` })),
  conceptsCovered: [{ questionId: 'q1', concept: 'token generation' }],
  conceptsMissing: [{ questionId: 'q1', concept: 'token expiration' }],
  appliedTurnKeys: ['a', 'b'],
  performanceTrend: { currentDifficulty: 'SAME' },
});
const sessionDoc = (over = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  sessionId: 'sess_test',
  userId: 'user_wm',
  status: 'IN_PROGRESS',
  stateVersion: 1,
  totalTurnCount: 1,
  currentStageId: 'stg_1',
  activePrompt: { questionId: 'q1', text: 'Explain JWT authentication', competencyId: 'comp_a' },
  askedQuestionIds: ['q1'],
  stageProgress: [],
  ...over,
});

test('projection is bounded and never carries the idempotency ledger', () => {
  const snap = projectWorkingMemory({ session: sessionDoc(), memory: memoryDoc(12), maxRecentTurns: 4 });
  assert.equal(snap.recentTurns.length, 4);
  assert.equal(snap.recentTurns.at(-1).text, 't12');
  assert.equal(snap.memory.appliedTurnKeys, undefined);
  assert.deepEqual(snap.demonstratedConcepts, ['token generation']);
  assert.deepEqual(snap.unexploredConcepts, ['token expiration']);
  assert.equal(snap.currentStrategy.nextFocus, 'token expiration');
  assert.deepEqual(snap.version, { stateVersion: 1, totalTurnCount: 1 });
});

test('keys are namespaced per user and session and contain no raw user id', () => {
  const key = workingKey({ userId: 'user_2abcSECRET', sessionObjectId: 'abc123' });
  assert.ok(key.startsWith(`${env.REDIS_KEY_PREFIX}:user:${userHash('user_2abcSECRET')}:session:abc123:working`));
  assert.ok(!key.includes('user_2abcSECRET'));
});

test('Redis disabled or unreachable: reads fall back to MongoDB, writes report failure, nothing throws', async () => {
  const dead = new RedisManager({ url: 'redis://127.0.0.1:1', enabled: true, connectTimeoutMs: 200, logger: { warn() {}, info() {} } });
  await dead.connect();
  const fromMongo = memoryDoc();
  const svc = createWorkingMemoryService({ redisManager: dead, loadMemoryFromMongo: async () => fromMongo });
  const s = sessionDoc();
  const got = await svc.get(s);
  assert.equal(got.source, 'mongo');
  assert.equal(got.memory, fromMongo);
  const pub = await svc.publish({ session: s, memory: fromMongo });
  assert.equal(pub.ok, false);
  await dead.close();

  const off = createWorkingMemoryService({ redisManager: new RedisManager({ enabled: false }), loadMemoryFromMongo: async () => fromMongo });
  assert.equal((await off.get(s)).source, 'mongo');
});

test('real Redis: write, versioned read, stale rejection, TTL, expiry recovery, concurrency', { skip }, async (t) => {
  const mgr = new RedisManager({ url: REDIS_URL, enabled: true, logger: { warn() {}, info() {} } });
  assert.equal(await mgr.connect(), true);
  t.after(() => mgr.close());
  let mongoReads = 0;
  let mongoMemory = memoryDoc();
  const svc = createWorkingMemoryService({
    redisManager: mgr,
    ttlSeconds: 60,
    loadMemoryFromMongo: async () => {
      mongoReads += 1;
      return mongoMemory;
    },
  });
  const s = sessionDoc();
  const key = svc.keyFor(s);

  // 1. initialise after the opening turn commits
  assert.equal((await svc.publish({ session: s, memory: mongoMemory })).result, 'WRITTEN');
  // read is a hit at the same version
  let got = await svc.get(s);
  assert.equal(got.source, 'redis');
  assert.equal(got.memory.rollingSummary, 'Candidate explained JWT middleware.');
  assert.equal(mongoReads, 0);

  // 2./3. candidate + interviewer turn commit: version moves, snapshot follows
  const s2 = { ...s, stateVersion: 2, totalTurnCount: 3 };
  mongoMemory = { ...memoryDoc(3), rollingSummary: 'after turn 3' };
  // a reader that has the NEW session version but Redis still at the old one -> stale -> Mongo
  got = await svc.get(s2);
  assert.equal(got.source, 'mongo');
  assert.equal(got.memory.rollingSummary, 'after turn 3');
  await new Promise((r) => setTimeout(r, 50)); // background repair
  got = await svc.get(s2);
  assert.equal(got.source, 'redis');
  assert.equal(got.memory.rollingSummary, 'after turn 3');

  // 8. stale update rejected (an older commit's publish arriving late)
  assert.equal((await svc.publish({ session: s, memory: memoryDoc() })).result, 'STALE_REJECTED');
  assert.equal((await svc.get(s2)).memory.rollingSummary, 'after turn 3');
  // same version again = unchanged (idempotent replay of the same commit)
  assert.equal((await svc.publish({ session: s2, memory: mongoMemory })).result, 'UNCHANGED');

  // 5. sliding TTL: reads refresh the expiry
  await mgr.client.expire(key, 5);
  await svc.get(s2);
  assert.ok((await mgr.client.ttl(key)) > 50);

  // 6. key expiry / eviction -> rebuilt from MongoDB and repaired
  await mgr.client.del(key);
  got = await svc.get(s2);
  assert.equal(got.source, 'mongo');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await svc.get(s2)).source, 'redis');
  const recovered = await svc.recover({ ...s2 });
  assert.equal(recovered.ok, true);

  // 9. concurrent publishes of different versions: the highest version always wins
  const versions = Array.from({ length: 25 }, (_, i) => i + 3).sort(() => Math.random() - 0.5);
  await Promise.all(
    versions.map((v) =>
      svc.publish({ session: { ...s, stateVersion: v, totalTurnCount: v * 2 }, memory: { ...memoryDoc(), rollingSummary: `v${v}` } })
    )
  );
  const top = { ...s, stateVersion: 27, totalTurnCount: 54 };
  got = await svc.get(top);
  assert.equal(got.source, 'redis');
  assert.equal(got.memory.rollingSummary, 'v27');

  // A snapshot AHEAD of MongoDB (session reset) is dropped and repaired from Mongo.
  mongoMemory = { ...memoryDoc(), rollingSummary: 'reset' };
  got = await svc.get({ ...s, stateVersion: 1, totalTurnCount: 1 });
  assert.equal(got.source, 'mongo');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await svc.get({ ...s, stateVersion: 1, totalTurnCount: 1 })).memory.rollingSummary, 'reset');

  // user-scoped deletion
  assert.ok((await svc.removeAllForUser(s.userId)).ok);
  assert.equal(await mgr.client.exists(key), 0);
});

test('real Redis: reconnects after the connection drops; reads degrade to Mongo meanwhile', { skip }, async (t) => {
  const mgr = new RedisManager({ url: REDIS_URL, enabled: true, logger: { warn() {}, info() {} } });
  await mgr.connect();
  t.after(() => mgr.close());
  const svc = createWorkingMemoryService({ redisManager: mgr, loadMemoryFromMongo: async () => memoryDoc() });
  const s = sessionDoc();
  await svc.publish({ session: s, memory: memoryDoc() });
  // Kill our own connection server-side (simulates a network drop / Redis restart).
  const id = await mgr.client.clientId();
  const admin = new RedisManager({ url: REDIS_URL, enabled: true, logger: { warn() {}, info() {} } });
  await admin.connect();
  await admin.client.sendCommand(['CLIENT', 'KILL', 'ID', String(id)]);
  await admin.close();
  // During the outage the interview keeps working from MongoDB.
  const during = await svc.get(s);
  assert.ok(['mongo', 'redis'].includes(during.source));
  // ...and the client reconnects by itself.
  for (let i = 0; i < 50 && !mgr.isReady(); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.equal(mgr.isReady(), true);
  assert.ok(mgr.stats.reconnects >= 1);
  assert.equal((await svc.get(s)).source, 'redis');
});

test('integration: real HTTP turns use Redis working memory, survive key loss and Redis outage, no duplicate turns', { skip }, async (t) => {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  const mgr = new RedisManager({ url: REDIS_URL, enabled: true, logger: { warn() {}, info() {} } });
  await mgr.connect();
  setRedisManager(mgr);
  const svc = createWorkingMemoryService({ redisManager: mgr });
  setWorkingMemoryService(svc);
  t.after(async () => {
    await mgr.close();
    await mongoose.disconnect();
    await replSet.stop();
  });

  env.INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX = 1e6;
  const app = require('../app');
  const controller = require('../modules/interview-orchestrator/interview-orchestrator.controller');
  const { createInterviewRuntimeService } = require('../modules/interview-orchestrator/runtime/interview-runtime.service');
  const InterviewTurn = require('../modules/interview-orchestrator/turns/interviewTurn.model');
  const seed = require('../scripts/benchmarks/synthetic-seed');
  let n = 0;
  const llm = {
    generateStructuredJson: async () => ({
      data: {
        intent: 'ANSWER',
        answerUnderstanding: { summary: 'ok', coveredConcepts: ['jwt'], missingConcepts: ['expiry'], incorrectConcepts: [], evidenceText: [], confidence: 0.8, answerQuality: 'ADEQUATE' },
        decision: { action: n++ % 2 === 0 ? 'ASK_FOLLOW_UP' : 'MOVE_NEXT_QUESTION', followUpType: 'DEEP_DIVE', reason: 't', referencedClaimIds: [], difficultyAdjustment: 'SAME' },
        spokenResponse: 'Good. How would you handle token expiry?',
        memoryUpdates: { candidateClaims: [], topicsMentioned: ['jwt'], observedSignals: [] },
      },
      provider: 'stub',
      model: 'stub',
    }),
  };
  const tts = { synthesize: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/mpeg', provider: 'stub' }) };
  controller.setRuntimeService(createInterviewRuntimeService({ llmProvider: llm, ttsProvider: tts }));
  const H = { 'x-test-user-id': 'wm_user', 'x-test-email': 'wm@example.test' };
  const intakeId = await seed.seedSyntheticBlueprint('wm_user', 6);
  const c = await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(H).send({});
  const sid = c.body.data.sessionId;
  assert.equal((await request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(H).send({ consentGranted: true })).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  const turn = (key, text = 'We sign a JWT at login and middleware verifies it.') =>
    request(app).post(`/api/v1/interview-sessions/${sid}/turns`).set(H).send({ idempotencyKey: key, transcriptText: text, transcriptStatus: 'FINAL' });

  const before = { ...svc.stats };
  assert.equal((await turn('k1')).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await turn('k2')).status, 200);
  assert.ok(svc.stats.hits - before.hits >= 2, `expected Redis hits, got ${JSON.stringify(svc.stats)}`);

  // Key lost mid-interview (eviction/expiry): the next turn rebuilds from MongoDB.
  await mgr.client.unlink(svc.keyFor({ userId: 'wm_user', _id: (await mongoose.model('InterviewSession').findOne({ sessionId: sid }))._id }));
  const misses = svc.stats.misses;
  assert.equal((await turn('k3')).status, 200);
  assert.equal(svc.stats.misses, misses + 1);

  // Redis outage: interview continues purely on MongoDB.
  const killed = new RedisManager({ url: 'redis://127.0.0.1:1', enabled: true, connectTimeoutMs: 200, logger: { warn() {}, info() {} } });
  setWorkingMemoryService(createWorkingMemoryService({ redisManager: killed }));
  assert.equal((await turn('k4')).status, 200);
  setWorkingMemoryService(svc);
  await killed.close();

  // Replayed request (client retry / reconnect) does not duplicate turns.
  const replay = await turn('k2');
  assert.equal(replay.status, 200);
  const sessionObj = await mongoose.model('InterviewSession').findOne({ sessionId: sid }).lean();
  const turns = await InterviewTurn.find({ sessionId: sessionObj._id }).lean();
  const keys = turns.map((x) => x.idempotencyKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(turns.length, 1 + 4 * 2); // opening + 4 exchanges

  // The k4 turn committed during the outage, so Redis still holds the k3 version: it must be
  // detected as stale (never served), then repaired from MongoDB on that read.
  const afterOutage = await svc.get(sessionObj);
  assert.equal(afterOutage.source, 'mongo');
  await new Promise((r) => setTimeout(r, 50));
  const final = await svc.get(sessionObj);
  assert.equal(final.source, 'redis');
  assert.equal(final.snapshot.version.totalTurnCount, sessionObj.totalTurnCount);
});
