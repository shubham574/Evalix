process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveAdaptiveDecision,
  buildDeterministicFallbackDecision,
  ensureQuestionSpoken,
  extractAcknowledgement,
  lastQuestionFrom,
  activeQuestionText,
} = require('../modules/interview-orchestrator/adaptive/adaptive-engine');
const { detectExplicitCommand } = require('../modules/interview-orchestrator/conversation/command-detector');
const { buildUserPrompt, buildSystemInstruction, PROMPT_VERSION } = require('../modules/interview-orchestrator/conversation/interviewer.agent');
const { TtlLruCache } = require('../modules/interview-orchestrator/context/session-context-cache');
const { buildModelChain } = require('../modules/common/llm/langchain.provider');
const benchmark = require('./fixtures/conversation-benchmark.json');

const Q1 = { questionId: 'q1', competencyId: 'c1', questionText: 'How does JWT authentication work?' };
const Q2 = { questionId: 'q2', competencyId: 'c1', questionText: 'How would you design rate limiting for a public API?' };
const NORMAL = { timeMode: 'NORMAL', remainingSessionSeconds: 1200, remainingStageSeconds: 600 };
const POLICY = { maxFollowUps: 1, allowedProbeTypes: ['DEEP_DIVE'] };

const baseSession = (extra = {}) => ({
  status: 'IN_PROGRESS',
  currentStageId: 's1',
  currentFollowUpCount: 0,
  askedQuestionIds: ['q1'],
  stageProgress: [{ stageId: 's1' }],
  totalTurnCount: 3,
  activePrompt: { questionId: 'q1', text: 'Welcome! How does JWT authentication work?' },
  ...extra,
});

const plannerResult = (decision) => ({
  ok: true,
  decision: {
    intent: 'ANSWER',
    followUpType: 'DEEP_DIVE',
    reasoning: 'r',
    answerUnderstanding: { summary: 's', coveredConcepts: ['signature'], missingConcepts: [], incorrectConcepts: [] },
    candidateClaims: [],
    topicsMentioned: [],
    observedSignals: [],
    ...decision,
  },
});

test('rejected follow-up (cap reached) is repaired: keeps the planner acknowledgement, asks the next question', () => {
  const resolved = resolveAdaptiveDecision({
    agentResult: plannerResult({
      action: 'ASK_FOLLOW_UP',
      spokenResponse: 'Good, you covered signing and verifying the token in middleware. How would you handle refresh tokens?',
    }),
    session: baseSession({ currentFollowUpCount: 1 }),
    blueprint: {},
    currentStage: { stageId: 's1' },
    currentQuestion: Q1,
    nextQuestionCandidate: Q2,
    nextStageCandidate: null,
    followUpPolicy: POLICY,
    timeSnapshot: NORMAL,
    classification: { intent: 'SUBSTANTIVE_ANSWER', source: 'SEMANTIC_PLANNER' },
  });
  assert.equal(resolved.action, 'MOVE_NEXT_QUESTION');
  assert.equal(resolved.fallbackUsed, false);
  assert.equal(resolved.repaired, true);
  assert.match(resolved.spokenResponse, /^Good, you covered signing and verifying the token in middleware\./);
  assert.match(resolved.spokenResponse, /rate limiting for a public API\?$/);
  assert.doesNotMatch(resolved.spokenResponse, /refresh tokens/, 'the illegal follow-up question is dropped');
  assert.doesNotMatch(resolved.spokenResponse, /Thanks, that is helpful/, 'no canned acknowledgement');
  // The planner's understanding of the answer survives into memory fields.
  assert.deepEqual(resolved.answerUnderstanding.coveredConcepts, ['signature']);
});

test('non-answer intents are never repaired into an advance', () => {
  const resolved = resolveAdaptiveDecision({
    agentResult: plannerResult({ intent: 'ASK_CLARIFICATION', action: 'MOVE_NEXT_QUESTION', spokenResponse: 'Sure. Next question.' }),
    session: baseSession(),
    blueprint: {},
    currentStage: { stageId: 's1' },
    currentQuestion: Q1,
    nextQuestionCandidate: Q2,
    nextStageCandidate: null,
    followUpPolicy: POLICY,
    timeSnapshot: NORMAL,
    classification: { intent: 'REQUEST_CLARIFICATION', source: 'SEMANTIC_PLANNER' },
  });
  assert.equal(resolved.action, 'CLARIFY_OR_REPEAT');
});

test('a premature LLM wrap-up is not repaired (its goodbye text must not be reused)', () => {
  const resolved = resolveAdaptiveDecision({
    agentResult: plannerResult({ action: 'WRAP_UP_INTERVIEW', spokenResponse: 'Thanks, that is all for today.' }),
    session: baseSession(),
    blueprint: {},
    currentStage: { stageId: 's1' },
    currentQuestion: Q1,
    nextQuestionCandidate: Q2,
    nextStageCandidate: null,
    followUpPolicy: POLICY,
    timeSnapshot: NORMAL,
    classification: { intent: 'SUBSTANTIVE_ANSWER', source: 'SEMANTIC_PLANNER' },
  });
  assert.notEqual(resolved.action, 'WRAP_UP_INTERVIEW');
  assert.equal(resolved.fallbackUsed, true);
  assert.doesNotMatch(resolved.spokenResponse, /that is all for today/);
});

test('"repeat" repeats the follow-up actually asked, not the core blueprint question', () => {
  const session = baseSession({
    activePrompt: { questionId: 'q1', isFollowUp: true, text: 'Good. How would you handle token expiry and refresh?' },
  });
  const d = buildDeterministicFallbackDecision({
    session,
    currentStage: { stageId: 's1' },
    currentQuestion: Q1,
    nextQuestionCandidate: Q2,
    nextStageCandidate: null,
    timeSnapshot: NORMAL,
    classification: { intent: 'REQUEST_REPEAT' },
  });
  assert.equal(d.action, 'CLARIFY_OR_REPEAT');
  assert.match(d.spokenResponse, /token expiry and refresh\?$/);
  assert.doesNotMatch(d.spokenResponse, /How does JWT authentication work/);
});

test('activeQuestionText strips earlier "here is the question again:" prefixes and ignores stale prompts', () => {
  assert.equal(
    activeQuestionText(baseSession({ activePrompt: { questionId: 'q1', text: 'Certainly! Here is the question again: How does JWT work?' } }), Q1),
    'How does JWT work?'
  );
  // Prompt belongs to another question -> blueprint text.
  assert.equal(activeQuestionText(baseSession({ activePrompt: { questionId: 'q9', text: 'Other?' } }), Q1), Q1.questionText);
});

test('ensureQuestionSpoken never asks the same question twice', () => {
  // Personalised paraphrase that does not reach the token-overlap threshold.
  const out = ensureQuestionSpoken(
    'Nice work on the auth flow. Shifting gears — how would you stop one client from flooding your API?',
    Q2
  );
  assert.equal(out, 'Nice work on the auth flow. How would you design rate limiting for a public API?');
  assert.equal((out.match(/\?/g) || []).length, 1);
  // Close paraphrase ending in a question is accepted as asked.
  const close = 'Thanks. How would you approach designing rate limiting for an API?';
  assert.equal(ensureQuestionSpoken(close, Q2), close);
  // Already contains the canonical question.
  const exact = `Great. ${Q2.questionText}`;
  assert.equal(ensureQuestionSpoken(exact, Q2), exact);
});

test('extractAcknowledgement keeps leading statements and stops at a question or imperative ask', () => {
  assert.equal(extractAcknowledgement('Good point about indexes. Walk me through a compound index.'), 'Good point about indexes.');
  assert.equal(extractAcknowledgement('How about caching?'), '');
  assert.equal(lastQuestionFrom('Okay. Tell me about your last project.'), 'Tell me about your last project.');
});

test('command detector: technical sentences containing command words are NOT commands', () => {
  for (const c of benchmark.cases.filter((x) => x.expectCommand === null)) {
    assert.equal(detectExplicitCommand(c.utterance), null, `false positive on: ${c.utterance}`);
  }
  for (const c of benchmark.cases.filter((x) => typeof x.expectCommand === 'string')) {
    assert.equal(detectExplicitCommand(c.utterance)?.intent, c.expectCommand, `missed command: ${c.utterance}`);
  }
});

test('planner prompt v4 carries the exact last interviewer utterance and the ASR / mode rules', () => {
  assert.equal(PROMPT_VERSION, 'module5.interviewer.v4');
  const sys = buildSystemInstruction();
  assert.match(sys, /speech recognition/);
  assert.match(sys, /FOCUSED_SKILL_PRACTICE/);
  assert.match(sys, /are content/);
  const prompt = buildUserPrompt({
    blueprint: { interviewType: 'TECHNICAL', competencies: [], evaluationRubrics: [] },
    candidateTranscript: 'We send it in the header.',
    session: baseSession({ activePrompt: { questionId: 'q1', text: 'Good. And where do you store the token on the client?' } }),
    memory: null,
    currentQuestion: Q1,
    currentStage: { stageId: 's1' },
    nextQuestionCandidate: Q2,
    nextStageCandidate: null,
    followUpPolicy: POLICY,
    timeSnapshot: NORMAL,
    allowedActions: ['ASK_FOLLOW_UP', 'MOVE_NEXT_QUESTION'],
  });
  assert.match(prompt, /LAST_INTERVIEWER_UTTERANCE[^\n]*\n"Good\. And where do you store the token on the client\?"/);
});

test('TtlLruCache evicts least-recently-used entries and expires by TTL', async () => {
  const c = new TtlLruCache({ maxEntries: 2, ttlMs: 30 });
  c.set('a', 1);
  c.set('b', 2);
  assert.equal(c.get('a'), 1); // a is now most recent
  c.set('c', 3); // evicts b
  assert.equal(c.get('b'), undefined);
  assert.equal(c.get('a'), 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(c.get('a'), undefined);
});

test('LangChain provider applies maxOutputTokens and thinkingLevel to the Gemini model', () => {
  const [primary] = buildModelChain({
    apiKey: 'k',
    model: 'gemini-x',
    temperature: 0.4,
    maxRetries: 0,
    maxOutputTokens: 2048,
    thinkingLevel: 'LOW',
  });
  assert.equal(primary.llm.temperature, 0.4);
  assert.equal(primary.llm.maxOutputTokens, 2048);
  assert.deepEqual(primary.llm.thinkingConfig, { thinkingLevel: 'LOW' });
});

test('test-auth bypass is opt-in: disabled for development/unset NODE_ENV', () => {
  const { protect } = require('../middleware/auth');
  const run = (nodeEnv, enable) => {
    const prevEnv = process.env.NODE_ENV;
    const prevEnable = process.env.ENABLE_TEST_AUTH;
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    if (enable === undefined) delete process.env.ENABLE_TEST_AUTH;
    else process.env.ENABLE_TEST_AUTH = enable;
    const req = { headers: { 'x-test-user-id': 'victim_user' } };
    let result;
    try {
      protect(req, {}, (err) => {
        result = err ? 'denied' : req.auth?.userId;
      });
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevEnable === undefined) delete process.env.ENABLE_TEST_AUTH;
      else process.env.ENABLE_TEST_AUTH = prevEnable;
    }
    return result;
  };
  assert.equal(run('test'), 'victim_user');
  assert.equal(run('development'), 'denied');
  assert.equal(run(undefined), 'denied');
  assert.equal(run('production'), 'denied');
  assert.equal(run('development', 'true'), 'victim_user');
});

test('org recruiters are scoped to their own organisation', () => {
  const { isRecruiterRequest } = require('../modules/interview-evaluation/interview-evaluation.controller');
  const scope = isRecruiterRequest({ headers: {}, auth: { userId: 'u', orgId: 'org_1', orgRole: 'org:admin', isTestAuth: false } });
  assert.deepEqual(scope, { orgId: 'org_1' });
  assert.equal(isRecruiterRequest({ headers: {}, auth: { userId: 'u', orgId: null, orgRole: null } }), false);
});

const { hedgedCall } = require('../modules/common/llm/hedged-call');
const delay = (ms, value, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(value), ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    });
  });

test('hedgedCall: a slow first attempt is beaten by the hedge, and the loser is aborted', async () => {
  const aborted = [];
  const out = await hedgedCall({
    hedgeAfterMs: 20,
    call: ({ signal, attempt }) => {
      signal.addEventListener('abort', () => aborted.push(attempt));
      return delay(attempt === 1 ? 500 : 10, `a${attempt}`, signal);
    },
  });
  assert.deepEqual([out.result, out.attempt, out.hedged], ['a2', 2, true]);
  assert.deepEqual(aborted, [1]);
});

test('hedgedCall: a fast first attempt never launches the hedge', async () => {
  let calls = 0;
  const out = await hedgedCall({ hedgeAfterMs: 50, call: ({ signal }) => { calls += 1; return delay(5, 'ok', signal); } });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(out.result, 'ok');
  assert.equal(calls, 1);
});

test('hedgedCall: a fast failure hedges immediately; both failing rejects', async () => {
  let calls = 0;
  const ok = await hedgedCall({
    hedgeAfterMs: 10000,
    call: async ({ attempt }) => {
      calls += 1;
      if (attempt === 1) throw new Error('transient');
      return 'recovered';
    },
  });
  assert.equal(ok.result, 'recovered');
  assert.equal(calls, 2);
  await assert.rejects(
    hedgedCall({ hedgeAfterMs: 10, call: async () => { throw new Error('down'); } }),
    /down/
  );
  // Disabled hedging = single call.
  let single = 0;
  await assert.rejects(hedgedCall({ hedgeAfterMs: 0, call: async () => { single += 1; throw new Error('x'); } }));
  assert.equal(single, 1);
});
