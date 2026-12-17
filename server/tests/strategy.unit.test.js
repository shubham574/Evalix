/**
 * Interview Strategy Engine: unit tests (pure functions, no database).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const tracker = require('../modules/interview-strategy/competency-tracker');
const difficulty = require('../modules/interview-strategy/difficulty-adapter');
const time = require('../modules/interview-strategy/time-budget.service');
const { selectQuestionInStage, DEFAULT_WEIGHTS } = require('../modules/interview-strategy/question-selector');
const strategy = require('../modules/interview-strategy/strategy.service');
const { parseStrategyState, levelOf } = require('../modules/interview-strategy/strategy-state.schema');

/* ------------------------------------------------------------------ fixtures */

const q = (questionId, stageId, comp, diff, priority, extra = {}) => ({
  questionId,
  stageId,
  competencyIds: [comp],
  difficulty: diff,
  priority,
  expectedResponseSeconds: 120,
  thinkingAllowanceSeconds: 15,
  questionType: 'TECHNICAL_CONCEPT',
  questionText: `Question ${questionId}`,
  evaluationRubricId: `rub_${questionId}`,
  followUpPolicy: { enabled: true, maxFollowUps: 2, followUpBudgetSeconds: 90 },
  ...extra,
});

const makeBlueprint = (questions, extra = {}) => ({
  seniorityLevel: 'MID',
  totalDurationSeconds: 1800,
  competencies: [
    { competencyId: 'c_a', name: 'API design', priority: 'HIGH', requirementType: 'MUST_HAVE' },
    { competencyId: 'c_b', name: 'Databases', priority: 'MEDIUM' },
    { competencyId: 'c_c', name: 'Testing', priority: 'LOW' },
  ],
  stages: [
    { stageId: 's1', order: 1, durationSeconds: 900 },
    { stageId: 's2', order: 2, durationSeconds: 900 },
  ],
  questionPlan: questions,
  ...extra,
});

const makeSession = (extra = {}) => ({
  sessionId: 'sess_unit',
  practiceMode: 'REALISTIC_MOCK',
  askedQuestionIds: [],
  completedQuestionIds: [],
  skippedQuestionIds: [],
  stageProgress: [{ stageId: 's1' }, { stageId: 's2' }],
  totalTurnCount: 1,
  ...extra,
});

const snap = (remaining = 1500, extra = {}) => ({
  remainingSessionSeconds: remaining,
  remainingStageSeconds: remaining,
  activeDurationSeconds: 1800 - remaining,
  totalDurationSeconds: 1800,
  timeMode: 'NORMAL',
  ...extra,
});

const objective = (extra = {}) => ({
  competencyId: 'c_a',
  name: 'API design',
  priority: 'HIGH',
  importance: 1,
  targetCoverage: 2,
  questionIds: [],
  coverage: 0,
  status: 'NOT_STARTED',
  answerCount: 0,
  qualityCounts: {},
  demonstratedConcepts: [],
  partiallyDemonstratedConcepts: [],
  incorrectConcepts: [],
  correctedConcepts: [],
  unresolvedConcepts: [],
  contradictions: [],
  evidence: [],
  difficultyLevel: 3,
  difficultyWindow: [],
  answersSinceDifficultyChange: 0,
  lastProbe: null,
  priorSignal: 'NONE',
  priorNotes: [],
  memoryHooks: 0,
  updatedAtTurn: 0,
  ...extra,
});

const ev = (quality, extra = {}) => ({
  turnNumber: 2,
  questionId: 'q1',
  intent: 'ANSWER',
  transcriptStatus: 'FINAL',
  source: 'PLANNER',
  answerUnderstanding: {
    coveredConcepts: ['jwt'],
    missingConcepts: [],
    incorrectConcepts: [],
    confidence: 0.9,
    answerQuality: quality,
  },
  ...extra,
});

/* ------------------------------------------------------------------ competency tracker */

test('tracker: a strong, confident answer demonstrates concepts and adds coverage', () => {
  const { objective: o } = tracker.applyAnswerEvidence(objective(), ev('STRONG'));
  assert.deepEqual(o.demonstratedConcepts, ['jwt']);
  assert.equal(o.coverage, 1);
  assert.equal(o.answerCount, 1);
  assert.equal(o.status, 'IN_PROGRESS');
});

test('tracker: a weak answer makes concepts PARTIAL, never demonstrated', () => {
  const { objective: o } = tracker.applyAnswerEvidence(objective(), ev('WEAK'));
  assert.deepEqual(o.demonstratedConcepts, []);
  assert.deepEqual(o.partiallyDemonstratedConcepts, ['jwt']);
  assert.equal(o.coverage, 0.4);
});

test('tracker: missing concepts are unresolved, not incorrect (uncertainty is not incompetence)', () => {
  const e = ev('ADEQUATE');
  e.answerUnderstanding.missingConcepts = ['token revocation'];
  const { objective: o } = tracker.applyAnswerEvidence(objective(), e);
  assert.deepEqual(o.unresolvedConcepts, ['token revocation']);
  assert.deepEqual(o.incorrectConcepts, []);
  assert.notEqual(o.status, 'NEEDS_FOLLOW_UP');
});

test('tracker: an incorrect explanation needs follow-up; a later correct one is preserved as a correction', () => {
  const wrong = ev('WEAK');
  wrong.answerUnderstanding.coveredConcepts = [];
  wrong.answerUnderstanding.incorrectConcepts = ['idempotency'];
  let r = tracker.applyAnswerEvidence(objective(), wrong);
  assert.equal(r.objective.status, 'NEEDS_FOLLOW_UP');
  assert.ok(r.events.some((x) => x.type === 'INCORRECT_EXPLANATION'));

  const right = ev('STRONG', { turnNumber: 4 });
  right.answerUnderstanding.coveredConcepts = ['Idempotency'];
  r = tracker.applyAnswerEvidence(r.objective, right);
  assert.ok(tracker.has(r.objective.correctedConcepts, 'idempotency'));
  assert.ok(r.events.some((x) => x.type === 'CANDIDATE_CORRECTION'));
  assert.notEqual(r.objective.status, 'NEEDS_FOLLOW_UP');
  // The incorrect statement stays on record (provenance), it is not erased.
  assert.ok(tracker.has(r.objective.incorrectConcepts, 'idempotency'));
});

test('tracker: contradicting an earlier demonstrated concept is recorded as a contradiction', () => {
  let r = tracker.applyAnswerEvidence(objective(), ev('STRONG'));
  const contra = ev('WEAK', { turnNumber: 6 });
  contra.answerUnderstanding.coveredConcepts = [];
  contra.answerUnderstanding.incorrectConcepts = ['JWT'];
  r = tracker.applyAnswerEvidence(r.objective, contra);
  assert.ok(tracker.has(r.objective.contradictions, 'jwt'));
  assert.ok(r.events.some((x) => x.type === 'CONTRADICTION'));
  assert.equal(r.objective.status, 'NEEDS_FOLLOW_UP');
});

test('tracker: clarification requests, skips and repeats are not evidence', () => {
  for (const intent of ['CLARIFICATION_REQUEST', 'SKIP', 'REPEAT_REQUEST', 'OFF_TOPIC']) {
    const { objective: o, classification } = tracker.applyAnswerEvidence(objective(), ev('STRONG', { intent }));
    assert.equal(classification.usable, false, intent);
    assert.equal(o.answerCount, 0, intent);
    assert.equal(o.coverage, 0, intent);
  }
});

test('tracker: an unreliable transcript or low confidence never yields a rated (difficulty-moving) result', () => {
  assert.equal(tracker.classifyEvidence({ ...ev('WEAK'), transcriptStatus: 'PARTIAL' }).rated, false);
  const low = ev('WEAK');
  low.answerUnderstanding.confidence = 0.2;
  assert.equal(tracker.classifyEvidence(low).rated, false);
  const live = ev(null, { source: 'LIVE_INSIGHT' });
  assert.equal(tracker.classifyEvidence(live).rated, false);
});

test('tracker: Live insights add coverage but no quality counts', () => {
  const live = ev(null, { source: 'LIVE_INSIGHT' });
  const { objective: o } = tracker.applyAnswerEvidence(objective(), live);
  assert.equal(o.coverage, 0.5);
  assert.deepEqual(o.qualityCounts, { UNRATED: 1 }, 'counted, but with no quality rating');
  assert.deepEqual(o.demonstratedConcepts, [], 'unrated evidence is partial, not demonstrated');
});

test('tracker: reaching target coverage marks the competency SUFFICIENT', () => {
  let o = objective({ targetCoverage: 1.5 });
  o = tracker.applyAnswerEvidence(o, ev('STRONG')).objective;
  const r = tracker.applyAnswerEvidence(o, ev('ADEQUATE', { turnNumber: 4 }));
  assert.equal(r.objective.status, 'SUFFICIENT');
  assert.ok(r.events.some((x) => x.type === 'COMPETENCY_SUFFICIENT'));
});

test('tracker: concept lists stay bounded', () => {
  let o = objective();
  for (let i = 0; i < 40; i += 1) {
    const e = ev('STRONG', { turnNumber: i * 2 });
    e.answerUnderstanding.coveredConcepts = [`concept ${i}`];
    o = tracker.applyAnswerEvidence(o, e).objective;
  }
  assert.ok(o.demonstratedConcepts.length <= 12);
  assert.ok(o.evidence.length <= 20);
});

/* ------------------------------------------------------------------ difficulty adapter */

const bounds = { minimumLevel: 1, maximumLevel: 5 };
const track0 = { level: 3, window: [], answersSinceChange: 0 };
const rated = (quality, extra = {}) => ({ quality, rated: true, ...extra });

test('difficulty: one strong answer does not move the level (no drastic jumps)', () => {
  const r = difficulty.adaptLevel(track0, rated('STRONG'), bounds);
  assert.equal(r.level, 3);
  assert.equal(r.reasonCode, 'HOLD_SINGLE_DATA_POINT');
});

test('difficulty: two strong answers raise by exactly one level', () => {
  let t = difficulty.adaptLevel(track0, rated('STRONG'), bounds);
  t = difficulty.adaptLevel({ level: t.level, window: t.window, answersSinceChange: t.answersSinceChange }, rated('STRONG'), bounds);
  assert.equal(t.level, 4);
  assert.equal(t.change, 1);
  assert.equal(t.reasonCode, 'SUSTAINED_STRONG_EVIDENCE');
});

test('difficulty: a cooldown prevents two changes in a row', () => {
  const after = { level: 4, window: [1, 1], answersSinceChange: 0 };
  const r = difficulty.adaptLevel(after, rated('STRONG'), bounds);
  assert.equal(r.level, 4);
  assert.equal(r.reasonCode, 'HOLD_COOLDOWN');
});

test('difficulty: two weak answers lower by one; unrated evidence never lowers', () => {
  let t = difficulty.adaptLevel(track0, rated('WEAK'), bounds);
  t = difficulty.adaptLevel({ level: 3, window: t.window, answersSinceChange: t.answersSinceChange }, rated('WEAK'), bounds);
  assert.equal(t.level, 2);
  const unrated = difficulty.adaptLevel({ level: 3, window: [-1], answersSinceChange: 3 }, { quality: 'WEAK', rated: false }, bounds);
  assert.equal(unrated.level, 3);
  assert.equal(unrated.reasonCode, 'EVIDENCE_NOT_RATED');
});

test('difficulty: evidence is relative to question level', () => {
  // Strong answers to easy questions never raise.
  let t = { level: 4, window: [], answersSinceChange: 2 };
  t = { ...t, ...difficulty.adaptLevel(t, rated('STRONG', { questionLevel: 2 }), bounds) };
  t = { ...t, ...difficulty.adaptLevel(t, rated('STRONG', { questionLevel: 2 }), bounds) };
  assert.equal(t.level, 4);
  // Struggling with questions far above the level never lowers.
  let u = { level: 2, window: [], answersSinceChange: 2 };
  u = { ...u, ...difficulty.adaptLevel(u, rated('WEAK', { questionLevel: 5 }), bounds) };
  u = { ...u, ...difficulty.adaptLevel(u, rated('WEAK', { questionLevel: 5 }), bounds) };
  assert.equal(u.level, 2);
});

test('difficulty: planner agreement moves on mixed evidence; bounds are respected', () => {
  const r = difficulty.adaptLevel({ level: 3, window: [1], answersSinceChange: 2 }, rated('ADEQUATE', { plannerHint: 'HARDER' }), bounds);
  assert.equal(r.level, 4);
  const max = difficulty.adaptLevel({ level: 5, window: [1], answersSinceChange: 2 }, rated('STRONG'), bounds);
  assert.equal(max.level, 5);
  assert.equal(max.reasonCode, 'HOLD_AT_MAXIMUM');
});

test('difficulty: initial level by seniority and guided-practice ceiling', () => {
  assert.equal(difficulty.initialLevelFor('JUNIOR'), 2);
  assert.equal(difficulty.initialLevelFor('SENIOR'), 4);
  assert.equal(difficulty.initialLevelFor(null), 3);
  assert.equal(difficulty.boundsFor('GUIDED_PRACTICE', 2).maximumLevel, 3);
  assert.equal(difficulty.boundsFor('REALISTIC_MOCK', 2).maximumLevel, 5);
  assert.equal(levelOf('EXPERT'), 5);
  assert.equal(levelOf('unknown'), 3);
});

/* ------------------------------------------------------------------ time budget */

test('time: wrap-up reserve is clamped between 60 and 180 seconds', () => {
  assert.equal(time.reserveFor(600), 60);
  assert.equal(time.reserveFor(1800), 90);
  assert.equal(time.reserveFor(7200), 180);
});

test('time: a question that does not fit before the reserve is NO_FIT', () => {
  const budget = time.initTimeBudget({ totalSeconds: 1800 });
  const big = q('qb', 's1', 'c_a', 'ADVANCED', 'MEDIUM', { expectedResponseSeconds: 300 });
  assert.equal(time.fitOf(big, snap(1500), budget).fit, 'FIT');
  assert.equal(time.fitOf(big, snap(200), budget).fit, 'NO_FIT');
});

test('time: follow-up allowance shrinks under pressure but never for an open incorrect concept', () => {
  const o = objective({ answerCount: 1, status: 'IN_PROGRESS' });
  assert.equal(time.followUpAllowance({ policyMax: 2, objective: o, pressure: 0.5 }).maxFollowUps, 2);
  assert.equal(time.followUpAllowance({ policyMax: 2, objective: o, pressure: 1.05 }).maxFollowUps, 1);
  assert.equal(time.followUpAllowance({ policyMax: 2, objective: o, pressure: 1.5 }).maxFollowUps, 0);
  const probe = objective({ answerCount: 1, status: 'NEEDS_FOLLOW_UP' });
  assert.equal(time.followUpAllowance({ policyMax: 2, objective: probe, pressure: 3 }).maxFollowUps, 2);
  assert.equal(time.followUpAllowance({ policyMax: 0, objective: probe, pressure: 0 }).maxFollowUps, 0, 'never above policy');
});

test('time: checkpoints are reported once each', () => {
  const s = snap(800, { timeMode: 'NORMAL' });
  assert.deepEqual(time.crossedTimeCheckpoints(s, []), ['HALF_TIME']);
  assert.deepEqual(time.crossedTimeCheckpoints(s, ['HALF_TIME']), []);
  assert.deepEqual(time.crossedTimeCheckpoints(snap(100, { timeMode: 'CLOSING_SOON' }), ['HALF_TIME']), ['THREE_QUARTER_TIME', 'CLOSING_SOON']);
});

/* ------------------------------------------------------------------ question selector */

const baseQuestions = [
  q('q1', 's1', 'c_c', 'BASIC', 'LOW'),
  q('q2', 's1', 'c_b', 'INTERMEDIATE', 'MEDIUM'),
  q('q3', 's1', 'c_a', 'INTERMEDIATE', 'HIGH'),
  q('q4', 's2', 'c_a', 'ADVANCED', 'HIGH'),
];

const freshState = (bp, session = makeSession()) => strategy.initializeStrategy({ session, blueprint: bp });

test('selector: with identical metadata and no evidence, blueprint order is reproduced', () => {
  const same = [q('a', 's1', 'c_a', 'INTERMEDIATE', 'HIGH'), q('b', 's1', 'c_a', 'INTERMEDIATE', 'HIGH'), q('c', 's1', 'c_a', 'INTERMEDIATE', 'HIGH')];
  const bp = makeBlueprint(same);
  const session = makeSession();
  const sel = selectQuestionInStage({ session, blueprint: bp, state: freshState(bp), timeSnapshot: snap(), stageId: 's1' });
  assert.equal(sel.question.questionId, 'a');
  assert.equal(sel.plan.reordered, false);
});

test('selector: an important, uncovered competency outranks a low-priority one', () => {
  const bp = makeBlueprint(baseQuestions);
  const sel = selectQuestionInStage({ session: makeSession(), blueprint: bp, state: freshState(bp), timeSnapshot: snap(), stageId: 's1' });
  assert.equal(sel.question.questionId, 'q3');
  assert.equal(sel.plan.reordered, true);
  assert.equal(sel.plan.competencyId, 'c_a');
  assert.ok(sel.plan.ranking.length > 0 && 'components' in sel.plan.ranking[0]);
});

test('selector: asked, completed, skipped and other-stage questions are never selected', () => {
  const bp = makeBlueprint(baseQuestions);
  const session = makeSession({ askedQuestionIds: ['q3'], skippedQuestionIds: ['q2'] });
  const sel = selectQuestionInStage({ session, blueprint: bp, state: freshState(bp, session), timeSnapshot: snap(), stageId: 's1' });
  assert.equal(sel.question.questionId, 'q1');
  assert.ok(sel.plan.rejected.some((r) => r.questionId === 'q2' && r.reason === 'SKIPPED'));
  assert.ok(!sel.plan.ranking.some((r) => r.questionId === 'q4'));
});

test('selector: an exhausted stage returns no question and STAGE_EXHAUSTED', () => {
  const bp = makeBlueprint(baseQuestions);
  const session = makeSession({ askedQuestionIds: ['q1', 'q2', 'q3'] });
  const sel = selectQuestionInStage({ session, blueprint: bp, state: freshState(bp, session), timeSnapshot: snap(), stageId: 's1' });
  assert.equal(sel.question, null);
  assert.equal(sel.plan.reasonCode, 'STAGE_EXHAUSTED');
});

test('selector: questions that do not fit the remaining time are rejected', () => {
  const bp = makeBlueprint([q('long', 's1', 'c_b', 'ADVANCED', 'MEDIUM', { expectedResponseSeconds: 400 }), q('short', 's1', 'c_c', 'BASIC', 'LOW', { expectedResponseSeconds: 60 })]);
  const sel = selectQuestionInStage({ session: makeSession(), blueprint: bp, state: freshState(bp), timeSnapshot: snap(350), stageId: 's1' });
  assert.equal(sel.question.questionId, 'short');
  assert.ok(sel.plan.rejected.some((r) => r.questionId === 'long' && r.reason === 'DOES_NOT_FIT_TIME'));
});

test('selector: a HIGH-priority question is rejected when not even its core answer fits', () => {
  const bp = makeBlueprint([q('huge', 's1', 'c_a', 'EXPERT', 'HIGH', { expectedResponseSeconds: 300 })]);
  const sel = selectQuestionInStage({ session: makeSession(), blueprint: bp, state: freshState(bp), timeSnapshot: snap(300), stageId: 's1' });
  assert.equal(sel.question, null);
  assert.equal(sel.plan.reasonCode, 'REMAINING_QUESTIONS_DO_NOT_FIT_TIME');
});

test('selector: introduction questions stay first', () => {
  const bp = makeBlueprint([q('intro', 's1', 'c_c', 'FOUNDATIONAL', 'LOW', { questionType: 'INTRODUCTION' }), ...baseQuestions]);
  const sel = selectQuestionInStage({ session: makeSession(), blueprint: bp, state: freshState(bp), timeSnapshot: snap(), stageId: 's1' });
  assert.equal(sel.question.questionId, 'intro');
});

test('selector: focused skill practice never leaves the focused competency', () => {
  const bp = makeBlueprint(baseQuestions);
  const session = makeSession({ practiceMode: 'FOCUSED_SKILL_PRACTICE', focusedCompetencyId: 'c_b' });
  const state = freshState(bp, session);
  assert.deepEqual(state.objectives.map((o) => o.competencyId), ['c_b']);
  const sel = selectQuestionInStage({ session, blueprint: bp, state, timeSnapshot: snap(), stageId: 's1', mode: 'FOCUSED_SKILL_PRACTICE' });
  assert.equal(sel.question.questionId, 'q2');
  assert.ok(sel.plan.rejected.every((r) => r.reason === 'OUTSIDE_FOCUS'));
});

test('selector: an advanced question waits while a lower-level one can resolve an incorrect concept', () => {
  const bp = makeBlueprint([q('adv', 's1', 'c_a', 'ADVANCED', 'HIGH'), q('basic', 's1', 'c_a', 'BASIC', 'MEDIUM')]);
  const state = freshState(bp);
  state.objectives[0] = { ...state.objectives[0], answerCount: 1, incorrectConcepts: ['auth'], status: 'NEEDS_FOLLOW_UP' };
  const sel = selectQuestionInStage({ session: makeSession(), blueprint: bp, state, timeSnapshot: snap(), stageId: 's1' });
  assert.equal(sel.question.questionId, 'basic');
  assert.ok(sel.plan.rejected.some((r) => r.questionId === 'adv' && r.reason === 'PREREQUISITE_UNRESOLVED'));
});

test('selector: selection is deterministic and weights are validated', () => {
  const bp = makeBlueprint(baseQuestions);
  const a = selectQuestionInStage({ session: makeSession(), blueprint: bp, state: freshState(bp), timeSnapshot: snap(), stageId: 's1' });
  const b = selectQuestionInStage({ session: makeSession(), blueprint: bp, state: freshState(bp), timeSnapshot: snap(), stageId: 's1' });
  assert.deepEqual(a.plan, b.plan);
  assert.ok(Math.abs(Object.values(DEFAULT_WEIGHTS).reduce((s, v) => s + v, 0) - 1) < 1e-9);
});

/* ------------------------------------------------------------------ strategy service */

test('strategy: initialisation builds objectives, uses prior memory and never treats unasked competencies as gaps', () => {
  const bp = makeBlueprint(baseQuestions);
  const state = strategy.initializeStrategy({
    session: makeSession(),
    blueprint: bp,
    candidateContext: { verifiedSkills: [{ name: 'API design' }] },
    longTermContext: { knowledge: [{ concept: 'Databases', status: 'DEMONSTRATED' }] },
  });
  assert.ok(parseStrategyState(state), 'valid against the schema');
  assert.equal(state.objectives.length, 3);
  assert.ok(state.objectives.every((o) => o.status === 'NOT_STARTED' && o.incorrectConcepts.length === 0));
  assert.equal(state.objectives.find((o) => o.competencyId === 'c_a').priorSignal, 'RESUME_ONLY', 'a resume claim is not a demonstration');
  assert.equal(state.difficulty.currentLevel, 3);
  assert.equal(state.timeBudget.reservedWrapUpSeconds, 90);
});

test('strategy: events are idempotent (same key applied twice is a no-op) and versioned', () => {
  const bp = makeBlueprint(baseQuestions);
  const s0 = freshState(bp);
  const event = { kind: 'EVIDENCE', turnNumber: 2, questionId: 'q3', competencyId: 'c_a', ...ev('STRONG') };
  const s1 = strategy.applyStrategyEvent(s0, event);
  const s2 = strategy.applyStrategyEvent(s1, event);
  assert.equal(s1.version, 1);
  assert.deepEqual(s2, s1);
  assert.equal(s1.objectives.find((o) => o.competencyId === 'c_a').answerCount, 1);
});

test('strategy: a dynamic follow-up is registered with id, parent, competency, reason and rubric', () => {
  const bp = makeBlueprint(baseQuestions);
  const s = strategy.applyStrategyEvent(freshState(bp), {
    kind: 'ACTION',
    turnNumber: 3,
    action: 'ASK_FOLLOW_UP',
    isFollowUp: true,
    parentQuestionId: 'q3',
    competencyId: 'c_a',
    followUpType: 'DEEP_DIVE',
    focusConcept: 'token revocation',
    evaluationRubricId: 'rub_q3',
    text: 'How would you revoke a token?',
  });
  const fu = s.dynamicQuestions[0];
  assert.equal(fu.questionId, 'q3#fu1');
  assert.equal(fu.parentQuestionId, 'q3');
  assert.equal(fu.competencyId, 'c_a');
  assert.equal(fu.evaluationRubricId, 'rub_q3');
  assert.ok(fu.expectedConcepts.includes('token revocation'));
  assert.ok(fu.reasonCode);
});

test('strategy: planTurn caps follow-ups by time pressure and briefs the planner without weights or scores', () => {
  const bp = makeBlueprint(baseQuestions);
  let state = freshState(bp);
  state = strategy.applyStrategyEvent(state, { kind: 'EVIDENCE', turnNumber: 2, questionId: 'q3', competencyId: 'c_a', ...ev('ADEQUATE') });
  const session = makeSession({ askedQuestionIds: ['q3'], currentQuestionId: 'q3', currentStageId: 's1', currentStageIndex: 0 });
  const plan = strategy.planTurn({
    session,
    blueprint: bp,
    state,
    timeSnapshot: snap(200),
    currentQuestion: bp.questionPlan[2],
    followUpPolicy: { maxFollowUps: 2 },
  });
  assert.equal(plan.enabled, true);
  assert.ok(plan.followUpPolicy.maxFollowUps <= 1);
  const briefText = JSON.stringify(plan.brief);
  assert.doesNotMatch(briefText, /importance|weight|score|coverage"\s*:/i);
  assert.ok(plan.brief.currentObjective);
});

test('strategy: guided practice keeps blueprint order', () => {
  const bp = makeBlueprint(baseQuestions);
  const session = makeSession({ practiceMode: 'GUIDED_PRACTICE', currentStageId: 's1', currentStageIndex: 0 });
  const plan = strategy.planTurn({ session, blueprint: bp, state: freshState(bp, session), timeSnapshot: snap(), currentQuestion: null, followUpPolicy: null });
  assert.equal(plan.nextQuestion.questionId, 'q1');
  assert.equal(plan.plan.reasonCode, 'GUIDED_PRACTICE_ORDER');
});

test('strategy: the planner may only choose among the allowed questions, and only at a checkpoint', () => {
  const bp = makeBlueprint(baseQuestions);
  const state = { ...freshState(bp), pendingCheckpoint: { type: 'COMPETENCY_SUFFICIENT', turnNumber: 2 } };
  const session = makeSession({ currentStageId: 's1', currentStageIndex: 0 });
  const t = strategy.planTurn({ session, blueprint: bp, state, timeSnapshot: snap(), currentQuestion: null, followUpPolicy: null });
  const alt = t.plan.allowedQuestionIds.find((id) => id !== t.plan.selectedQuestionId);
  assert.ok(alt);
  assert.equal(strategy.resolvePlannerTarget({ strategyTurn: t, proposedQuestionId: alt, blueprint: bp }).overridden, true);
  assert.equal(strategy.resolvePlannerTarget({ strategyTurn: t, proposedQuestionId: 'q4', blueprint: bp }).overridden, false, 'other stage');
  assert.equal(strategy.resolvePlannerTarget({ strategyTurn: t, proposedQuestionId: 'invented', blueprint: bp }).overridden, false);
  const noCp = { ...t, state: { ...t.state, pendingCheckpoint: null } };
  assert.equal(strategy.resolvePlannerTarget({ strategyTurn: noCp, proposedQuestionId: alt, blueprint: bp }).overridden, false);
});

test('strategy: legacy sessions are recovered deterministically from persisted turns', async () => {
  const bp = makeBlueprint(baseQuestions);
  const session = makeSession({ totalTurnCount: 5 });
  const au = { coveredConcepts: ['rest'], missingConcepts: [], incorrectConcepts: [], confidence: 0.9, answerQuality: 'STRONG' };
  const turns = [
    { turnNumber: 1, speaker: 'AI', questionId: 'q3' },
    { turnNumber: 2, speaker: 'CANDIDATE', questionId: 'q3', competencyId: 'c_a', transcriptStatus: 'FINAL' },
    { turnNumber: 3, speaker: 'AI', questionId: 'q2', adaptiveDecision: { intent: 'ANSWER', answerUnderstanding: au } },
    { turnNumber: 4, speaker: 'CANDIDATE', questionId: 'q2', competencyId: 'c_b', transcriptStatus: 'FINAL' },
    { turnNumber: 5, speaker: 'AI', questionId: 'q1', adaptiveDecision: { intent: 'ANSWER', answerUnderstanding: { ...au, answerQuality: 'WEAK' } } },
  ];
  const a = await strategy.recoverStrategyState({ session, blueprint: bp, memory: null, loadTurns: async () => turns });
  const b = await strategy.recoverStrategyState({ session, blueprint: bp, memory: null, loadTurns: async () => turns });
  assert.deepEqual(a, b);
  assert.equal(a.objectives.find((o) => o.competencyId === 'c_a').answerCount, 1);
  assert.equal(a.objectives.find((o) => o.competencyId === 'c_b').answerCount, 1);
  assert.equal(a.checkpoints.at(-1).type, 'RECOVERED_FROM_TURNS');
});

test('strategy: loadStrategyState never throws (corrupt state and failing recovery)', async () => {
  const bp = makeBlueprint(baseQuestions);
  const session = makeSession({ totalTurnCount: 5 });
  const r = await strategy.loadStrategyState({ session, blueprint: bp, memory: { strategy: { garbage: true } }, loadTurns: async () => { throw new Error('db down'); } });
  assert.equal(r.state, null);
  const ok = await strategy.loadStrategyState({ session: makeSession(), blueprint: bp, memory: { strategy: freshState(bp) }, loadTurns: null });
  assert.equal(ok.recovered, false);
  assert.ok(ok.state);
});

test('strategy: candidate view exposes only names and progress', () => {
  const bp = makeBlueprint(baseQuestions);
  const view = strategy.toCandidateView(freshState(bp));
  const text = JSON.stringify(view);
  assert.doesNotMatch(text, /importance|coverage|difficulty|weight|rub_|incorrect/i);
  assert.equal(view.objectives[0].progress, 'NOT_STARTED');
  assert.equal(strategy.toCandidateView(null), null);
});
