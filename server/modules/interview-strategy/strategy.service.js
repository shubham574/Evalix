const env = require('../../config/env');
const { getAllBlueprintQuestions, getQuestionCompetencyId, getNextUnaskedQuestion } = require('../interview-orchestrator/runtime/question-manager');
const { startTimer } = require('../common/observability/metrics');
const { STRATEGY_SCHEMA_VERSION, LIMITS, parseStrategyState, levelOf } = require('./strategy-state.schema');
const tracker = require('./competency-tracker');
const difficulty = require('./difficulty-adapter');
const time = require('./time-budget.service');
const { selectQuestionInStage } = require('./question-selector');

/**
 * Interview Strategy Engine: what Shristi should discover next.
 *
 *   CIM               what is known about the candidate (read once, at initialisation)
 *   strategy (this)   objectives, evidence-based progress, difficulty, time; picks the next
 *                     core question inside the current stage; explains why
 *   Shristi (planner) how to ask it (the same single LLM call per turn; receives a brief)
 *   M5                validates (probe-validator / adaptive-engine) and executes
 *
 * State is SessionMemory.strategy: written in the same transaction as the turn, idempotent per
 * event key, cached in Redis with the CIM working-memory snapshot, recoverable from MongoDB
 * and, for sessions that predate it, from persisted turns.
 * No LLM call is made here.
 */
const PRIORITY_IMPORTANCE = { HIGH: 1, MEDIUM: 0.65, LOW: 0.35 };
const TARGET_COVERAGE = { HIGH: 2, MEDIUM: 1.5, LOW: 1 };
const SIGNIFICANT_CHECKPOINTS = new Set([
  'INTERVIEW_STARTED',
  'COMPETENCY_SUFFICIENT',
  'SIGNIFICANT_SKILL_DEMONSTRATED',
  'PROJECT_EXPERIENCE_REVEALED',
  'CONTRADICTION',
  'INCORRECT_EXPLANATION',
  'DIFFICULTY_RECALIBRATED',
  'STAGE_CHANGED',
  'HALF_TIME',
  'THREE_QUARTER_TIME',
  'CLOSING_SOON',
]);

const isEnabled = () => env.INTERVIEW_STRATEGY_ENABLED;
const bounded = (list, max) => (list.length > max ? list.slice(list.length - max) : list);
const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/* ------------------------------------------------------------------ CIM prior */

const WORD = /[\p{L}\p{N}][\p{L}\p{N}.+#-]*/gu;
const STOP = new Set(['and', 'the', 'for', 'with', 'of', 'in', 'on', 'to', 'skills', 'skill', 'knowledge', 'experience', 'design', 'engineering', 'development', 'software', 'general', 'basics', 'fundamentals']);
const tokens = (text) => {
  const out = new Set();
  for (const m of String(text || '').toLowerCase().matchAll(WORD)) {
    const w = m[0].replace(/[.-]+$/, '');
    if (w.length >= 2 && !STOP.has(w)) out.add(w);
  }
  return out;
};
const overlaps = (a, b) => {
  for (const t of a) if (b.has(t)) return true;
  return false;
};

/**
 * What earlier interviews (bounded CIM longTermContext) and the resume say about a competency.
 * Earlier evidence changes PRIORITIES only; it never adds coverage in this interview.
 */
const priorFor = (competency, { longTermContext, resumeSkills }) => {
  const terms = tokens(`${competency.name || ''} ${competency.description || ''}`);
  if (!terms.size) return { priorSignal: 'NONE', priorNotes: [], memoryHooks: 0 };
  const ltc = longTermContext || {};
  const notes = [];
  let signal = 'NONE';
  const clar = (ltc.openClarifications || []).find((c) => overlaps(tokens(c.subject), terms));
  const known = (ltc.knowledge || []).filter((k) => overlaps(tokens(k.subject), terms));
  if (clar) {
    signal = 'OPEN_CLARIFICATION';
    notes.push(`Earlier statements about ${clean(clar.subject, 60)} disagreed.`);
  } else if (known.some((k) => ['KNOWLEDGE_GAP', 'MISCONCEPTION'].includes(k.type))) {
    signal = 'PREVIOUS_GAP';
  } else if (known.some((k) => k.status === 'DEMONSTRATED')) {
    signal = 'PREVIOUSLY_DEMONSTRATED';
  } else if (known.some((k) => k.status === 'PARTIALLY_DEMONSTRATED')) {
    signal = 'PREVIOUSLY_PARTIAL';
  } else if ((resumeSkills || []).some((s) => overlaps(tokens(s), terms))) {
    signal = 'RESUME_ONLY';
  }
  for (const k of known.slice(0, 2)) notes.push(`Earlier interview: ${clean(k.subject, 60)} — ${k.status}.`);
  const hooks =
    (ltc.episodes || []).filter((e) => overlaps(tokens(`${e.title} ${(e.technologies || []).join(' ')}`), terms)).length +
    (ltc.procedures || []).filter((p) => overlaps(tokens(`${p.name} ${p.task}`), terms)).length;
  return { priorSignal: signal, priorNotes: notes.slice(0, LIMITS.priorNotes), memoryHooks: hooks };
};

/* ------------------------------------------------------------------ init */

/**
 * Build the initial strategy for a session (pure).
 * @param {{ session:object, blueprint:object, candidateContext?:object, longTermContext?:object }} args
 */
const initializeStrategy = ({ session, blueprint, candidateContext = null, longTermContext = null }) => {
  const mode = session.practiceMode || 'REALISTIC_MOCK';
  const seniority = blueprint.seniorityLevel || session.seniorityLevel || null;
  const startLevel = difficulty.initialLevelFor(seniority);
  const bounds = difficulty.boundsFor(mode, startLevel);
  const questions = getAllBlueprintQuestions(blueprint);
  const resumeSkills = (candidateContext?.verifiedSkills || []).map((s) => s.name).filter(Boolean);
  let competencies = Array.isArray(blueprint.competencies) ? blueprint.competencies : [];
  if (mode === 'FOCUSED_SKILL_PRACTICE' && session.focusedCompetencyId) {
    competencies = competencies.filter((c) => c.competencyId === session.focusedCompetencyId);
  }
  const objectives = competencies.map((c) => {
    const qIds = questions.filter((q) => (q.competencyIds || [getQuestionCompetencyId(q)]).includes(c.competencyId)).map((q) => q.questionId);
    const priority = ['HIGH', 'MEDIUM', 'LOW'].includes(c.priority) ? c.priority : c.requirementType === 'MUST_HAVE' ? 'HIGH' : 'MEDIUM';
    const weight = Number(c.weight);
    let importance = PRIORITY_IMPORTANCE[priority];
    if (c.requirementType === 'MUST_HAVE') importance += 0.05;
    if (c.hasEvidenceGap) importance += 0.1;
    if (Number.isFinite(weight) && weight > 0 && weight <= 1) importance = 0.7 * importance + 0.3 * weight * competencies.length;
    const target = Math.max(0.75, Math.min(TARGET_COVERAGE[priority], Math.max(1, qIds.length) * 1.25));
    return {
      competencyId: c.competencyId,
      name: clean(c.name || c.title || c.competencyId, 120),
      priority,
      importance: Math.round(Math.min(1, Math.max(0, importance)) * 100) / 100,
      targetCoverage: target,
      questionIds: qIds,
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
      difficultyLevel: startLevel,
      difficultyWindow: [],
      answersSinceDifficultyChange: 0,
      lastProbe: null,
      ...priorFor(c, { longTermContext, resumeSkills }),
      updatedAtTurn: 0,
    };
  });
  return {
    schemaVersion: STRATEGY_SCHEMA_VERSION,
    version: 0,
    status: 'INITIALIZED',
    mode,
    seniorityLevel: seniority,
    objectives,
    difficulty: { currentLevel: startLevel, ...bounds, window: [], answersSinceChange: 0, recentPerformanceTrend: 'UNKNOWN', lastChange: null },
    timeBudget: time.initTimeBudget({ totalSeconds: blueprint.totalDurationSeconds || session.totalDurationSeconds }),
    currentFocus: null,
    nextObjective: null,
    dynamicQuestions: [],
    checkpoints: [{ type: 'INTERVIEW_STARTED', turnNumber: 0, competencyId: null, detail: `${objectives.length} objectives` }],
    pendingCheckpoint: null,
    timeCheckpointsPassed: [],
    appliedKeys: [],
    lastAppliedTurnNumber: 0,
  };
};

/* ------------------------------------------------------------------ events */

const addCheckpoint = (state, type, turnNumber, competencyId, detail) => {
  state.checkpoints = bounded([...state.checkpoints, { type, turnNumber, competencyId: competencyId || null, detail: clean(detail, 160) }], LIMITS.checkpoints);
};

/**
 * Apply one strategy event (pure, idempotent by key). Event kinds:
 *  EVIDENCE: a finalised candidate answer with the planner's (or Live's) answer insights
 *  ACTION:   the interviewer action M5 executed (follow-up / next question / stage / wrap-up)
 * @returns {object} new state (unchanged object when the key was already applied)
 */
const applyStrategyEvent = (stateIn, event) => {
  if (!stateIn || !event) return stateIn;
  const key = event.key || `${event.kind}:${event.turnNumber}`;
  if (stateIn.appliedKeys.includes(key)) return stateIn;
  const state = structuredClone(stateIn);
  const t = event.turnNumber || 0;

  if (event.kind === 'EVIDENCE') {
    const idx = state.objectives.findIndex((o) => o.competencyId === event.competencyId);
    if (idx >= 0) {
      const { objective, events, classification } = tracker.applyAnswerEvidence(state.objectives[idx], {
        turnNumber: t,
        questionId: event.questionId,
        intent: event.intent,
        answerUnderstanding: event.answerUnderstanding,
        transcriptStatus: event.transcriptStatus,
        source: event.source,
      });
      let o = objective;
      if (classification.usable) {
        // Per-competency and overall difficulty from rated evidence only.
        const ev = { quality: classification.quality, rated: classification.rated, plannerHint: event.plannerHint, questionLevel: event.questionLevel || null };
        const compTrack = difficulty.adaptLevel(
          { level: o.difficultyLevel, window: o.difficultyWindow, answersSinceChange: o.answersSinceDifficultyChange },
          ev,
          state.difficulty
        );
        o = { ...o, difficultyLevel: compTrack.level, difficultyWindow: compTrack.window, answersSinceDifficultyChange: compTrack.answersSinceChange };
        const g = difficulty.adaptLevel(
          { level: state.difficulty.currentLevel, window: state.difficulty.window, answersSinceChange: state.difficulty.answersSinceChange },
          ev,
          state.difficulty
        );
        if (g.change !== 0) {
          state.difficulty.lastChange = { from: state.difficulty.currentLevel, to: g.level, reasonCode: g.reasonCode, turnNumber: t };
          events.push({ type: 'DIFFICULTY_RECALIBRATED', detail: `${state.difficulty.currentLevel}->${g.level} ${g.reasonCode}` });
        }
        state.difficulty.currentLevel = g.level;
        state.difficulty.window = g.window;
        state.difficulty.answersSinceChange = g.answersSinceChange;
        state.difficulty.recentPerformanceTrend = difficulty.trendOf(g.window);
        o.lastProbe = difficulty.probeRecommendation(
          {
            intent: event.intent,
            quality: classification.quality,
            confident: classification.confident,
            incorrect: (event.answerUnderstanding?.incorrectConcepts || []).length > 0,
            missing: (event.answerUnderstanding?.missingConcepts || []).length > 0,
          },
          state.mode
        );
      } else if (classification.reason === 'TRANSCRIPT_NOT_FINAL' || classification.reason === 'LOW_CONFIDENCE') {
        o = { ...o, lastProbe: 'CLARIFY_FIRST' };
      }
      state.objectives[idx] = o;
      for (const e of events) addCheckpoint(state, e.type, t, o.competencyId, e.detail);
    }
    if ((event.candidateClaims || []).length) {
      addCheckpoint(state, 'PROJECT_EXPERIENCE_REVEALED', t, event.competencyId, clean(event.candidateClaims[0]?.summary || event.candidateClaims[0], 120));
    }
  }

  if (event.kind === 'ACTION') {
    const comp = event.competencyId || null;
    if (event.isFollowUp && event.parentQuestionId) {
      const o = state.objectives.find((x) => x.competencyId === comp);
      const n = state.dynamicQuestions.filter((d) => d.parentQuestionId === event.parentQuestionId).length + 1;
      state.dynamicQuestions = bounded(
        [
          ...state.dynamicQuestions,
          {
            questionId: `${event.parentQuestionId}#fu${n}`,
            parentQuestionId: event.parentQuestionId,
            competencyId: comp,
            reasonCode: event.focusConcept ? 'PROBE_CONCEPT_FROM_ANSWER' : `FOLLOW_UP_${event.followUpType || 'DEPTH'}`,
            followUpType: event.followUpType || 'NONE',
            focusConcept: event.focusConcept ? clean(event.focusConcept, 120) : null,
            expectedConcepts: event.focusConcept ? [clean(event.focusConcept, 120)] : (o?.unresolvedConcepts || []).slice(0, 3),
            evaluationRubricId: event.evaluationRubricId || null,
            text: clean(event.text, 400),
            turnNumber: t,
          },
        ],
        LIMITS.dynamicQuestions
      );
    }
    if (event.plan && event.isNewCoreQuestion) {
      state.currentFocus = {
        turnNumber: t,
        competencyId: event.plan.competencyId || comp,
        questionId: event.plan.selectedQuestionId || event.questionId || null,
        objective: event.plan.objective,
        reasonCode: event.plan.reasonCode,
        recommendedDifficulty: event.plan.recommendedDifficulty ?? null,
        allowedQuestionIds: event.plan.allowedQuestionIds || [],
      };
    }
    if (event.nextPlan) {
      state.nextObjective = {
        turnNumber: t,
        competencyId: event.nextPlan.competencyId || null,
        questionId: event.nextPlan.selectedQuestionId || null,
        objective: event.nextPlan.objective,
        reasonCode: event.nextPlan.reasonCode,
        recommendedDifficulty: event.nextPlan.recommendedDifficulty ?? null,
        allowedQuestionIds: event.nextPlan.allowedQuestionIds || [],
      };
    }
    if (event.stageChanged) addCheckpoint(state, 'STAGE_CHANGED', t, comp, event.stageId || '');
    for (const name of time.crossedTimeCheckpoints(event.timeSnapshot, state.timeCheckpointsPassed)) {
      state.timeCheckpointsPassed = [...state.timeCheckpointsPassed, name];
      addCheckpoint(state, name, t, null, `${event.timeSnapshot.remainingSessionSeconds}s remaining`);
    }
    if (event.action === 'WRAP_UP_INTERVIEW' || event.sessionWillComplete) state.status = 'COMPLETED';
    // A checkpoint raised during this exchange is shown to the planner on the NEXT turn.
    const fresh = state.checkpoints.filter((c) => c.turnNumber >= t - 1 && SIGNIFICANT_CHECKPOINTS.has(c.type) && c.type !== 'INTERVIEW_STARTED');
    state.pendingCheckpoint = fresh.length ? fresh[fresh.length - 1] : null;
  }

  if (state.status !== 'COMPLETED') state.status = state.pendingCheckpoint ? 'ADAPTING' : 'ACTIVE';
  state.appliedKeys = bounded([...state.appliedKeys, key], LIMITS.appliedKeys);
  state.lastAppliedTurnNumber = Math.max(state.lastAppliedTurnNumber, t);
  state.version += 1;
  return state;
};

/* ------------------------------------------------------------------ per-turn plan */

/** Unasked HIGH-priority questions of competencies that still need evidence (all stages). */
const remainingHighValueQuestions = (session, blueprint, state) => {
  const asked = new Set(session.askedQuestionIds || []);
  const open = new Set(state.objectives.filter((o) => o.priority === 'HIGH' && o.status !== 'SUFFICIENT').map((o) => o.competencyId));
  return getAllBlueprintQuestions(blueprint).filter((q) => !asked.has(q.questionId) && open.has(getQuestionCompetencyId(q)));
};

/**
 * Everything the turn path needs from the strategy, computed once per turn (no I/O).
 * @returns {{ enabled:boolean, state:object|null, nextQuestion:object|null, plan:object|null,
 *             followUpPolicy:object, brief:object|null, selectForStage:(stageId:string)=>object|null }}
 */
const planTurn = ({ session, blueprint, state, timeSnapshot, currentQuestion, followUpPolicy }) => {
  const stageId = session.currentStageId;
  const orderOnly = (sid) => getNextUnaskedQuestion(session, blueprint, sid);
  if (!isEnabled() || !state) {
    return { enabled: false, state: null, nextQuestion: stageId ? orderOnly(stageId) : null, plan: null, followUpPolicy, brief: null, selectForStage: orderOnly, stagePlans: {} };
  }
  const stop = startTimer('strategy.plan');
  // Guided practice keeps the M8 learning sequence (blueprint order).
  const reorder = state.mode !== 'GUIDED_PRACTICE';
  const stagePlans = {};
  const selectForStage = (sid) => {
    if (!reorder) return orderOnly(sid);
    const sel = selectQuestionInStage({ session, blueprint, state, timeSnapshot, stageId: sid, mode: state.mode });
    stagePlans[sid] = sel.plan;
    return sel.question;
  };
  let selection = { question: null, plan: null };
  if (stageId && reorder) {
    selection = selectQuestionInStage({ session, blueprint, state, timeSnapshot, stageId, mode: state.mode });
  } else if (stageId) {
    const q = orderOnly(stageId);
    selection = {
      question: q,
      plan: { stageId, selectedQuestionId: q?.questionId || null, competencyId: getQuestionCompetencyId(q), reasonCode: 'GUIDED_PRACTICE_ORDER', objective: 'Follow the guided learning sequence', allowedQuestionIds: [], ranking: [], rejected: [], recommendedDifficulty: null, reordered: false },
    };
  }

  const currentComp = getQuestionCompetencyId(currentQuestion);
  const currentObjective = state.objectives.find((o) => o.competencyId === currentComp) || null;
  const pressure = time.timePressure({ remainingHighValueQuestions: remainingHighValueQuestions(session, blueprint, state), timeSnapshot, budget: state.timeBudget });
  const allowance = time.followUpAllowance({
    policyMax: followUpPolicy?.maxFollowUps ?? 0,
    objective: currentObjective,
    pressure,
    otherHighPriorityNotStarted: state.objectives.some((o) => o.priority === 'HIGH' && o.status === 'NOT_STARTED' && o.competencyId !== currentComp),
  });
  const plan = selection.plan ? { ...selection.plan, timePressure: pressure, followUpAllowance: allowance } : null;
  const brief = buildPlannerBrief({ state, currentObjective, plan, allowance, pressure });
  stop({ reordered: Boolean(plan?.reordered) });
  return {
    enabled: true,
    state,
    nextQuestion: selection.question,
    plan,
    followUpPolicy: { ...(followUpPolicy || {}), maxFollowUps: Math.min(followUpPolicy?.maxFollowUps ?? 0, allowance.maxFollowUps) },
    brief,
    selectForStage,
    stagePlans,
  };
};

/**
 * Compact strategy brief for Shristi's existing planner prompt (and the Live context). Names
 * and statuses only: no weights, no scores, no rubric content.
 */
const buildPlannerBrief = ({ state, currentObjective, plan, allowance, pressure }) => {
  const open = state.objectives
    .filter((o) => o.status !== 'SUFFICIENT')
    .sort((a, b) => b.importance - a.importance)
    .slice(0, 4)
    .map((o) => `${o.name} (${o.priority}, ${o.status.toLowerCase().replace(/_/g, ' ')})`);
  return {
    currentObjective: currentObjective
      ? {
          competency: currentObjective.name,
          status: currentObjective.status,
          demonstrated: currentObjective.demonstratedConcepts.slice(-4),
          stillOpen: currentObjective.unresolvedConcepts.slice(-3),
          incorrectSoFar: currentObjective.incorrectConcepts.filter((c) => !tracker.has(currentObjective.correctedConcepts, c)).slice(-2),
          howToProbe: currentObjective.lastProbe ? difficulty.PROBE_TEXT[currentObjective.lastProbe] : null,
          difficulty: difficulty.LEVEL_NAMES[currentObjective.difficultyLevel - 1],
          earlierInterviews: currentObjective.priorNotes,
        }
      : null,
    openObjectives: open,
    followUpsAllowedHere: allowance.maxFollowUps,
    followUpLimitReason: allowance.reasonCode === 'POLICY' ? null : allowance.reasonCode,
    nextQuestionWhy: plan ? plan.reasonCode : null,
    timePressure: pressure >= 1 ? 'HIGH' : pressure >= 0.7 ? 'MEDIUM' : 'LOW',
    checkpoint: state.pendingCheckpoint ? `${state.pendingCheckpoint.type}: ${state.pendingCheckpoint.detail}` : null,
    alternativeQuestionIds: state.pendingCheckpoint && plan ? plan.allowedQuestionIds : [],
  };
};

const STRATEGY_RULES = [
  'INTERVIEW STRATEGY (from the strategy engine; follow it, word it naturally, never mention it):',
  '- currentObjective tells you what is still unknown about this competency. When you ask a follow-up, target stillOpen / incorrectSoFar concepts and follow howToProbe; set decision.focusConcept to the concept you are probing.',
  '- followUpsAllowedHere is the hard follow-up budget for this question; when it is 0, move on.',
  '- NEXT_QUESTION was chosen for the reason in nextQuestionWhy. Only when a checkpoint is present may you instead set decision.targetQuestionId to one of alternativeQuestionIds, if the conversation clearly makes it the better next question.',
  '- Never tell the candidate about objectives, coverage, difficulty levels or time pressure.',
];

/**
 * At a checkpoint the planner may pick among the engine's top allowed questions. Returns the
 * question to use (the engine's choice unless a valid alternative was proposed).
 */
const resolvePlannerTarget = ({ strategyTurn, proposedQuestionId, blueprint }) => {
  const plan = strategyTurn?.plan;
  if (!strategyTurn?.enabled || !plan || !proposedQuestionId || !strategyTurn.state?.pendingCheckpoint) return { question: strategyTurn?.nextQuestion || null, overridden: false };
  if (proposedQuestionId === plan.selectedQuestionId || !plan.allowedQuestionIds.includes(proposedQuestionId)) {
    return { question: strategyTurn.nextQuestion, overridden: false };
  }
  const q = getAllBlueprintQuestions(blueprint).find((x) => x.questionId === proposedQuestionId) || null;
  return q ? { question: q, overridden: true } : { question: strategyTurn.nextQuestion, overridden: false };
};

/* ------------------------------------------------------------------ recovery */

/**
 * Strategy for a session whose SessionMemory has none (created before the engine, or while it
 * was disabled), or whose stored state does not parse: initialise from the blueprint and
 * replay candidate evidence from the persisted turns (oldest first). Deterministic.
 * @param {{ session:object, blueprint:object, memory:object|null, loadTurns:()=>Promise<object[]>, candidateContext?:object }} args
 */
const recoverStrategyState = async ({ session, blueprint, memory, loadTurns, candidateContext = null }) => {
  let state = initializeStrategy({ session, blueprint, candidateContext, longTermContext: memory?.longTermContext || null });
  if ((session.totalTurnCount || 0) <= 1 || !loadTurns) return state;
  const turns = await loadTurns();
  const questionById = new Map(getAllBlueprintQuestions(blueprint).map((q) => [q.questionId, q]));
  const byNumber = new Map(turns.map((t) => [t.turnNumber, t]));
  for (const t of turns) {
    if (t.speaker !== 'CANDIDATE') continue;
    const ai = byNumber.get(t.turnNumber + 1);
    const au = ai?.adaptiveDecision?.answerUnderstanding;
    if (!au) continue;
    state = applyStrategyEvent(state, {
      kind: 'EVIDENCE',
      turnNumber: t.turnNumber,
      questionId: t.questionId,
      competencyId: t.competencyId,
      intent: ai.adaptiveDecision.intent || 'ANSWER',
      answerUnderstanding: au,
      transcriptStatus: t.transcriptStatus,
      source: 'PLANNER',
      plannerHint: ai.adaptiveDecision.difficultyAdjustment,
      questionLevel: levelOf(questionById.get(t.questionId)?.difficulty),
    });
  }
  return { ...state, checkpoints: [...state.checkpoints, { type: 'RECOVERED_FROM_TURNS', turnNumber: session.totalTurnCount, competencyId: null, detail: `${turns.length} turns replayed` }].slice(-LIMITS.checkpoints) };
};

/** Load the stored state, or recover it. Never throws: a failure means "no strategy this turn". */
const loadStrategyState = async ({ session, blueprint, memory, loadTurns, candidateContext }) => {
  if (!isEnabled()) return { state: null, recovered: false };
  const parsed = parseStrategyState(memory?.strategy);
  if (parsed) return { state: parsed, recovered: false };
  try {
    return { state: await recoverStrategyState({ session, blueprint, memory, loadTurns, candidateContext }), recovered: true };
  } catch (err) {
    console.warn(`[strategy] recovery failed for session ${session.sessionId}: ${err.message}`);
    return { state: null, recovered: false };
  }
};

/* ------------------------------------------------------------------ candidate-safe view */

/** No weights, scores, rubrics, concepts judged incorrect or internal reasoning. */
const toCandidateView = (state) =>
  state
    ? {
        status: state.status,
        objectives: state.objectives.map((o) => ({
          competency: o.name,
          progress: o.status === 'NOT_STARTED' ? 'NOT_STARTED' : o.status === 'SUFFICIENT' ? 'COVERED' : 'IN_PROGRESS',
          questionsDiscussed: o.answerCount,
        })),
        currentFocus: state.currentFocus ? { competency: state.objectives.find((o) => o.competencyId === state.currentFocus.competencyId)?.name || null } : null,
      }
    : null;

module.exports = {
  isEnabled,
  initializeStrategy,
  applyStrategyEvent,
  planTurn,
  buildPlannerBrief,
  resolvePlannerTarget,
  recoverStrategyState,
  loadStrategyState,
  toCandidateView,
  priorFor,
  STRATEGY_RULES,
};
