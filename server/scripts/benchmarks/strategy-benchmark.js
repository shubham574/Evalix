/**
 * Interview Strategy Engine benchmark. SYNTHETIC DATA ONLY, local machine, in-memory MongoDB
 * replica set, stub LLM / TTS (so the numbers are the engine + M5 pipeline overhead, NOT
 * real interview latency, which is dominated by the LLM and TTS calls).
 *
 *   node scripts/benchmarks/strategy-benchmark.js [--iterations=2000] [--turns=3]
 *
 * Optional: REDIS_TEST_URL=redis://:pw@127.0.0.1:6379 adds Redis working-memory numbers.
 * Prints JSON; docs/performance/INTERVIEW_STRATEGY_BENCHMARK.md records a run.
 */
process.env.NODE_ENV = 'test';
const { performance } = require('perf_hooks');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const arg = (name, def) => {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`));
  return m ? Number(m.split('=')[1]) : def;
};
const ITER = arg('iterations', 2000);
const REPEATS = arg('turns', 3);

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 1000) / 1000;
};
const summary = (xs) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99), max: pct(xs, 100) });
const timeIt = (fn, n = ITER) => {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const t = performance.now();
    fn(i);
    out.push(performance.now() - t);
  }
  return summary(out);
};

const micro = () => {
  const strategy = require('../../modules/interview-strategy/strategy.service');
  const { selectQuestionInStage } = require('../../modules/interview-strategy/question-selector');
  const tracker = require('../../modules/interview-strategy/competency-tracker');
  const difficulty = require('../../modules/interview-strategy/difficulty-adapter');
  const { BLUEPRINT } = require('./strategy-simulation');
  const bp = {
    seniorityLevel: 'MID',
    totalDurationSeconds: 1800,
    competencies: BLUEPRINT.competencies,
    stages: BLUEPRINT.stages,
    questionPlan: BLUEPRINT.questions.map(([questionId, stageId, comp, d, priority, secs]) => ({
      questionId, stageId, competencyIds: [comp], difficulty: d, priority, expectedResponseSeconds: secs, thinkingAllowanceSeconds: 15,
      followUpPolicy: { maxFollowUps: 2, followUpBudgetSeconds: 90 }, evaluationRubricId: `rub_${questionId}`,
    })),
  };
  const session = { sessionId: 'bench', practiceMode: 'REALISTIC_MOCK', askedQuestionIds: ['q_f1'], completedQuestionIds: [], skippedQuestionIds: [], stageProgress: BLUEPRINT.stages.map((s) => ({ stageId: s.stageId })), currentStageId: 'stg_prac', currentStageIndex: 1, totalTurnCount: 5 };
  const snap = { remainingSessionSeconds: 1200, remainingStageSeconds: 600, activeDurationSeconds: 600, totalDurationSeconds: 1800, timeMode: 'NORMAL' };
  const state0 = strategy.initializeStrategy({ session, blueprint: bp });
  const au = { coveredConcepts: ['jwt', 'refresh token'], missingConcepts: ['revocation'], incorrectConcepts: [], confidence: 0.85, answerQuality: 'ADEQUATE' };
  let state = state0;
  for (let i = 0; i < 6; i += 1) state = strategy.applyStrategyEvent(state, { kind: 'EVIDENCE', turnNumber: 2 * i + 2, competencyId: 'comp_api', questionId: 'q_a1', intent: 'ANSWER', answerUnderstanding: au, transcriptStatus: 'FINAL', source: 'PLANNER' });
  const stateBytes = Buffer.byteLength(JSON.stringify(state));
  return {
    initializeStrategy: timeIt(() => strategy.initializeStrategy({ session, blueprint: bp })),
    competencyTracking: timeIt((i) => tracker.applyAnswerEvidence(state.objectives[1], { turnNumber: i, intent: 'ANSWER', answerUnderstanding: au, transcriptStatus: 'FINAL', source: 'PLANNER' })),
    difficultyAdaptation: timeIt(() => difficulty.adaptLevel({ level: 3, window: [1], answersSinceChange: 2 }, { quality: 'STRONG', rated: true }, { minimumLevel: 1, maximumLevel: 5 })),
    questionRanking: timeIt(() => selectQuestionInStage({ session, blueprint: bp, state, timeSnapshot: snap, stageId: 'stg_prac' })),
    planTurn: timeIt(() => strategy.planTurn({ session, blueprint: bp, state, timeSnapshot: snap, currentQuestion: bp.questionPlan[4], followUpPolicy: { maxFollowUps: 2 } })),
    applyEvidenceEvent: timeIt((i) => strategy.applyStrategyEvent(state, { kind: 'EVIDENCE', key: `b${i}`, turnNumber: 99, competencyId: 'comp_api', questionId: 'q_a1', intent: 'ANSWER', answerUnderstanding: au, transcriptStatus: 'FINAL', source: 'PLANNER' })),
    stateSizeBytesAfter6Answers: stateBytes,
  };
};

(async () => {
  const out = { generatedAt: new Date().toISOString(), node: process.version, platform: `${process.platform} ${process.arch}`, iterations: ITER, notes: [] };
  out.micro = micro();

  const rs = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(rs.getUri());
  const env = require('../../config/env');
  env.INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX = 1e6;
  const app = require('../../app');

  // Measure the HTTP turn round trip directly (supertest), engine off vs on, same interview.
  const request = require('supertest');
  const sim = require('./strategy-simulation');
  const controller = require('../../modules/interview-orchestrator/interview-orchestrator.controller');
  const { createInterviewRuntimeService } = require('../../modules/interview-orchestrator/runtime/interview-runtime.service');
  const InterviewSession = require('../../modules/interview-orchestrator/session/interviewSession.model');
  const measure = async (enabled, label) => {
    env.INTERVIEW_STRATEGY_ENABLED = enabled;
    const lat = [];
    for (let r = 0; r < REPEATS; r += 1) {
      controller.setRuntimeService(createInterviewRuntimeService({ llmProvider: sim.createProfilePlanner('intermediate', { briefs: 0 }), ttsProvider: { synthesize: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/mpeg', provider: 'stub' }) } }));
      const userId = `bench_${label}_${r}`;
      const H = { 'x-test-user-id': userId, 'x-test-email': `${userId}@example.test` };
      const intakeId = await sim.seedSimulationBlueprint(userId);
      const sid = (await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(H).send({})).body.data.sessionId;
      await request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(H).send({ consentGranted: true });
      for (let i = 0; i < 40; i += 1) {
        const s = await InterviewSession.findOne({ sessionId: sid }).lean();
        if (s.status !== 'IN_PROGRESS') break;
        await InterviewSession.updateOne({ _id: s._id }, { $inc: { activeDurationSeconds: 140 } });
        const t = performance.now();
        const res = await request(app).post(`/api/v1/interview-sessions/${sid}/turns`).set(H).send({ idempotencyKey: `${sid}-${i}`, transcriptText: 'Synthetic answer.', transcriptStatus: 'FINAL' });
        lat.push(performance.now() - t);
        if (res.status !== 200) throw new Error(`turn failed ${res.status}`);
      }
    }
    return summary(lat);
  };
  // Warm-up (JIT, indexes, model compilation) then alternate to reduce drift.
  await measure(true, 'warm');
  out.turnHttpMs = { strategyOff: await measure(false, 'off1'), strategyOn: await measure(true, 'on1') };
  out.turnHttpMsRepeat = { strategyOff: await measure(false, 'off2'), strategyOn: await measure(true, 'on2') };

  if (process.env.REDIS_TEST_URL) {
    const { RedisManager, setRedisManager } = require('../../modules/candidate-memory/redis/redis-manager');
    const { createWorkingMemoryService, setWorkingMemoryService } = require('../../modules/candidate-memory/working/working-memory.service');
    const mgr = new RedisManager({ url: process.env.REDIS_TEST_URL, enabled: true, logger: { warn() {}, info() {} } });
    await mgr.connect();
    setRedisManager(mgr);
    setWorkingMemoryService(createWorkingMemoryService({ redisManager: mgr }));
    out.turnHttpMsWithRedis = { strategyOff: await measure(false, 'roff'), strategyOn: await measure(true, 'ron') };
    await mgr.close();
  } else {
    out.notes.push('REDIS_TEST_URL not set: Redis working-memory latency not measured in this run.');
  }
  out.notes.push('First-audio / time-to-first-token latency is not measurable offline (stub LLM and TTS); the engine adds no LLM call and no network hop, so its effect on it is the server-side overhead above.');

  console.log(JSON.stringify(out, null, 2));
  await mongoose.disconnect();
  await rs.stop();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
