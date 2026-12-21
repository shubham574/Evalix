/**
 * Interview Strategy Engine: integration tests through the REAL HTTP turn pipeline
 * (Clerk test auth, runtime, adaptive engine, probe validator, SessionMemory transaction,
 * CIM working memory). Synthetic data only. The planner LLM is a deterministic stub; the
 * strategy, selection, persistence and validation code under test is all real.
 *
 * Redis cases run only when REDIS_TEST_URL is set (same convention as the CIM tests).
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const env = require('../config/env');

const REDIS_URL = process.env.REDIS_TEST_URL;
env.REDIS_KEY_PREFIX = `evalix-test-${crypto.randomUUID().slice(0, 8)}`;

let replSet;
let app;
let sim;
let controller;
let createInterviewRuntimeService;
let InterviewSession;
let InterviewTurn;
let SessionMemory;

test.before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  env.INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX = 1e6;
  app = require('../app');
  sim = require('../scripts/benchmarks/strategy-simulation');
  controller = require('../modules/interview-orchestrator/interview-orchestrator.controller');
  ({ createInterviewRuntimeService } = require('../modules/interview-orchestrator/runtime/interview-runtime.service'));
  InterviewSession = require('../modules/interview-orchestrator/session/interviewSession.model');
  InterviewTurn = require('../modules/interview-orchestrator/turns/interviewTurn.model');
  SessionMemory = require('../modules/interview-orchestrator/memory/sessionMemory.model');
});

test.after(async () => {
  env.INTERVIEW_STRATEGY_ENABLED = true;
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

const headers = (userId) => ({ 'x-test-user-id': userId, 'x-test-email': `${userId}@example.test` });

const useProfile = (profile) => {
  const stats = { briefs: 0 };
  controller.setRuntimeService(
    createInterviewRuntimeService({
      llmProvider: sim.createProfilePlanner(profile, stats),
      ttsProvider: { synthesize: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/mpeg', provider: 'stub' }) },
    })
  );
  return stats;
};

const startSession = async (userId, profile = 'intermediate') => {
  useProfile(profile);
  const intakeId = await sim.seedSimulationBlueprint(userId, { seniorityLevel: sim.PROFILES[profile].seniorityLevel });
  const c = await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(headers(userId)).send({});
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const sid = c.body.data.sessionId;
  const s = await request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(headers(userId)).send({ consentGranted: true });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  return sid;
};

const submit = (userId, sid, key) =>
  request(app)
    .post(`/api/v1/interview-sessions/${sid}/turns`)
    .set(headers(userId))
    .send({ idempotencyKey: key, transcriptText: 'A reasonably detailed synthetic answer.', transcriptStatus: 'FINAL' });

const strategyOf = async (sid) => {
  const s = await InterviewSession.findOne({ sessionId: sid }).lean();
  const m = await SessionMemory.findOne({ sessionId: s._id }).lean();
  return { session: s, memory: m, strategy: m?.strategy || null };
};

/* ------------------------------------------------------------------ full simulations */

const results = {};
for (const profile of ['beginner', 'intermediate', 'advanced']) {
  test(`simulation (${profile}): complete interview finishes on time, no duplicates, every important competency assessed`, async () => {
    const r = await sim.runSimulation({ app, profile, userId: `sim_${profile}` });
    results[profile] = r;
    assert.equal(r.status, 'COMPLETED');
    assert.equal(r.terminationReason, 'COMPLETED', 'graceful finish, not a time-out');
    assert.equal(r.duplicates, 0);
    assert.equal(r.duplicateCoreQuestionTurns, 0);
    assert.ok(r.timeUsedSeconds <= r.totalDurationSeconds, `used ${r.timeUsedSeconds}s of ${r.totalDurationSeconds}s`);
    for (const c of sim.BLUEPRINT.competencies.filter((x) => x.priority === 'HIGH')) {
      assert.ok(r.competencies[c.competencyId].answers > 0, `${c.competencyId} was never assessed`);
    }
    // Difficulty never jumps by more than one level between turns.
    for (let i = 1; i < r.difficultyTrace.length; i += 1) {
      assert.ok(Math.abs(r.difficultyTrace[i] - r.difficultyTrace[i - 1]) <= 1, `jump at ${i}: ${r.difficultyTrace}`);
    }
    assert.ok(r.plannerBriefs > 0, 'the interviewer call received the strategy brief');
    assert.ok(r.strategy.version > 0);
    assert.ok(r.checkpoints.includes('HALF_TIME'));
    assert.ok(r.checkpoints.includes('STAGE_CHANGED'));
  });
}

test('simulations: difficulty tracks the candidate (beginner < intermediate <= advanced)', () => {
  const last = (p) => results[p].difficultyTrace.at(-1);
  assert.ok(results.beginner && results.intermediate && results.advanced, 'simulations ran');
  assert.ok(last('beginner') < last('intermediate'), `${last('beginner')} vs ${last('intermediate')}`);
  assert.ok(last('intermediate') <= last('advanced'));
  assert.ok(last('beginner') <= 2);
  assert.ok(last('advanced') >= 4);
});

test('simulations: the beginner got a targeted follow-up registered as a dynamic question M6 can evaluate', () => {
  const st = results.beginner.strategy;
  assert.ok(st.dynamicQuestions.length >= 1);
  const fu = st.dynamicQuestions[0];
  assert.match(fu.questionId, /#fu\d+$/);
  assert.ok(fu.parentQuestionId && fu.competencyId && fu.evaluationRubricId && fu.reasonCode);
});

/* ------------------------------------------------------------------ persistence & safety */

test('every AI turn records the strategy decision (reason code, allowed questions) without chain-of-thought', async () => {
  const userId = 'strat_explain';
  const sid = await startSession(userId);
  for (let i = 0; i < 3; i += 1) assert.equal((await submit(userId, sid, `${sid}-${i}`)).status, 200);
  const s = await InterviewSession.findOne({ sessionId: sid }).lean();
  const ai = await InterviewTurn.find({ sessionId: s._id, speaker: 'AI', turnNumber: { $gt: 1 } }).lean();
  assert.ok(ai.length >= 3);
  for (const t of ai) {
    const d = t.adaptiveDecision.strategy;
    assert.ok(d, 'strategy explanation stored');
    assert.ok(d.reasonCode && Array.isArray(d.allowedQuestionIds));
    assert.equal(d.reasoning, undefined);
  }
});

test('idempotent replay: resubmitting the same turn does not apply evidence twice', async () => {
  const userId = 'strat_idem';
  const sid = await startSession(userId);
  assert.equal((await submit(userId, sid, `${sid}-a`)).status, 200);
  const before = (await strategyOf(sid)).strategy;
  const replay = await submit(userId, sid, `${sid}-a`);
  assert.equal(replay.status, 200);
  const after = (await strategyOf(sid)).strategy;
  assert.equal(after.version, before.version);
  assert.deepEqual(after.objectives, before.objectives);
});

test('concurrent turns: evidence is applied exactly once per committed candidate turn', async () => {
  const userId = 'strat_conc';
  const sid = await startSession(userId);
  const rs = await Promise.all([submit(userId, sid, `${sid}-x`), submit(userId, sid, `${sid}-y`), submit(userId, sid, `${sid}-z`)]);
  assert.ok(rs.some((r) => r.status === 200));
  const { session, strategy } = await strategyOf(sid);
  const candidateTurns = await InterviewTurn.countDocuments({ sessionId: session._id, speaker: 'CANDIDATE' });
  const answers = strategy.objectives.reduce((n, o) => n + o.answerCount, 0);
  assert.equal(answers, candidateTurns);
});

test('legacy session without strategy state is recovered from its turns and continues', async () => {
  const userId = 'strat_legacy';
  const sid = await startSession(userId);
  for (let i = 0; i < 2; i += 1) assert.equal((await submit(userId, sid, `${sid}-${i}`)).status, 200);
  const { session } = await strategyOf(sid);
  await SessionMemory.updateOne({ sessionId: session._id }, { $set: { strategy: null } });
  assert.equal((await submit(userId, sid, `${sid}-2`)).status, 200);
  const { strategy } = await strategyOf(sid);
  assert.ok(strategy, 'strategy restored');
  assert.ok(strategy.checkpoints.some((c) => c.type === 'RECOVERED_FROM_TURNS'));
  const candidateTurns = await InterviewTurn.countDocuments({ sessionId: session._id, speaker: 'CANDIDATE' });
  assert.equal(strategy.objectives.reduce((n, o) => n + o.answerCount, 0), candidateTurns);
});

test('kill switch: INTERVIEW_STRATEGY_ENABLED=false keeps blueprint order and stores no strategy', async () => {
  env.INTERVIEW_STRATEGY_ENABLED = false;
  try {
    const userId = 'strat_off';
    const sid = await startSession(userId, 'advanced');
    for (let i = 0; i < 8; i += 1) {
      const s = await InterviewSession.findOne({ sessionId: sid }).lean();
      if (s.status !== 'IN_PROGRESS') break;
      assert.equal((await submit(userId, sid, `${sid}-${i}`)).status, 200);
    }
    const { session, strategy } = await strategyOf(sid);
    assert.equal(strategy, null);
    const blueprintOrder = sim.BLUEPRINT.questions.map((q) => q[0]);
    assert.deepEqual(session.askedQuestionIds, blueprintOrder.slice(0, session.askedQuestionIds.length));
  } finally {
    env.INTERVIEW_STRATEGY_ENABLED = true;
  }
});

test('checkpoint: the interviewer may pick an allowed alternative next question, never an invented one', async () => {
  const userId = 'strat_override';
  const picks = [];
  controller.setRuntimeService(
    createInterviewRuntimeService({
      llmProvider: {
        generateStructuredJson: async ({ userPrompt }) => {
          const m = userPrompt.match(/INTERVIEW STRATEGY[\s\S]*?\n(\{.*\})\n/);
          const brief = m ? JSON.parse(m[1]) : null;
          const alt = brief?.alternativeQuestionIds?.at(-1) || null;
          if (alt) picks.push(alt);
          return {
            data: {
              intent: 'ANSWER',
              answerUnderstanding: { summary: 's', coveredConcepts: ['core idea'], missingConcepts: [], incorrectConcepts: [], evidenceText: [], confidence: 0.9, answerQuality: 'STRONG' },
              decision: { action: 'MOVE_NEXT_QUESTION', followUpType: 'NONE', reason: 't', referencedClaimIds: [], difficultyAdjustment: 'SAME', targetQuestionId: alt || 'q_invented' },
              spokenResponse: 'Thanks.',
              memoryUpdates: { candidateClaims: [], topicsMentioned: [], observedSignals: [] },
            },
            provider: 'stub',
            model: 'stub',
          };
        },
      },
      ttsProvider: { synthesize: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/mpeg', provider: 'stub' }) },
    })
  );
  const intakeId = await sim.seedSimulationBlueprint(userId);
  const sid = (await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(headers(userId)).send({})).body.data.sessionId;
  await request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(headers(userId)).send({ consentGranted: true });
  for (let i = 0; i < 6; i += 1) assert.equal((await submit(userId, sid, `${sid}-${i}`)).status, 200);

  const s = await InterviewSession.findOne({ sessionId: sid }).lean();
  const ai = await InterviewTurn.find({ sessionId: s._id, speaker: 'AI', turnNumber: { $gt: 1 } }).sort({ turnNumber: 1 }).lean();
  const overridden = ai.filter((t) => t.adaptiveDecision?.strategy?.plannerOverride);
  assert.ok(picks.length > 0, 'a checkpoint offered alternatives');
  assert.ok(overridden.length > 0, 'an allowed alternative was honoured');
  for (const t of overridden) {
    assert.ok(t.adaptiveDecision.strategy.allowedQuestionIds.includes(t.adaptiveDecision.strategy.askedQuestionId));
  }
  // Without a checkpoint the engine's choice stands; an invented id is never asked.
  assert.ok(!s.askedQuestionIds.includes('q_invented'));
  assert.equal(new Set(s.askedQuestionIds).size, s.askedQuestionIds.length);
});

/* ------------------------------------------------------------------ route */

test('GET /strategy: owner sees competencies and progress only; others and anonymous are refused', async () => {
  const userId = 'strat_route';
  const sid = await startSession(userId);
  assert.equal((await submit(userId, sid, `${sid}-0`)).status, 200);
  const ok = await request(app).get(`/api/v1/interview-sessions/${sid}/strategy`).set(headers(userId));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.sessionId, sid);
  assert.ok(ok.body.data.strategy.objectives.length === 4);
  assert.doesNotMatch(JSON.stringify(ok.body), /importance|weight|coverage|difficulty|rubric|incorrect|ranking/i);

  const other = await request(app).get(`/api/v1/interview-sessions/${sid}/strategy`).set(headers('someone_else'));
  assert.equal(other.status, 403);
  const anon = await request(app).get(`/api/v1/interview-sessions/${sid}/strategy`);
  assert.equal(anon.status, 401);
});

/* ------------------------------------------------------------------ Redis working memory */

test('real Redis: strategy travels in working memory and matches MongoDB', { skip: REDIS_URL ? false : 'REDIS_TEST_URL not set (needs a real Redis)' }, async (t) => {
  const { RedisManager, setRedisManager } = require('../modules/candidate-memory/redis/redis-manager');
  const { createWorkingMemoryService, setWorkingMemoryService } = require('../modules/candidate-memory/working/working-memory.service');
  const candidateMemory = require('../modules/candidate-memory');
  const mgr = new RedisManager({ url: REDIS_URL, enabled: true, logger: { warn() {}, info() {} } });
  assert.equal(await mgr.connect(), true);
  setRedisManager(mgr);
  setWorkingMemoryService(createWorkingMemoryService({ redisManager: mgr }));
  t.after(async () => {
    setRedisManager(null);
    setWorkingMemoryService(null);
    await mgr.close();
  });

  const userId = 'strat_redis';
  const sid = await startSession(userId);
  for (let i = 0; i < 3; i += 1) assert.equal((await submit(userId, sid, `${sid}-${i}`)).status, 200);
  const { session, strategy } = await strategyOf(sid);
  const got = await candidateMemory.getWorkingMemory(session);
  assert.equal(got.source, 'redis');
  assert.equal(got.memory.strategy.version, strategy.version);
  assert.deepEqual(got.memory.strategy.objectives, strategy.objectives);
});
