/**
 * M5 legacy turn-pipeline benchmark. SYNTHETIC DATA ONLY — never point this at real candidate data.
 *
 *   node scripts/benchmarks/turn-pipeline-benchmark.js
 *       offline: Evalix server overhead per turn (HTTP + auth + Mongo + context + policy +
 *       memory), with the LLM and TTS stubbed at 0 ms, on an in-memory MongoDB replica set.
 *
 *   node scripts/benchmarks/turn-pipeline-benchmark.js --live
 *       + real interviewer-planner latency (GEMINI_API_KEY, INTERVIEW_ORCHESTRATOR_MODEL /
 *       AI_EXTRACTION_MODEL) over BENCH_LIVE_TURNS synthetic answers, and real ElevenLabs
 *       TTS latency for short replies when ELEVENLABS_API_KEY is set. Costs a few cents.
 *
 * Output: JSON on stdout. Per-stage timers come from the runtime's own metrics
 * (interview.turn.context / decision / tts / total) so they match production instrumentation.
 */
process.env.NODE_ENV = 'test';
const { performance } = require('perf_hooks');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const RUNS = Number(process.env.BENCH_RUNS || 30);
const LIVE_TURNS = Number(process.env.BENCH_LIVE_TURNS || 6);
const LIVE_ONLY = process.argv.includes('--live-only');
const LIVE = LIVE_ONLY || process.argv.includes('--live');

const stats = (arr) => {
  if (!arr.length) return { n: 0 };
  const s = [...arr].sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, p50: +pick(0.5).toFixed(1), p95: +pick(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1) };
};
const timed = async (fn) => {
  const t = performance.now();
  const r = await fn();
  return [performance.now() - t, r];
};

const SYNTHETIC_ANSWERS = [
  'I would use a queue so the API returns quickly and a worker processes the job, with retries and a dead letter queue for failures.',
  'We generate a JWT after login, send it in the Authorization header, and middleware verifies the signature and expiry on every request.',
  "I haven't worked with Kafka, but I have used RabbitMQ with durable queues and manual acks for order processing.",
  'Can you explain what you mean by horizontal scaling here?',
  'Indexes speed up reads because the database can walk a B-tree instead of scanning every document, but they slow down writes.',
  'useEffect runs after render; I would put the subscription in it and return a cleanup function to unsubscribe.',
];

const stubPlan = (i) => ({
  intent: 'ANSWER',
  answerUnderstanding: { summary: 'Synthetic answer.', coveredConcepts: ['queues'], missingConcepts: [], incorrectConcepts: [], evidenceText: [], confidence: 0.8, answerQuality: 'ADEQUATE' },
  decision: { action: i % 2 === 0 ? 'ASK_FOLLOW_UP' : 'MOVE_NEXT_QUESTION', followUpType: 'DEEP_DIVE', reason: 'bench', referencedClaimIds: [], difficultyAdjustment: 'SAME' },
  spokenResponse: i % 2 === 0 ? 'Good. How would you handle retries for that?' : 'Thanks. Synthetic technical question number 2?',
  memoryUpdates: { candidateClaims: [], topicsMentioned: ['queues'], observedSignals: [] },
});

async function withApp(llmProvider, ttsProvider, fn) {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  try {
    const env = require('../../config/env');
    env.INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX = 1e6; // the per-user limiter is not what we measure
    const app = require('../../app');
    const controller = require('../../modules/interview-orchestrator/interview-orchestrator.controller');
    const { createInterviewRuntimeService } = require('../../modules/interview-orchestrator/runtime/interview-runtime.service');
    const metrics = require('../../modules/common/observability/metrics');
    const seed = require('./synthetic-seed');
    controller.setRuntimeService(createInterviewRuntimeService({ llmProvider, ttsProvider }));
    const H = { 'x-test-user-id': 'bench_user', 'x-test-email': 'bench@example.test' };
    const newSession = async () => {
      const intakeId = await seed.seedSyntheticBlueprint('bench_user', 6);
      const [tCreate, c] = await timed(() => request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(H).send({}));
      if (c.status !== 201 && c.status !== 200) throw new Error(`create ${c.status} ${JSON.stringify(c.body)}`);
      const sid = c.body.data.sessionId;
      const [tStart, s] = await timed(() => request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(H).send({ consentGranted: true }));
      if (s.status !== 200) throw new Error(`start ${s.status} ${JSON.stringify(s.body)}`);
      return { sid, tCreate, tStart };
    };
    const turn = (sid, key, text) =>
      timed(() => request(app).post(`/api/v1/interview-sessions/${sid}/turns`).set(H).send({ idempotencyKey: key, transcriptText: text, transcriptStatus: 'FINAL' }));
    metrics.resetMetrics();
    const out = await fn({ newSession, turn, metrics });
    return out;
  } finally {
    await mongoose.disconnect();
    await replSet.stop();
  }
}

async function offline() {
  let n = 0;
  const llm = { generateStructuredJson: async () => ({ data: stubPlan(n++), provider: 'stub', model: 'stub' }) };
  const tts = { synthesize: async () => ({ buffer: Buffer.from('x'.repeat(200)), mimeType: 'audio/mpeg', provider: 'stub' }) };
  return withApp(llm, tts, async ({ newSession, turn, metrics }) => {
    const create = [];
    const start = [];
    const turnHttp = [];
    for (let i = 0; i < RUNS; i += 1) {
      const { sid, tCreate, tStart } = await newSession();
      create.push(tCreate);
      start.push(tStart);
      for (let t = 0; t < 4; t += 1) {
        const [ms, res] = await turn(sid, `b${i}_${t}`, SYNTHETIC_ANSWERS[t]);
        if (res.status !== 200) throw new Error(`turn ${res.status} ${JSON.stringify(res.body)}`);
        turnHttp.push(ms);
      }
    }
    const m = Object.fromEntries(metrics.summariseAll().map((x) => [x.metric, x]));
    const pick = (name) => (m[name] ? { n: m[name].count, p50: m[name].p50, p95: m[name].p95, max: m[name].max } : null);
    return {
      mode: 'offline (LLM + TTS stubbed at 0 ms)',
      sessionCreateHttp: stats(create),
      sessionStartHttp: stats(start),
      turnHttpTotal: stats(turnHttp),
      stages: {
        context: pick('interview.turn.context'),
        decision: pick('interview.turn.decision'),
        tts: pick('interview.turn.tts'),
        totalInService: pick('interview.turn.total'),
      },
    };
  });
}

async function live() {
  const env = require('../../config/env');
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set');
  const { createInterviewerAgent } = require('../../modules/interview-orchestrator/conversation/interviewer.agent');
  const agent = createInterviewerAgent();
  const blueprint = {
    interviewType: 'TECHNICAL', targetRole: 'Backend Engineer', seniorityLevel: 'MID',
    competencies: [{ competencyId: 'comp_a', name: 'Backend fundamentals' }], evaluationRubrics: [],
  };
  const question = { questionId: 'q_1', competencyId: 'comp_a', questionText: 'How would you design a reliable background job system for sending emails?', expectedEvidence: ['queue', 'retries', 'idempotency', 'monitoring'] };
  const llm = [];
  const results = [];
  for (let i = 0; i < Math.min(LIVE_TURNS, SYNTHETIC_ANSWERS.length); i += 1) {
    const [ms, r] = await timed(() =>
      agent.planTurn({
        blueprint,
        session: { sessionId: 'bench', currentStageId: 'stg_1', currentFollowUpCount: 0, practiceMode: 'REALISTIC_MOCK', askedQuestionIds: ['q_1'], activePrompt: { text: question.questionText } },
        memory: null,
        currentStage: { stageId: 'stg_1', title: 'Core technical' },
        currentQuestion: question,
        nextQuestionCandidate: { questionId: 'q_2', questionText: 'How do database indexes work?' },
        nextStageCandidate: null,
        followUpPolicy: { maxFollowUps: 2, allowedProbeTypes: ['DEEP_DIVE', 'TRADE_OFF'] },
        timeSnapshot: { timeMode: 'NORMAL', remainingSessionSeconds: 1500, remainingStageSeconds: 600 },
        allowedActions: ['CLARIFY_OR_REPEAT', 'PAUSE_FOR_THINKING', 'ASK_FOLLOW_UP', 'MOVE_NEXT_QUESTION'],
        candidateTranscript: SYNTHETIC_ANSWERS[i],
        requestId: `bench_live_${i}`,
      })
    );
    llm.push(ms);
    results.push({ ok: r.ok, intent: r.plan?.intent, action: r.decision?.action, spoken: r.decision?.spokenResponse, tokens: r.llmMetadata?.usage, error: r.error });
  }
  let tts = null;
  if (env.ELEVENLABS_API_KEY) {
    const { createTtsAdapter } = require('../../modules/interview-orchestrator/voice/tts.adapter');
    const adapter = createTtsAdapter();
    const t = [];
    for (const r of results.slice(0, 3)) {
      if (!r.spoken) continue;
      const [ms] = await timed(() => adapter.synthesizeSpeech({ text: r.spoken }));
      t.push(ms);
    }
    tts = stats(t);
  }
  return {
    mode: 'live',
    model: env.INTERVIEW_ORCHESTRATOR_MODEL || env.AI_EXTRACTION_MODEL,
    thinkingLevel: env.INTERVIEW_ORCHESTRATOR_THINKING_LEVEL || 'model default',
    plannerLatency: stats(llm), ttsFullSynthesis: tts, samples: results };
}

(async () => {
  const out = { runs: RUNS };
  if (!LIVE_ONLY) out.offline = await offline();
  if (LIVE) out.live = await live();
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
