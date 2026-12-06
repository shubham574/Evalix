/**
 * Gemini Live benchmark. SYNTHETIC DATA ONLY — never point this at real candidate data.
 *
 *   node scripts/benchmarks/gemini-live-benchmark.js            # offline: Evalix server-side overhead
 *   node scripts/benchmarks/gemini-live-benchmark.js --live     # + one real Gemini Live session (uses GEMINI_API_KEY, costs a few cents)
 *
 * Offline mode measures only OUR overhead (HTTP + auth + Mongo + M5 logic) with the Gemini
 * token call mocked, on an in-memory MongoDB. Live mode measures real provider latencies.
 */
process.env.NODE_ENV = 'test';
const { performance } = require('perf_hooks');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const RUNS = Number(process.env.BENCH_RUNS || 30);
const LIVE = process.argv.includes('--live');

const stats = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, p50: +pick(0.5).toFixed(1), p95: +pick(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1) };
};
const timed = async (fn) => {
  const t = performance.now();
  const r = await fn();
  return [performance.now() - t, r];
};

async function offline() {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  const app = require('../../app');
  const env = require('../../config/env');
  Object.assign(env, {
    GEMINI_LIVE_ENABLED: true,
    GEMINI_API_KEY: env.GEMINI_API_KEY || 'bench-key',
    GEMINI_LIVE_ALLOWED_USER_IDS: ['bench_user'],
    GEMINI_LIVE_TOKEN_RATE_MAX: 100000,
    GEMINI_LIVE_TOOL_RATE_MAX_PER_MINUTE: 100000,
  });
  const controller = require('../../modules/interview-orchestrator/interview-orchestrator.controller');
  const liveController = require('../../modules/interview-orchestrator/voice/gemini-live/gemini-live.controller');
  const { createInterviewRuntimeService } = require('../../modules/interview-orchestrator/runtime/interview-runtime.service');
  const { createGeminiLiveService } = require('../../modules/interview-orchestrator/voice/gemini-live/gemini-live.service');
  const seed = require('./synthetic-seed');

  const runtime = createInterviewRuntimeService({
    llmProvider: { generateStructuredJson: async () => ({ data: { action: 'MOVE_NEXT_QUESTION', spokenResponse: 'Next.' } }) },
    ttsProvider: { synthesize: async () => ({ buffer: Buffer.from(''), mimeType: 'audio/mpeg', provider: 'none' }) },
  });
  controller.setRuntimeService(runtime);
  liveController.setGeminiLiveService(
    createGeminiLiveService({ runtime, tokenClientFactory: () => ({ authTokens: { create: async () => ({ name: 'auth_tokens/mock' }) } }) })
  );
  const H = { 'x-test-user-id': 'bench_user', 'x-test-email': 'bench@example.test' };

  const newSession = async () => {
    const intakeId = await seed.seedSyntheticBlueprint('bench_user', 6);
    const c = await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(H).send({});
    const sid = c.body.data.sessionId;
    await request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(H).send({ consentGranted: true, voiceMode: 'GEMINI_LIVE' });
    return sid;
  };

  const results = { token: [], toolGetCurrent: [], toolAdvance: [], toolFollowUp: [], transcriptTurn: [] };
  for (let i = 0; i < RUNS; i += 1) {
    const sid = await newSession();
    const [tTok, tokRes] = await timed(() => request(app).post(`/api/v1/interview-sessions/${sid}/live-token`).set(H).send({ consentGranted: true }));
    if (tokRes.status !== 200) throw new Error(`token ${tokRes.status} ${JSON.stringify(tokRes.body)}`);
    results.token.push(tTok);
    const [tGet, getRes] = await timed(() => request(app).post(`/api/v1/interview-sessions/${sid}/live-tools`).set(H).send({ callId: `g${i}`, name: 'get_current_question', args: {} }));
    results.toolGetCurrent.push(tGet);
    const qid = getRes.body.data.activeQuestion.questionId;
    const [tTurn] = await timed(() => request(app).post(`/api/v1/interview-sessions/${sid}/live-turns`).set(H).send({ idempotencyKey: `t${i}`, speaker: 'CANDIDATE', text: 'A synthetic answer about event loops and queues.' }));
    results.transcriptTurn.push(tTurn);
    const [tFu] = await timed(() => request(app).post(`/api/v1/interview-sessions/${sid}/live-tools`).set(H).send({ callId: `f${i}`, name: 'request_follow_up', args: { questionId: qid, followUpText: 'Could you walk me through a concrete example of that?' } }));
    results.toolFollowUp.push(tFu);
    const [tAdv, advRes] = await timed(() => request(app).post(`/api/v1/interview-sessions/${sid}/live-tools`).set(H).send({ callId: `a${i}`, name: 'advance_question', args: { questionId: qid } }));
    if (!advRes.body.data?.approved) throw new Error(`advance not approved: ${JSON.stringify(advRes.body)}`);
    results.toolAdvance.push(tAdv);
  }
  await mongoose.disconnect();
  await replSet.stop();
  return Object.fromEntries(Object.entries(results).map(([k, v]) => [k, stats(v)]));
}

async function live() {
  const env = require('../../config/env');
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set');
  const { GoogleGenAI } = require('@google/genai');
  const { buildLiveConnectConfig, buildLiveSystemInstruction, LIVE_CONTROL_MESSAGES } = require('../../modules/interview-orchestrator/voice/gemini-live/gemini-live.config');

  const context = {
    interview: {
      interviewType: 'TECHNICAL', mode: 'REALISTIC_MOCK', targetRole: 'Backend Engineer', seniorityLevel: 'MID',
      totalDurationSeconds: 900, remainingSeconds: 900, currentStage: { title: 'Core Node.js' },
      followUpsUsed: 0, maxFollowUps: 1, currentQuestion: null,
    },
    candidate: { relevantSkills: ['Node.js', 'MongoDB'], relevantProjects: [], relevantExperience: ['Backend Engineer'] },
    memory: { conversationSummary: '', recentTurns: [], recentlyDiscussedConcepts: [] },
  };
  const connectConfig = buildLiveConnectConfig({ systemInstruction: buildLiveSystemInstruction(context) });
  const admin = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY, httpOptions: { apiVersion: env.GEMINI_LIVE_API_VERSION } });
  const mint = async () => {
    const now = Date.now();
    const [ms, tok] = await timed(() =>
      admin.authTokens.create({
        config: {
          uses: 1,
          expireTime: new Date(now + 30 * 60e3).toISOString(),
          newSessionExpireTime: new Date(now + 60e3).toISOString(),
          liveConnectConstraints: { model: env.GEMINI_LIVE_MODEL, config: connectConfig },
          lockAdditionalFields: [],
        },
      })
    );
    return [ms, tok.name];
  };

  const out = { model: env.GEMINI_LIVE_MODEL, apiVersion: env.GEMINI_LIVE_API_VERSION };
  const [mintMs, token] = await mint();
  out.tokenMintMs = +mintMs.toFixed(0);

  const openSession = (tok, extraConfig = {}) =>
    new Promise((resolve, reject) => {
      const ai = new GoogleGenAI({ apiKey: tok, httpOptions: { apiVersion: env.GEMINI_LIVE_API_VERSION } });
      const t0 = performance.now();
      const ev = { t0, messages: [], handle: null, closed: null };
      let session;
      const timer = setTimeout(() => reject(new Error('setup timeout')), 20000);
      ai.live
        .connect({
          model: env.GEMINI_LIVE_MODEL,
          config: { responseModalities: ['AUDIO'], ...extraConfig },
          callbacks: {
            onmessage: (m) => {
              ev.messages.push([performance.now() - t0, m]);
              if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) ev.handle = m.sessionResumptionUpdate.newHandle;
              if (m.setupComplete) {
                clearTimeout(timer);
                ev.setupMs = performance.now() - t0;
                if (session) resolve({ session, ev });
              }
              ev.onmessage?.(m);
            },
            onerror: (e) => ev.onerror?.(e),
            onclose: (e) => {
              ev.closed = { code: e?.code, reason: e?.reason };
              clearTimeout(timer);
              if (ev.setupMs == null) reject(new Error(`closed before setup: ${e?.code} ${e?.reason}`));
            },
          },
        })
        .then((s) => {
          session = s;
          if (ev.setupMs != null) resolve({ session, ev });
        })
        .catch(reject);
    });

  const { session, ev } = await openSession(token);
  out.connectToSetupMs = +ev.setupMs.toFixed(0);

  // START control message → measure first audio and tool round-trip with synthetic tool results.
  const firstQuestion = { questionId: 'q_bench_1', questionText: 'How does the Node.js event loop handle microtasks?', competency: 'Node.js', stage: 'Core Node.js', questionType: 'TECHNICAL' };
  const done = new Promise((resolve) => {
    let tSent;
    let firstAudio = null;
    let toolAt = null;
    let audioAfterTool = null;
    let bytes = 0;
    const tools = [];
    ev.onmessage = (m) => {
      const now = performance.now();
      if (m.toolCall?.functionCalls) {
        for (const fc of m.toolCall.functionCalls) {
          toolAt = toolAt ?? now - tSent;
          tools.push(fc.name);
          const response =
            fc.name === 'advance_question'
              ? { approved: true, interviewComplete: false, nextQuestion: firstQuestion, guidance: 'Ask this question.' }
              : { approved: true, activeQuestion: firstQuestion };
          session.sendToolResponse({ functionResponses: [{ id: fc.id, name: fc.name, response }] });
          ev.toolRespondedAt = now;
        }
      }
      for (const p of m.serverContent?.modelTurn?.parts || []) {
        if (p.inlineData?.data) {
          bytes += Buffer.from(p.inlineData.data, 'base64').length;
          if (firstAudio == null) firstAudio = now - tSent;
          if (ev.toolRespondedAt && audioAfterTool == null && now > ev.toolRespondedAt) audioAfterTool = now - ev.toolRespondedAt;
        }
      }
      if (m.serverContent?.turnComplete && firstAudio != null) {
        resolve({ firstAudioMs: firstAudio, firstToolCallMs: toolAt, toolResponseToAudioMs: audioAfterTool, toolsCalled: tools, audioSeconds: +(bytes / 2 / 24000).toFixed(2) });
      }
    };
    tSent = performance.now();
    session.sendClientContent({ turns: [{ role: 'user', parts: [{ text: LIVE_CONTROL_MESSAGES.START }] }], turnComplete: true });
    setTimeout(() => resolve({ timeout: true, toolsCalled: tools, firstAudioMs: firstAudio }), 30000);
  });
  Object.assign(out, await done);
  out.resumptionHandleReceived = Boolean(ev.handle);
  session.close();

  // Resumption with a fresh constrained token (sessionResumption is locked to {} in the token).
  if (ev.handle) {
    const [, token2] = await mint();
    try {
      const { session: s2, ev: ev2 } = await openSession(token2, { sessionResumption: { handle: ev.handle } });
      out.resumeWithHandle = { accepted: true, setupMs: +ev2.setupMs.toFixed(0) };
      s2.close();
    } catch (err) {
      out.resumeWithHandle = { accepted: false, error: String(err.message).slice(0, 200) };
    }
  }
  return out;
}

(async () => {
  const report = { runs: RUNS, offline: await offline() };
  if (LIVE) {
    try {
      report.live = await live();
    } catch (err) {
      report.live = { error: String(err?.message || err).slice(0, 300) };
    }
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
