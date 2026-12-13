/**
 * Candidate Intelligence Model benchmark. SYNTHETIC DATA ONLY — never point at real candidates.
 *
 *   REDIS_TEST_URL=redis://:pw@127.0.0.1:6379 node scripts/benchmarks/cim-benchmark.js [--live]
 *
 * Measures (in-memory MongoDB replica set on this machine; LLM/TTS stubbed unless --live):
 *   1. working-memory read: Redis hit vs MongoDB SessionMemory read; Redis write (Lua, versioned)
 *   2. full HTTP turn latency with Redis working memory OFF vs ON (same stubbed planner)
 *   3. long-term retrieval latency + characters/tokens added, at a heavy memory size
 *   4. consolidation queue delay (request -> claim) with the wake hint vs poll-only
 *   5. --live: one real extraction call on a synthetic 12-turn transcript (latency, tokens,
 *      proposed vs kept items). Costs well under a cent.
 * Output: JSON on stdout.
 */
process.env.NODE_ENV = 'test';
const { performance } = require('perf_hooks');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const RUNS = Number(process.env.BENCH_RUNS || 40);
const LIVE = process.argv.includes('--live');
const REDIS_URL = process.env.REDIS_TEST_URL;

const stats = (arr) => {
  if (!arr.length) return { n: 0 };
  const s = [...arr].sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, p50: +pick(0.5).toFixed(2), p95: +pick(0.95).toFixed(2), max: +s[s.length - 1].toFixed(2) };
};
const timed = async (fn) => {
  const t = performance.now();
  const r = await fn();
  return [performance.now() - t, r];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const main = async () => {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  const env = require('../../config/env');
  env.INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX = 1e6;
  env.CANDIDATE_MEMORY_MIDSESSION_BATCH_ANSWERS = 0;
  const { RedisManager, setRedisManager } = require('../../modules/candidate-memory/redis/redis-manager');
  const wm = require('../../modules/candidate-memory/working/working-memory.service');
  const app = require('../../app');
  const controller = require('../../modules/interview-orchestrator/interview-orchestrator.controller');
  const { createInterviewRuntimeService } = require('../../modules/interview-orchestrator/runtime/interview-runtime.service');
  const InterviewSession = require('../../modules/interview-orchestrator/session/interviewSession.model');
  const SessionMemory = require('../../modules/interview-orchestrator/memory/sessionMemory.model');
  const seed = require('./synthetic-seed');
  const out = { runs: RUNS, environment: { mongo: 'mongodb-memory-server replica set (local)', redis: REDIS_URL ? 'local Redis (WSL)' : 'not configured' } };

  const llm = {
    generateStructuredJson: async () => ({
      data: {
        intent: 'ANSWER',
        answerUnderstanding: { summary: 'ok', coveredConcepts: ['queue'], missingConcepts: ['retries'], incorrectConcepts: [], evidenceText: [], confidence: 0.8, answerQuality: 'ADEQUATE' },
        decision: { action: 'ASK_FOLLOW_UP', followUpType: 'DEEP_DIVE', reason: 'b', referencedClaimIds: [], difficultyAdjustment: 'SAME' },
        spokenResponse: 'How would you handle retries?',
        memoryUpdates: { candidateClaims: [], topicsMentioned: [], observedSignals: [] },
      },
      provider: 'stub',
      model: 'stub',
    }),
  };
  const tts = { synthesize: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/mpeg', provider: 'stub' }) };
  controller.setRuntimeService(createInterviewRuntimeService({ llmProvider: llm, ttsProvider: tts }));

  const H = { 'x-test-user-id': 'bench_cim', 'x-test-email': 'bench@example.test' };
  const newSession = async () => {
    const intakeId = await seed.seedSyntheticBlueprint('bench_cim', 200);
    const c = await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(H).send({});
    const sid = c.body.data.sessionId;
    await request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(H).send({ consentGranted: true });
    return sid;
  };
  const turnBench = async (label) => {
    const sid = await newSession();
    const lat = [];
    for (let i = 0; i < RUNS; i += 1) {
      const [ms, r] = await timed(() =>
        request(app).post(`/api/v1/interview-sessions/${sid}/turns`).set(H).send({ idempotencyKey: `${label}-${i}`, transcriptText: 'I would put the work on a queue and process it in a worker with retries.', transcriptStatus: 'FINAL' })
      );
      if (r.status !== 200) throw new Error(`turn failed ${r.status} ${JSON.stringify(r.body)}`);
      lat.push(ms);
      await sleep(5); // let the post-commit Redis publish land, as between real turns
    }
    return { sid, lat };
  };

  // ---- 2a. turns with Redis OFF (MongoDB only, the pre-CIM path)
  wm.setWorkingMemoryService(wm.createWorkingMemoryService({ redisManager: new RedisManager({ enabled: false }) }));
  await turnBench('warmup');
  const off = await turnBench('off');
  out.turnLatencyRedisOff = stats(off.lat);

  if (REDIS_URL) {
    const mgr = new RedisManager({ url: REDIS_URL, enabled: true, logger: { warn() {}, info() {} } });
    await mgr.connect();
    setRedisManager(mgr);
    const svc = wm.createWorkingMemoryService({ redisManager: mgr });
    wm.setWorkingMemoryService(svc);

    // ---- 2b. turns with Redis ON
    const on = await turnBench('on');
    out.turnLatencyRedisOn = stats(on.lat);
    out.redisHitRateDuringTurns = +(svc.stats.hits / Math.max(1, svc.stats.hits + svc.stats.misses + svc.stats.stale)).toFixed(3);

    // ---- 1. raw working-memory read/write
    const session = await InterviewSession.findOne({ sessionId: on.sid }).lean();
    const memory = await SessionMemory.findOne({ sessionId: session._id }).lean();
    await svc.publish({ session, memory });
    const redisRead = [];
    const mongoRead = [];
    const redisWrite = [];
    for (let i = 0; i < RUNS * 5; i += 1) {
      redisRead.push((await timed(() => svc.get(session)))[0]);
      mongoRead.push((await timed(() => SessionMemory.findOne({ sessionId: session._id }).lean()))[0]);
      redisWrite.push((await timed(() => svc.publish({ session, memory })))[0]);
    }
    out.workingMemory = {
      redisRead: stats(redisRead),
      mongoSessionMemoryRead: stats(mongoRead),
      redisWriteLua: stats(redisWrite),
      snapshotBytes: Buffer.byteLength(JSON.stringify(wm.projectWorkingMemory({ session, memory }))),
      note: 'local Mongo is in-process; against Atlas over the network the Mongo read is typically several ms',
    };
    await mgr.close();
  }

  // ---- 3. retrieval at heavy memory size
  const { CandidateFact } = require('../../modules/candidate-memory/models/candidateFact.model');
  const { CandidateEpisode } = require('../../modules/candidate-memory/models/candidateEpisode.model');
  const { CandidateProcedure } = require('../../modules/candidate-memory/models/candidateProcedure.model');
  const { retrieveCandidateMemory } = require('../../modules/candidate-memory/retrieval/candidate-memory-retriever.service');
  const topics = ['Node.js', 'MongoDB', 'Redis', 'JWT', 'Kafka', 'React', 'Docker', 'Kubernetes', 'GraphQL', 'Postgres', 'Caching', 'Queues', 'Testing', 'CI/CD', 'System design'];
  const u = 'bench_heavy';
  const now = Date.now();
  const sess = new mongoose.Types.ObjectId();
  await CandidateFact.insertMany(
    Array.from({ length: 400 }, (_, i) => ({
      userId: u, factKey: `SKILL:t${i}`, factType: 'SKILL', subject: `${topics[i % topics.length]} topic ${i}`, statement: 'Synthetic statement about the topic.',
      status: ['DEMONSTRATED', 'EXPERIENCE_DESCRIBED', 'CANDIDATE_CONFIRMED', 'PARTIALLY_DEMONSTRATED'][i % 4], confidence: 0.6,
      competencies: [i % 2 ? 'Backend APIs' : 'Data Stores'], evidence: [{ sourceType: 'INTERVIEW_TURN', sessionObjectId: sess, turnNumber: i, quote: 'synthetic quote' }],
      lastObservedAt: new Date(now - i * 3600e3), firstObservedAt: new Date(now - i * 3600e3),
    }))
  );
  await CandidateEpisode.insertMany(
    Array.from({ length: 150 }, (_, i) => ({
      userId: u, sessionObjectId: sess, episodeKey: `e${i}`, episodeType: 'PROJECT_EXPERIENCE', title: `Built a ${topics[i % topics.length]} service ${i}`,
      summary: 'The candidate described a synthetic project in some detail across several turns.', context: { technologies: [topics[i % topics.length]] },
      evidenceTurnNumbers: [i + 1], importance: (i % 5) + 1, confidence: 0.6, occurredAt: new Date(now - i * 86400e3),
    }))
  );
  await CandidateProcedure.insertMany(
    Array.from({ length: 40 }, (_, i) => ({
      userId: u, procedureKey: `p${i}`, procedureName: `${topics[i % topics.length]} debugging ${i}`, domain: 'debugging', task: `debug ${topics[i % topics.length]}`,
      steps: [{ order: 1, action: 'check logs', evidenceTurnNumber: 1 }, { order: 2, action: 'reproduce', evidenceTurnNumber: 1 }],
      verificationStatus: 'DESCRIBED', confidence: 0.5, lastObservedAt: new Date(now - i * 86400e3),
    }))
  );
  await Promise.all([CandidateFact.createIndexes(), CandidateEpisode.createIndexes(), CandidateProcedure.createIndexes()]);
  const blueprint = { targetRole: 'Backend Engineer', competencies: [{ name: 'Node.js APIs and JWT auth' }, { name: 'MongoDB and Redis data stores' }] };
  const retrievalMs = [];
  let last;
  for (let i = 0; i < RUNS; i += 1) {
    const [ms, r] = await timed(() => retrieveCandidateMemory({ userId: u, blueprint, targetRole: 'Backend Engineer' }));
    retrievalMs.push(ms);
    last = r;
  }
  out.retrieval = {
    memorySize: { facts: 400, episodes: 150, procedures: 40 },
    latency: stats(retrievalMs),
    selected: last.stats.selected,
    contextChars: last.stats.chars,
    approxPromptTokensAdded: Math.round(last.stats.chars / 4),
    note: 'retrieval runs once at session creation, not per turn; the per-turn prompt carries the same bounded context',
  };

  // ---- 4. queue delay: request -> claim, wake hint vs 5 s poll
  const { MemoryConsolidationWorker } = require('../../modules/candidate-memory/jobs/memory-consolidation.worker');
  const { requestConsolidation } = require('../../modules/candidate-memory/consolidation/consolidation-trigger');
  const { MemoryConsolidationJob } = require('../../modules/candidate-memory/models/memoryConsolidationJob.model');
  const delays = [];
  const worker = new MemoryConsolidationWorker({ enabled: true, pollIntervalMs: 5000, extractor: { extract: async () => ({ facts: [], episodes: [], procedures: [], dropped: {} }) } });
  worker.start();
  await sleep(200);
  for (let i = 0; i < 10; i += 1) {
    const s = await InterviewSession.collection.insertOne({ sessionId: `bq_${i}`, userId: 'bench_q', status: 'COMPLETED', totalTurnCount: 0, createdAt: new Date(), updatedAt: new Date() });
    const t0 = performance.now();
    await requestConsolidation({ _id: s.insertedId, userId: 'bench_q' }, { reason: 'SESSION_ENDED' });
    for (;;) {
      const j = await MemoryConsolidationJob.findOne({ sessionObjectId: s.insertedId }).select('status').lean();
      if (j.status !== 'QUEUED') break;
      await sleep(2);
    }
    delays.push(performance.now() - t0);
  }
  await worker.stop();
  out.consolidationQueueDelay = { withWakeHint: stats(delays), pollOnlyWorstCaseMs: 5000 };

  // ---- 5. live extraction on a synthetic transcript
  if (LIVE) {
    const { createMemoryExtractor } = require('../../modules/candidate-memory/extraction/memory-extractor');
    const qa = [
      ['Tell me about a recent project.', 'I built an event booking API in Node.js with Express and MongoDB. I owned the authentication module and the booking workflow.'],
      ['How did authentication work?', 'Users log in and we sign a JWT with a 15 minute expiry. An Express middleware verifies the signature on every request, and refresh tokens are stored hashed in MongoDB and rotated on use.'],
      ['What happens if a refresh token is stolen?', 'Because we rotate, if an old refresh token is reused we detect it and revoke the whole token family. I have not implemented device binding though.'],
      ['How do you debug a production issue?', 'First I look at the logs and the error rate dashboard, then I try to reproduce it locally with the same input, then I write a failing test, fix it, and deploy behind a feature flag.'],
      ['Have you used Kubernetes?', 'No, honestly I have not used Kubernetes. We deploy on Render with Docker.'],
      ['How would you speed up a slow query?', 'I would run explain, check whether it does a collection scan, and add a compound index matching the filter and sort, for example userId then createdAt.'],
    ];
    const turns = qa.flatMap(([q, a], i) => [
      { turnNumber: i * 2 + 1, speaker: 'AI', text: q },
      { turnNumber: i * 2 + 2, speaker: 'CANDIDATE', text: a, turnId: new mongoose.Types.ObjectId(), answersQuestion: q },
    ]);
    const ex = createMemoryExtractor();
    const r = await ex.extract({
      requestId: 'bench_cim_live',
      targetRole: 'Backend Engineer',
      competencies: [{ competencyId: 'c1', name: 'API authentication' }, { competencyId: 'c2', name: 'Debugging' }, { competencyId: 'c3', name: 'Databases' }],
      existingEpisodes: [],
      turns,
    });
    out.liveExtraction = {
      model: r.model,
      latencyMs: Math.round(r.latencyMs),
      usage: r.usage,
      proposed: r.proposed,
      kept: { episodes: r.episodes.length, facts: r.facts.length, procedures: r.procedures.length },
      dropped: r.dropped,
      invalidItems: r.invalidItems,
      sample: {
        facts: r.facts.slice(0, 8).map((f) => `${f.factType}:${f.subject}=${f.status}`),
        procedures: r.procedures.map((p) => `${p.procedureName} (${p.steps.length} steps)`),
        episodes: r.episodes.map((e) => e.title),
      },
    };
  }

  console.log(JSON.stringify(out, null, 2));
  await mongoose.disconnect();
  await replSet.stop();
  process.exit(0);
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
