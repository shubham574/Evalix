/**
 * Gemini Live voice integration — server tests.
 *
 * Uses SYNTHETIC data only and a mocked token client: no real Gemini calls, no real candidate data.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';

const app = require('../app');
const env = require('../config/env');
const { CandidateProfile } = require('../modules/candidate/candidateProfile.model');
const { TargetJobProfile } = require('../modules/job-profile/targetJobProfile.model');
const { InterviewIntake } = require('../modules/intake/interviewIntake.model');
const { CandidateJobAnalysis } = require('../modules/candidate-intelligence/analysis/candidateJobAnalysis.model');
const { InterviewBlueprint } = require('../modules/interview-blueprint/models/interviewBlueprint.model');
const InterviewSession = require('../modules/interview-orchestrator/session/interviewSession.model');
const InterviewTurn = require('../modules/interview-orchestrator/turns/interviewTurn.model');
const InterviewEvent = require('../modules/interview-orchestrator/events/interviewEvent.model');
const SessionMemory = require('../modules/interview-orchestrator/memory/sessionMemory.model');
const controller = require('../modules/interview-orchestrator/interview-orchestrator.controller');
const liveController = require('../modules/interview-orchestrator/voice/gemini-live/gemini-live.controller');
const { createInterviewRuntimeService } = require('../modules/interview-orchestrator/runtime/interview-runtime.service');
const { createGeminiLiveService } = require('../modules/interview-orchestrator/voice/gemini-live/gemini-live.service');
const {
  buildLiveConnectConfig,
  buildLiveToolDeclarations,
} = require('../modules/interview-orchestrator/voice/gemini-live/gemini-live.config');
const { validateSessionForEvaluation } = require('../modules/interview-evaluation/assembly/transcript-validator');

const FAKE_PERMANENT_KEY = 'PERMANENT-KEY-MUST-NEVER-REACH-BROWSER';
const RUBRIC_SECRET = 'SECRET_RUBRIC_ANCHOR_DO_NOT_LEAK';
const USER_A = { 'x-test-user-id': 'user_live_a', 'x-test-email': 'live-a@example.test' };
const USER_B = { 'x-test-user-id': 'user_live_b', 'x-test-email': 'live-b@example.test' };
const USER_NOT_ALLOWED = { 'x-test-user-id': 'user_live_c', 'x-test-email': 'live-c@example.test' };

let replSet;
let tokenCalls = [];
let tokenShouldFail = false;
const savedEnv = {};

const fakeTokenClientFactory = () => ({
  authTokens: {
    create: async (params) => {
      tokenCalls.push(params);
      if (tokenShouldFail) throw new Error('simulated provider outage');
      return { name: `auth_tokens/fake_${tokenCalls.length}` };
    },
  },
});

const seedBlueprint = async (userId) => {
  const candidate = await CandidateProfile.create({
    userId,
    fullName: 'Synthetic Candidate',
    email: `${userId}@example.test`,
    currentJobTitle: 'Backend Engineer',
    totalExperienceMonths: 36,
    experienceLevel: 'MID',
  });
  const jobProfile = await TargetJobProfile.create({
    candidateProfileId: candidate._id,
    userId,
    targetRole: 'Backend Engineer',
    targetCompany: 'Example Co',
  });
  const intake = await InterviewIntake.create({
    userId,
    candidateProfileId: candidate._id,
    targetJobProfileId: jobProfile._id,
    resumeDocumentId: new mongoose.Types.ObjectId(),
    interviewPreferences: { interviewType: 'TECHNICAL', durationMinutes: 30, difficulty: 'ADAPTIVE' },
    status: 'READY_FOR_ANALYSIS',
    submittedAt: new Date(),
  });
  const analysis = await CandidateJobAnalysis.create({
    intakeId: intake._id,
    candidateProfileId: candidate._id,
    userId,
    targetJobProfileId: jobProfile._id,
    resumeExtractionId: new mongoose.Types.ObjectId(),
    jobDescriptionExtractionId: new mongoose.Types.ObjectId(),
    analysisVersion: 1,
    analysisStatus: 'READY_FOR_INTERVIEW_PLANNING',
  });
  await InterviewBlueprint.create({
    intakeId: intake._id,
    candidateProfileId: candidate._id,
    candidateAnalysisId: analysis._id,
    userId,
    blueprintVersion: 1,
    status: 'READY',
    isLockedForSession: false,
    interviewType: 'TECHNICAL',
    targetRole: 'Backend Engineer',
    seniorityLevel: 'MID',
    totalDurationSeconds: 1800,
    competencyPlan: [
      { competencyId: 'comp_node', name: 'Node.js & Async Architecture', weight: 0.6 },
      { competencyId: 'comp_db', name: 'MongoDB & Indexing', weight: 0.4 },
    ],
    stages: [
      { stageId: 'stg_1', stageType: 'CORE_TECHNICAL', stageName: 'Core Node.js', durationSeconds: 900, order: 1 },
      { stageId: 'stg_2', stageType: 'SYSTEM_DESIGN', stageName: 'Database Design', durationSeconds: 900, order: 2 },
    ],
    questionPlan: [
      {
        questionId: 'q_node_1',
        stageId: 'stg_1',
        consistencyClass: 'CORE_ASSESSMENT',
        competencyId: 'comp_node',
        questionText: 'How does the Node.js event loop handle microtasks vs macrotasks?',
        followUpPolicy: { maxFollowUps: 1, allowedProbeTypes: ['DEEP_DIVE', 'CLARIFICATION'] },
        order: 1,
      },
      {
        questionId: 'q_node_2',
        stageId: 'stg_1',
        consistencyClass: 'CORE_ASSESSMENT',
        competencyId: 'comp_node',
        questionText: 'How do you prevent event-loop blocking in CPU-intensive endpoints?',
        followUpPolicy: { maxFollowUps: 1, allowedProbeTypes: ['DEEP_DIVE'] },
        order: 2,
      },
      {
        questionId: 'q_db_1',
        stageId: 'stg_2',
        consistencyClass: 'CORE_ASSESSMENT',
        competencyId: 'comp_db',
        questionText: 'How do compound indexes improve MongoDB query performance?',
        followUpPolicy: { maxFollowUps: 1, allowedProbeTypes: ['DEEP_DIVE'] },
        order: 3,
      },
    ],
    evaluationRubrics: [{ competencyId: 'comp_node', privateAnchor: RUBRIC_SECRET }],
  });
  return { intake };
};

/**
 * Create + start a session. voiceMode GEMINI_LIVE skips server TTS for the opening.
 * The opening warm-up is marked done unless `keepWarmUp` is set, so tool tests start on a question.
 */
const createStartedSession = async (headers = USER_A, voiceMode = 'GEMINI_LIVE', { keepWarmUp = false } = {}) => {
  const { intake } = await seedBlueprint(headers['x-test-user-id']);
  const created = await request(app)
    .post(`/api/v1/interview-intakes/${intake._id}/interview-sessions`)
    .set(headers)
    .send({});
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  const sessionId = created.body.data.sessionId;
  const started = await request(app)
    .post(`/api/v1/interview-sessions/${sessionId}/start`)
    .set(headers)
    .send({ consentGranted: true, voiceMode });
  assert.strictEqual(started.status, 200, JSON.stringify(started.body));
  if (!keepWarmUp) {
    await InterviewSession.updateOne({ sessionId }, { $set: { 'liveVoice.warmUpCompletedAt': new Date() } });
  }
  return sessionId;
};

const issueToken = (sessionId, headers = USER_A, body = { consentGranted: true }) =>
  request(app).post(`/api/v1/interview-sessions/${sessionId}/live-token`).set(headers).send(body);

const callTool = (sessionId, callId, name, args = {}, headers = USER_A) =>
  request(app).post(`/api/v1/interview-sessions/${sessionId}/live-tools`).set(headers).send({ callId, name, args });

const postTurn = (sessionId, body, headers = USER_A) =>
  request(app).post(`/api/v1/interview-sessions/${sessionId}/live-turns`).set(headers).send(body);

const loadSession = (sessionId) => InterviewSession.findOne({ sessionId });

describe('Gemini Live voice integration', () => {
  before(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
    for (const k of ['GEMINI_LIVE_ENABLED', 'GEMINI_API_KEY', 'GEMINI_LIVE_ALLOWED_USER_IDS', 'INTERVIEW_VOICE_PROVIDER', 'GEMINI_LIVE_TOKEN_RATE_MAX']) {
      savedEnv[k] = env[k];
    }
  });

  after(async () => {
    Object.assign(env, savedEnv);
    controller.setRuntimeService(null);
    liveController.setGeminiLiveService(null);
    await mongoose.disconnect();
    if (replSet) await replSet.stop();
  });

  beforeEach(async () => {
    env.GEMINI_LIVE_ENABLED = true;
    env.GEMINI_API_KEY = FAKE_PERMANENT_KEY;
    env.GEMINI_LIVE_ALLOWED_USER_IDS = ['user_live_a', 'user_live_b', 'user_live_rl'];
    env.INTERVIEW_VOICE_PROVIDER = 'elevenlabs';
    env.GEMINI_LIVE_TOKEN_RATE_MAX = 1000;
    tokenCalls = [];
    tokenShouldFail = false;
    await Promise.all(
      [CandidateProfile, TargetJobProfile, InterviewIntake, CandidateJobAnalysis, InterviewBlueprint, InterviewSession, InterviewTurn, InterviewEvent, SessionMemory].map(
        (M) => M.deleteMany({})
      )
    );

    const fakeLlm = {
      generateStructuredJson: async () => ({
        provider: 'fake',
        model: 'fake',
        usage: { totalTokens: 1 },
        data: {
          action: 'MOVE_NEXT_QUESTION',
          followUpType: 'NONE',
          spokenResponse: 'Thanks. Next: How do you prevent event-loop blocking in CPU-intensive endpoints?',
          reasoning: 'move on',
          candidateClaims: [],
          topicsMentioned: [],
          observedSignals: [],
        },
      }),
    };
    const fakeTts = {
      synthesize: async ({ text }) => ({ buffer: Buffer.from(text), mimeType: 'audio/mpeg', provider: 'fake-tts', model: 'fake' }),
    };
    const runtime = createInterviewRuntimeService({ llmProvider: fakeLlm, ttsProvider: fakeTts });
    controller.setRuntimeService(runtime);
    liveController.setGeminiLiveService(createGeminiLiveService({ runtime, tokenClientFactory: fakeTokenClientFactory }));
  });

  // ------------------------------------------------------------------ configuration
  describe('session config', () => {
    it('locks AUDIO modality, transcription, compression, resumption and barge-in', () => {
      const cfg = buildLiveConnectConfig({ systemInstruction: 'x' });
      assert.deepStrictEqual(cfg.responseModalities, ['AUDIO']);
      assert.ok(cfg.inputAudioTranscription && cfg.outputAudioTranscription);
      assert.ok(cfg.contextWindowCompression?.slidingWindow);
      assert.ok(cfg.sessionResumption);
      assert.strictEqual(cfg.realtimeInputConfig.activityHandling, 'START_OF_ACTIVITY_INTERRUPTS');
      // Thinking pauses must not end the candidate's turn.
      const vad = cfg.realtimeInputConfig.automaticActivityDetection;
      assert.strictEqual(vad.endOfSpeechSensitivity, 'END_SENSITIVITY_LOW');
      assert.ok(vad.silenceDurationMs >= 800);
      const names = cfg.tools[0].functionDeclarations.map((d) => d.name).sort();
      assert.deepStrictEqual(names, [
        'advance_question',
        'begin_interview',
        'end_interview',
        'get_current_question',
        'pause_interview',
        'record_answer_insights',
        'repeat_question',
        'request_clarification',
        'request_follow_up',
      ]);
    });

    it('declares only record_answer_insights as NON_BLOCKING', () => {
      const nonBlocking = buildLiveToolDeclarations().filter((d) => d.behavior === 'NON_BLOCKING').map((d) => d.name);
      assert.deepStrictEqual(nonBlocking, ['record_answer_insights']);
    });
  });

  // ------------------------------------------------------------------ availability + token
  describe('voice-config and live-token', () => {
    it('reports availability per feature flag and allowlist', async () => {
      const sessionId = await createStartedSession();
      let res = await request(app).get(`/api/v1/interview-sessions/${sessionId}/voice-config`).set(USER_A);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.data.liveAvailable, true);
      assert.strictEqual(res.body.data.defaultProvider, 'LEGACY');

      env.GEMINI_LIVE_ENABLED = false;
      res = await request(app).get(`/api/v1/interview-sessions/${sessionId}/voice-config`).set(USER_A);
      assert.strictEqual(res.body.data.liveAvailable, false);
      assert.strictEqual(res.body.data.unavailableReason, 'LIVE_VOICE_DISABLED');
      const denied = await issueToken(sessionId);
      assert.strictEqual(denied.status, 403);
      assert.strictEqual(tokenCalls.length, 0);
    });

    it('denies users outside the allowlist when Live is not the default provider', async () => {
      const sessionId = await createStartedSession(USER_NOT_ALLOWED);
      const res = await issueToken(sessionId, USER_NOT_ALLOWED);
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.code, 'LIVE_VOICE_NOT_ENABLED_FOR_USER');
      env.INTERVIEW_VOICE_PROVIDER = 'gemini_live';
      const ok = await issueToken(sessionId, USER_NOT_ALLOWED);
      assert.strictEqual(ok.status, 200);
    });

    it('requires authentication, ownership and consent', async () => {
      const sessionId = await createStartedSession();
      const unauth = await request(app).post(`/api/v1/interview-sessions/${sessionId}/live-token`).send({ consentGranted: true });
      assert.strictEqual(unauth.status, 401);
      const other = await issueToken(sessionId, USER_B);
      assert.strictEqual(other.status, 403);
      const noConsent = await issueToken(sessionId, USER_A, {});
      assert.strictEqual(noConsent.status, 400);
      assert.strictEqual(noConsent.body.code, 'LIVE_CONSENT_REQUIRED');
      assert.strictEqual(tokenCalls.length, 0);
    });

    it('issues a single-use constrained token without leaking the API key, instruction or rubric', async () => {
      const sessionId = await createStartedSession();
      const res = await issueToken(sessionId);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.headers['cache-control'], 'no-store');
      const body = JSON.stringify(res.body);
      assert.ok(!body.includes(FAKE_PERMANENT_KEY), 'permanent key leaked');
      assert.ok(!body.includes(RUBRIC_SECRET), 'rubric leaked');
      assert.ok(!body.includes('systemInstruction'), 'system instruction leaked');
      assert.strictEqual(res.body.data.token, 'auth_tokens/fake_1');
      assert.strictEqual(res.body.data.apiVersion, env.GEMINI_LIVE_API_VERSION);
      assert.strictEqual(res.body.data.audio.inputSampleRate, 16000);
      assert.strictEqual(res.body.data.audio.outputSampleRate, 24000);
      assert.ok(res.body.data.controlMessage);

      assert.strictEqual(tokenCalls.length, 1);
      const cfg = tokenCalls[0].config;
      assert.strictEqual(cfg.uses, 1);
      assert.deepStrictEqual(cfg.lockAdditionalFields, []);
      assert.strictEqual(cfg.liveConnectConstraints.model, env.GEMINI_LIVE_MODEL);
      assert.ok(Date.parse(cfg.expireTime) > Date.now());
      assert.ok(Date.parse(cfg.newSessionExpireTime) <= Date.parse(cfg.expireTime));
      const instruction = JSON.stringify(cfg.liveConnectConstraints.config.systemInstruction);
      assert.ok(instruction.includes('q_node_1'), 'active question seeded into locked instruction');
      assert.ok(!instruction.includes('Synthetic Candidate'), 'candidate name must not be sent');
      assert.ok(!instruction.includes('@example.test'), 'candidate email must not be sent');

      const session = await loadSession(sessionId);
      assert.strictEqual(session.voiceProvider, 'GEMINI_LIVE');
      assert.strictEqual(session.liveVoice.tokensIssued, 1);
      assert.ok(session.liveVoice.consentAt);
      const evt = await InterviewEvent.findOne({ sessionId: session._id, eventType: 'LIVE_VOICE_TOKEN_ISSUED' }).lean();
      assert.ok(evt);
      assert.ok(!JSON.stringify(evt).includes('auth_tokens/'), 'token must not be stored');
    });

    it('returns 502 LIVE_TOKEN_FAILED when the provider fails', async () => {
      const sessionId = await createStartedSession();
      tokenShouldFail = true;
      const res = await issueToken(sessionId);
      assert.strictEqual(res.status, 502);
      assert.strictEqual(res.body.code, 'LIVE_TOKEN_FAILED');
      assert.ok(!JSON.stringify(res.body).includes('simulated provider outage'));
    });

    it('rate-limits token issuance per user', async () => {
      const headers = { 'x-test-user-id': 'user_live_rl', 'x-test-email': 'rl@example.test' };
      const sessionId = await createStartedSession(headers);
      env.GEMINI_LIVE_TOKEN_RATE_MAX = 2;
      assert.strictEqual((await issueToken(sessionId, headers)).status, 200);
      assert.strictEqual((await issueToken(sessionId, headers, { reconnect: true })).status, 200);
      const limited = await issueToken(sessionId, headers, { reconnect: true });
      assert.strictEqual(limited.status, 429);
      assert.strictEqual(limited.body.code, 'LIVE_TOKEN_RATE_LIMIT');
    });

    it('rejects Live once the legacy pipeline has processed a candidate turn', async () => {
      const sessionId = await createStartedSession(USER_A, 'LEGACY');
      const turn = await request(app)
        .post(`/api/v1/interview-sessions/${sessionId}/turns`)
        .set(USER_A)
        .send({ idempotencyKey: 'legacy-1', transcriptText: 'The event loop runs microtasks after each macrotask.', transcriptStatus: 'FINAL' });
      assert.strictEqual(turn.status, 200, JSON.stringify(turn.body));
      const res = await issueToken(sessionId);
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.body.code, 'VOICE_PROVIDER_CONFLICT');
    });
  });

  // ------------------------------------------------------------------ tools
  describe('live-tools', () => {
    let sessionId;
    beforeEach(async () => {
      sessionId = await createStartedSession();
      assert.strictEqual((await issueToken(sessionId)).status, 200);
    });

    it('rejects tools outside the allowlist and invalid arguments', async () => {
      const unknown = await callTool(sessionId, 'c1', 'drop_database', {});
      assert.strictEqual(unknown.status, 400);
      assert.strictEqual(unknown.body.code, 'LIVE_TOOL_NOT_ALLOWED');
      const bad = await callTool(sessionId, 'c2', 'request_follow_up', { questionId: 'q_node_1' });
      assert.strictEqual(bad.status, 400);
      assert.strictEqual(bad.body.code, 'LIVE_TOOL_INVALID_ARGS');
      const badEnd = await callTool(sessionId, 'c3', 'end_interview', { reason: 'BECAUSE' });
      assert.strictEqual(badEnd.status, 400);
      const badCallId = await callTool(sessionId, 'c 4/../x', 'get_current_question', {});
      assert.strictEqual(badCallId.status, 400);
      const other = await callTool(sessionId, 'c5', 'get_current_question', {}, USER_B);
      assert.strictEqual(other.status, 403);
    });

    it('get_current_question returns a candidate-safe view (no rubric)', async () => {
      const res = await callTool(sessionId, 'c1', 'get_current_question', {});
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.data.activeQuestion.questionId, 'q_node_1');
      const body = JSON.stringify(res.body);
      assert.ok(!body.includes(RUBRIC_SECRET));
      assert.ok(!body.includes('expectedEvidence'));
    });

    it('enforces the follow-up budget, staleness and idempotent replay through M5', async () => {
      const fu = await callTool(sessionId, 'fu1', 'request_follow_up', {
        questionId: 'q_node_1',
        followUpText: 'Where does process.nextTick fit relative to promise callbacks?',
        followUpType: 'DEEP_DIVE',
      });
      assert.strictEqual(fu.status, 200);
      assert.strictEqual(fu.body.data.approved, true, JSON.stringify(fu.body));
      assert.strictEqual(fu.body.data.followUpsRemaining, 0);

      const fu2 = await callTool(sessionId, 'fu2', 'request_follow_up', {
        questionId: 'q_node_1',
        followUpText: 'Can you describe what happens with setImmediate as well?',
      });
      assert.strictEqual(fu2.body.data.approved, false, 'second follow-up must exceed maxFollowUps=1');

      const adv = await callTool(sessionId, 'adv1', 'advance_question', { questionId: 'q_node_1' });
      assert.strictEqual(adv.body.data.approved, true, JSON.stringify(adv.body));
      assert.strictEqual(adv.body.data.nextQuestion.questionId, 'q_node_2');
      assert.ok(!JSON.stringify(adv.body).includes(RUBRIC_SECRET));

      // Duplicate delivery of the same call id must not advance twice.
      const replay = await callTool(sessionId, 'adv1', 'advance_question', { questionId: 'q_node_1' });
      assert.strictEqual(replay.body.data.replayed, true);
      assert.strictEqual(replay.body.data.nextQuestion.questionId, 'q_node_2');
      let session = await loadSession(sessionId);
      assert.strictEqual(session.currentQuestionId, 'q_node_2');

      // A new call referencing the old question is stale and changes nothing.
      const stale = await callTool(sessionId, 'adv2', 'advance_question', { questionId: 'q_node_1' });
      assert.strictEqual(stale.body.data.approved, false);
      assert.strictEqual(stale.body.data.stale, true);
      assert.strictEqual(stale.body.data.activeQuestion.questionId, 'q_node_2');
      session = await loadSession(sessionId);
      assert.strictEqual(session.currentQuestionId, 'q_node_2');
      assert.ok(session.completedQuestionIds.includes('q_node_1'));
    });

    it('gates end_interview(INTERVIEW_COMPLETE) until all questions are done, then completes the session', async () => {
      const early = await callTool(sessionId, 'end0', 'end_interview', { reason: 'INTERVIEW_COMPLETE' });
      assert.strictEqual(early.body.data.approved, false);
      assert.strictEqual(early.body.data.reason, 'QUESTIONS_REMAINING');
      assert.strictEqual((await loadSession(sessionId)).status, 'IN_PROGRESS');

      const a1 = await callTool(sessionId, 'a1', 'advance_question', { questionId: 'q_node_1' });
      assert.strictEqual(a1.body.data.nextQuestion.questionId, 'q_node_2');
      const a2 = await callTool(sessionId, 'a2', 'advance_question', { questionId: 'q_node_2' });
      assert.strictEqual(a2.body.data.stageChanged, true);
      assert.strictEqual(a2.body.data.nextQuestion.questionId, 'q_db_1');
      const a3 = await callTool(sessionId, 'a3', 'advance_question', { questionId: 'q_db_1' });
      assert.strictEqual(a3.body.data.interviewComplete, true, JSON.stringify(a3.body));

      const end = await callTool(sessionId, 'end1', 'end_interview', { reason: 'INTERVIEW_COMPLETE' });
      assert.strictEqual(end.body.data.approved, true, JSON.stringify(end.body));
      const session = await loadSession(sessionId);
      assert.strictEqual(session.status, 'COMPLETED');
      const completed = await InterviewEvent.findOne({ sessionId: session._id, eventType: 'INTERVIEW_SESSION_COMPLETED' });
      assert.ok(completed, 'M6 handoff event emitted');
    });

    it('pause_interview pauses through the M5 runtime', async () => {
      const res = await callTool(sessionId, 'p1', 'pause_interview', { reason: 'needs water' });
      assert.strictEqual(res.body.data.paused, true);
      assert.strictEqual((await loadSession(sessionId)).status, 'PAUSED');
      const adv = await callTool(sessionId, 'p2', 'advance_question', { questionId: 'q_node_1' });
      assert.strictEqual(adv.body.data.approved, false);
      assert.strictEqual(adv.body.data.reason, 'INTERVIEW_PAUSED');
    });

    it('record_answer_insights is non-authoritative (no answerQuality)', async () => {
      const res = await callTool(sessionId, 'i1', 'record_answer_insights', {
        questionId: 'q_node_1',
        summary: 'Explained microtask queue ordering.',
        conceptsDiscussed: ['microtasks'],
      });
      assert.strictEqual(res.body.data.recorded, true);
      const unknown = await callTool(sessionId, 'i2', 'record_answer_insights', { questionId: 'q_db_1', summary: 'x' });
      assert.strictEqual(unknown.body.data.recorded, false);
    });

    it('feeds the same Interview Strategy Engine as text: insights count once and never move difficulty; follow-ups are registered', async () => {
      const ins = { questionId: 'q_node_1', summary: 'Explained microtask ordering.', conceptsDiscussed: ['microtasks'], potentialMissingConcepts: ['nextTick'] };
      assert.strictEqual((await callTool(sessionId, 's1', 'record_answer_insights', ins)).body.data.recorded, true);
      assert.strictEqual((await callTool(sessionId, 's1', 'record_answer_insights', ins)).status, 200); // replayed call id
      const fu = await callTool(sessionId, 's2', 'request_follow_up', {
        questionId: 'q_node_1',
        followUpText: 'Where does process.nextTick fit relative to promise callbacks?',
        followUpType: 'DEEP_DIVE',
      });
      assert.strictEqual(fu.body.data.approved, true, JSON.stringify(fu.body));

      const session = await loadSession(sessionId);
      const { strategy } = await SessionMemory.findOne({ sessionId: session._id }).lean();
      assert.ok(strategy, 'strategy state exists for Live sessions');
      const touched = strategy.objectives.filter((o) => o.answerCount > 0);
      assert.strictEqual(touched.length, 1);
      assert.strictEqual(touched[0].answerCount, 1, 'replayed tool call is not counted twice');
      assert.deepStrictEqual(touched[0].qualityCounts, { UNRATED: 1 });
      assert.deepStrictEqual(strategy.difficulty.window, [], 'Live insights never change difficulty');
      assert.strictEqual(strategy.dynamicQuestions.length, 1);
      assert.strictEqual(strategy.dynamicQuestions[0].parentQuestionId, 'q_node_1');
    });
  });

  // ------------------------------------------------------------------ opening warm-up
  describe('opening warm-up', () => {
    it('asks for an introduction first and keeps small talk out of question evidence', async () => {
      const sessionId = await createStartedSession(USER_A, 'GEMINI_LIVE', { keepWarmUp: true });
      assert.strictEqual((await issueToken(sessionId)).status, 200);
      const instruction = tokenCalls.at(-1).config.liveConnectConstraints.config.systemInstruction.parts[0].text;
      assert.match(instruction, /OPENING SEQUENCE/);
      assert.match(instruction, /begin_interview/);

      const cur = await callTool(sessionId, 'w0', 'get_current_question', {});
      assert.strictEqual(cur.body.data.warmUpPending, true);

      await postTurn(sessionId, { idempotencyKey: 'w-ai-1', speaker: 'AI', text: "Hi, I'm Shristi. How are you doing today?" });
      await postTurn(sessionId, { idempotencyKey: 'w-c-1', speaker: 'CANDIDATE', text: "I'm good, a bit nervous." });
      const small = await InterviewTurn.findOne({ idempotencyKey: 'w-c-1' }).lean();
      assert.strictEqual(small.questionId, null);
      const hello = await InterviewTurn.findOne({ idempotencyKey: 'w-ai-1' }).lean();
      assert.strictEqual(hello.turnType, 'OPENING');
      assert.strictEqual(hello.questionId, null);

      // Small talk is not an answer: insights are refused during the warm-up.
      const ins = await callTool(sessionId, 'w1', 'record_answer_insights', { questionId: 'q_node_1', summary: 'Said hello.' });
      assert.strictEqual(ins.body.data.recorded, false);

      const begin = await callTool(sessionId, 'w2', 'begin_interview', {});
      assert.strictEqual(begin.status, 200);
      assert.strictEqual(begin.body.data.approved, true);
      assert.strictEqual(begin.body.data.activeQuestion.questionId, 'q_node_1');
      assert.ok((await loadSession(sessionId)).liveVoice.warmUpCompletedAt);

      await postTurn(sessionId, { idempotencyKey: 'w-ai-2', speaker: 'AI', text: 'Great. How does the event loop handle microtasks?' });
      const ask = await InterviewTurn.findOne({ idempotencyKey: 'w-ai-2' }).lean();
      assert.strictEqual(ask.turnType, 'CORE_QUESTION');
      assert.strictEqual(ask.questionId, 'q_node_1');
      await postTurn(sessionId, { idempotencyKey: 'w-c-2', speaker: 'CANDIDATE', text: 'Microtasks run first.' });
      assert.strictEqual((await InterviewTurn.findOne({ idempotencyKey: 'w-c-2' }).lean()).questionId, 'q_node_1');
    });

    it('never skips the first question when the model forgets begin_interview', async () => {
      const sessionId = await createStartedSession(USER_A, 'GEMINI_LIVE', { keepWarmUp: true });
      await issueToken(sessionId);
      const adv = await callTool(sessionId, 'a1', 'advance_question', { questionId: 'q_node_1', reason: 'answered' });
      assert.strictEqual(adv.status, 200);
      assert.strictEqual(adv.body.data.activeQuestion.questionId, 'q_node_1');
      const session = await loadSession(sessionId);
      assert.strictEqual(session.currentQuestionId, 'q_node_1');
      assert.ok(session.liveVoice.warmUpCompletedAt);
    });

    it('caps the warm-up: after the turn budget, answers count toward the question', async () => {
      const sessionId = await createStartedSession(USER_A, 'GEMINI_LIVE', { keepWarmUp: true });
      await issueToken(sessionId);
      for (let i = 0; i < env.GEMINI_LIVE_WARMUP_MAX_TURNS; i += 1) {
        await postTurn(sessionId, { idempotencyKey: `cap-${i}`, speaker: 'CANDIDATE', text: `chat ${i}` });
      }
      await postTurn(sessionId, { idempotencyKey: 'cap-last', speaker: 'CANDIDATE', text: 'Microtasks run first.' });
      assert.strictEqual((await InterviewTurn.findOne({ idempotencyKey: 'cap-last' }).lean()).questionId, 'q_node_1');
    });

    it('skips the opening sequence once the warm-up is done (reconnects, reloads)', async () => {
      const sessionId = await createStartedSession();
      await issueToken(sessionId);
      const instruction = tokenCalls.at(-1).config.liveConnectConstraints.config.systemInstruction.parts[0].text;
      assert.doesNotMatch(instruction, /OPENING SEQUENCE/);
    });
  });

  // ------------------------------------------------------------------ transcripts + exclusivity
  describe('live-turns, mutual exclusion and M6 compatibility', () => {
    it('persists transcript turns idempotently, classifies AI turns, and blocks the legacy pipeline', async () => {
      const sessionId = await createStartedSession();
      assert.strictEqual((await issueToken(sessionId)).status, 200);
      const before = await loadSession(sessionId);
      const baseTurns = before.totalTurnCount;

      const c1 = await postTurn(sessionId, { idempotencyKey: 'in-1', speaker: 'CANDIDATE', text: 'Microtasks run before the next macrotask.' });
      assert.strictEqual(c1.status, 201, JSON.stringify(c1.body));
      assert.strictEqual(c1.body.data.turnNumber, baseTurns + 1);
      const dup = await postTurn(sessionId, { idempotencyKey: 'in-1', speaker: 'CANDIDATE', text: 'Microtasks run before the next macrotask.' });
      assert.strictEqual(dup.status, 200);
      assert.strictEqual(dup.body.data.replayed, true);
      const empty = await postTurn(sessionId, { idempotencyKey: 'in-2', speaker: 'CANDIDATE', text: '   ' });
      assert.strictEqual(empty.body.data.persisted, false);

      await callTool(sessionId, 'fu1', 'request_follow_up', {
        questionId: 'q_node_1',
        followUpText: 'Where does process.nextTick fit relative to promise callbacks?',
      });
      const ai = await postTurn(sessionId, {
        idempotencyKey: 'out-1',
        speaker: 'AI',
        text: 'Where does process.nextTick fit relative to promise callbacks?',
        interrupted: true,
      });
      assert.strictEqual(ai.status, 201);
      const aiTurn = await InterviewTurn.findOne({ idempotencyKey: 'out-1' }).lean();
      assert.strictEqual(aiTurn.turnType, 'FOLLOW_UP');
      assert.strictEqual(aiTurn.interrupted, true);
      assert.strictEqual(aiTurn.ttsMetadata.provider, 'gemini-live');
      const candTurn = await InterviewTurn.findOne({ idempotencyKey: 'in-1' }).lean();
      assert.strictEqual(candTurn.turnType, 'CANDIDATE_ANSWER');
      assert.strictEqual(candTurn.transcriptStatus, 'FINAL');
      assert.strictEqual(candTurn.questionId, 'q_node_1');

      const session = await loadSession(sessionId);
      assert.strictEqual(session.totalTurnCount, baseTurns + 2);
      assert.strictEqual(session.liveVoice.pendingAiTurn, null);

      // Same utterance must never go through the legacy pipeline as well.
      const legacy = await request(app)
        .post(`/api/v1/interview-sessions/${sessionId}/turns`)
        .set(USER_A)
        .send({ idempotencyKey: 'legacy-x', transcriptText: 'Microtasks run before the next macrotask.', transcriptStatus: 'FINAL' });
      assert.strictEqual(legacy.status, 409);
      assert.strictEqual(legacy.body.code, 'VOICE_PROVIDER_CONFLICT');

      const tooLong = await postTurn(sessionId, { idempotencyKey: 'in-3', speaker: 'CANDIDATE', text: 'a'.repeat(10001) });
      assert.strictEqual(tooLong.status, 400);
      const badSpeaker = await postTurn(sessionId, { idempotencyKey: 'in-4', speaker: 'SYSTEM', text: 'hi' });
      assert.strictEqual(badSpeaker.status, 400);
    });

    it('accumulates active interview time from transcript activity', async () => {
      const sessionId = await createStartedSession();
      await issueToken(sessionId);
      const past = new Date(Date.now() - 60 * 1000);
      await InterviewSession.updateOne({ sessionId }, { $set: { lastActivityAt: past } });
      const beforeSession = await loadSession(sessionId);
      const beforeActive = Number(beforeSession.activeDurationSeconds || 0);
      await postTurn(sessionId, { idempotencyKey: 'in-t', speaker: 'CANDIDATE', text: 'Some synthetic answer text.' });
      const after = await loadSession(sessionId);
      const gained = Number(after.activeDurationSeconds) - beforeActive;
      assert.ok(gained >= 59 && gained <= 62, `expected ~60s active time, got ${gained}`);
      assert.ok(after.lastActivityAt > past);
    });

    it('produces a transcript M6 can validate after a full Live interview', async () => {
      const sessionId = await createStartedSession();
      await issueToken(sessionId);
      const answers = {
        q_node_1: 'Microtasks drain fully between macrotask phases.',
        q_node_2: 'I move CPU work to worker threads or a queue.',
        q_db_1: 'Compound indexes follow equality, sort, range ordering.',
      };
      let n = 0;
      for (const qid of ['q_node_1', 'q_node_2', 'q_db_1']) {
        n += 1;
        await postTurn(sessionId, { idempotencyKey: `in-${n}`, speaker: 'CANDIDATE', text: answers[qid] });
        const adv = await callTool(sessionId, `adv-${n}`, 'advance_question', { questionId: qid });
        assert.strictEqual(adv.body.data.approved, true, JSON.stringify(adv.body));
        await postTurn(sessionId, { idempotencyKey: `out-${n}`, speaker: 'AI', text: `Thanks. ${adv.body.data.nextQuestion?.questionText || 'That wraps up our interview.'}` });
      }
      await callTool(sessionId, 'end', 'end_interview', { reason: 'INTERVIEW_COMPLETE' });

      // Closing words spoken just after completion are still recorded (grace window).
      const closing = await postTurn(sessionId, { idempotencyKey: 'out-final', speaker: 'AI', text: 'Goodbye and good luck.' });
      assert.strictEqual(closing.status, 201, JSON.stringify(closing.body));
      const closingTurn = await InterviewTurn.findOne({ idempotencyKey: 'out-final' }).lean();
      assert.strictEqual(closingTurn.turnType, 'CLOSING');

      const session = await loadSession(sessionId);
      const blueprintDoc = await InterviewBlueprint.findById(session.blueprintId);
      const turns = await InterviewTurn.find({ sessionId: session._id }).sort({ turnNumber: 1 }).lean();
      const numbers = turns.map((t) => t.turnNumber);
      assert.deepStrictEqual(numbers, [...new Set(numbers)], 'turn numbers unique');
      const result = validateSessionForEvaluation({ session, blueprintDoc, turns });
      const candidate = result.validTurns.filter((t) => t.speaker === 'CANDIDATE');
      assert.strictEqual(candidate.length, 3);
      assert.deepStrictEqual(candidate.map((t) => t.questionId), ['q_node_1', 'q_node_2', 'q_db_1']);
      assert.strictEqual(result.invalidTurns.length, 0);
    });

    it('falls back one-way to the legacy pipeline', async () => {
      const sessionId = await createStartedSession();
      await issueToken(sessionId);
      const fb = await request(app)
        .post(`/api/v1/interview-sessions/${sessionId}/voice-provider`)
        .set(USER_A)
        .send({ voiceProvider: 'LEGACY', reason: 'MIC_ERROR' });
      assert.strictEqual(fb.status, 200);
      assert.strictEqual(fb.body.data.voiceProvider, 'LEGACY');
      assert.strictEqual(fb.body.data.changed, true);

      const tool = await callTool(sessionId, 'x1', 'get_current_question', {});
      assert.strictEqual(tool.status, 409);
      const turn = await postTurn(sessionId, { idempotencyKey: 'in-x', speaker: 'CANDIDATE', text: 'hello' });
      assert.strictEqual(turn.status, 409);
      const again = await issueToken(sessionId);
      assert.strictEqual(again.status, 403);
      assert.strictEqual(again.body.code, 'LIVE_VOICE_FALLBACK_ACTIVE');

      const legacy = await request(app)
        .post(`/api/v1/interview-sessions/${sessionId}/turns`)
        .set(USER_A)
        .send({ idempotencyKey: 'legacy-after-fb', transcriptText: 'Microtasks run first.', transcriptStatus: 'FINAL' });
      assert.strictEqual(legacy.status, 200, JSON.stringify(legacy.body));
      const evt = await InterviewEvent.findOne({ eventType: 'VOICE_PROVIDER_CHANGED' }).lean();
      assert.strictEqual(evt.payload.reason, 'MIC_ERROR');
    });

    it('refuses Live for guided practice sessions', async () => {
      const { intake } = await seedBlueprint('user_live_a');
      const created = await request(app)
        .post(`/api/v1/interview-intakes/${intake._id}/interview-sessions`)
        .set(USER_A)
        .send({ practiceMode: 'GUIDED_PRACTICE' });
      assert.strictEqual(created.status, 201);
      const cfg = await request(app).get(`/api/v1/interview-sessions/${created.body.data.sessionId}/voice-config`).set(USER_A);
      assert.strictEqual(cfg.body.data.liveAvailable, false);
      assert.strictEqual(cfg.body.data.unavailableReason, 'LIVE_VOICE_MODE_UNSUPPORTED');
    });
  });
});
