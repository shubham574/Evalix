const env = require('../../config/env');
const { getOrderedQuestionsForStage, getQuestionCompetencyId } = require('../interview-orchestrator/runtime/question-manager');
const { levelOf } = require('./strategy-state.schema');
const { fitOf } = require('./time-budget.service');
const { has } = require('./competency-tracker');

/**
 * Chooses the next core question INSIDE the current stage of the approved blueprint.
 * It never invents questions and never leaves the stage: stage order, follow-up caps and
 * action legality stay with M5 (adaptive-engine + probe-validator).
 *
 * 1. Hard eligibility (any failure excludes the question, with a recorded reason):
 *    ALREADY_ASKED / COMPLETED / SKIPPED (session is authoritative), WRONG_STAGE,
 *    ORDER_PINNED (introduction-type questions keep their blueprint position),
 *    OUTSIDE_FOCUS (focused practice), PREREQUISITE_UNRESOLVED (an advanced question while
 *    the competency has an open incorrect concept and an easier unasked question exists),
 *    COMPETENCY_ALREADY_SUFFICIENT (realistic mock: the competency has enough evidence, the
 *    question is LOW priority or below the demonstrated level, and an important competency is
 *    still uncovered), ABOVE_DEMONSTRATED_LEVEL (realistic mock, non-HIGH priority, 3+ levels
 *    above the evidence so far),
 *    DOES_NOT_FIT_TIME (does not fit; HIGH priority only needs its core answer to fit).
 * 2. Ranking: score = sum(weight_i * component_i), each component in [0, 1]:
 *    relevance     question priority + link to job requirements
 *    importance    competency importance (blueprint priority, must-have, evidence gap)
 *    coverageGap   1 - coverage/target (0 once SUFFICIENT)
 *    uncertainty   NEEDS_FOLLOW_UP 1; open clarification / resume-only / earlier gap 0.6;
 *                  in progress 0.3
 *    difficultyFit 1 - |question level - competency level| / 4
 *    memory        relevant earlier episode/procedure for experience-type questions
 *    timeFit       FIT 1, TIGHT 0.4
 *    order         1 - index/n (blueprint order as the tie-breaker)
 * With equal metadata and no evidence every component except `order` is equal, so the
 * blueprint order is reproduced exactly. Weights are configurable (INTERVIEW_STRATEGY_WEIGHTS)
 * so they can be benchmarked; see docs for the measured defaults.
 */
const DEFAULT_WEIGHTS = Object.freeze({
  relevance: 0.15,
  importance: 0.2,
  coverageGap: 0.2,
  uncertainty: 0.1,
  difficultyFit: 0.1,
  memory: 0.05,
  timeFit: 0.05,
  order: 0.15,
});

let cachedWeights = null;
const getWeights = () => {
  if (cachedWeights) return cachedWeights;
  let override = {};
  try {
    override = env.INTERVIEW_STRATEGY_WEIGHTS ? JSON.parse(env.INTERVIEW_STRATEGY_WEIGHTS) : {};
  } catch {
    override = {};
  }
  const merged = { ...DEFAULT_WEIGHTS };
  for (const [k, v] of Object.entries(override)) if (k in merged && Number.isFinite(Number(v)) && Number(v) >= 0) merged[k] = Number(v);
  cachedWeights = Object.freeze(merged);
  return cachedWeights;
};
const resetWeightsCache = () => {
  cachedWeights = null;
};

const PRIORITY = { HIGH: 1, MEDIUM: 0.6, LOW: 0.3 };
const EXPERIENCE_TYPES = new Set(['PROJECT_DEEP_DIVE', 'EXPERIENCE_VALIDATION', 'EXPERIENCE_DEEP_DIVE', 'PRACTICAL_TASK', 'PROBLEM_SOLVING', 'BEHAVIOURAL', 'BEHAVIORAL', 'SITUATIONAL']);
const isPinned = (q) => ['INTRODUCTION'].includes(q.questionType) || q.questionCategory === 'INTRODUCTION';
const r2 = (n) => Math.round(n * 1000) / 1000;

const uncertaintyOf = (o) => {
  if (!o) return 0;
  if (o.status === 'NEEDS_FOLLOW_UP') return 1;
  if (!o.answerCount && ['OPEN_CLARIFICATION', 'RESUME_ONLY', 'PREVIOUS_GAP', 'PREVIOUSLY_PARTIAL'].includes(o.priorSignal)) return 0.6;
  if (o.status === 'IN_PROGRESS') return 0.3;
  return 0;
};

const reasonCodeFor = (o) => {
  if (!o) return 'BLUEPRINT_ORDER';
  if (o.status === 'NEEDS_FOLLOW_UP') return 'COMPETENCY_NEEDS_CLARIFICATION';
  if (o.status === 'NOT_STARTED') {
    if (o.priorSignal === 'OPEN_CLARIFICATION') return 'EARLIER_STATEMENTS_NEED_CLARIFICATION';
    if (o.priorSignal === 'RESUME_ONLY') return 'RESUME_CLAIM_NOT_YET_DEMONSTRATED';
    return o.importance >= 0.8 ? 'IMPORTANT_COMPETENCY_NOT_ESTABLISHED' : 'COMPETENCY_NOT_STARTED';
  }
  if (o.status === 'IN_PROGRESS') return 'COMPETENCY_IN_PROGRESS';
  return 'REMAINING_BLUEPRINT_QUESTION';
};

/**
 * @param {{ session:object, blueprint:object, state:object|null, timeSnapshot:object, stageId:string,
 *           mode?:string, weights?:object }} args
 * @returns {{ question:object|null, plan:object }}
 */
const selectQuestionInStage = ({ session, blueprint, state, timeSnapshot, stageId, mode = 'REALISTIC_MOCK', weights = null }) => {
  const stageEntry = (session.stageProgress || []).find((s) => s.stageId === stageId);
  const ordered = getOrderedQuestionsForStage(blueprint, stageId, stageEntry);
  const asked = new Set(session.askedQuestionIds || []);
  const completed = new Set(session.completedQuestionIds || []);
  const skipped = new Set(session.skippedQuestionIds || []);
  const objectives = new Map((state?.objectives || []).map((o) => [o.competencyId, o]));
  const W = weights || getWeights();
  const rejected = [];
  const eligible = [];

  const firstPinned = ordered.find((q) => isPinned(q) && !asked.has(q.questionId));
  // Realistic mocks spend time where evidence is still missing: an important competency that
  // is not yet covered (anywhere in the interview) justifies leaving low-value questions out.
  const realistic = mode === 'REALISTIC_MOCK';
  const openHighElsewhere = (compId) =>
    (state?.objectives || []).some((x) => x.competencyId !== compId && x.priority === 'HIGH' && x.status !== 'SUFFICIENT');
  const hasEvidence = (o) => (o?.answerCount || 0) > 0 || (state?.difficulty?.window || []).length >= 2;
  const effectiveLevel = (o) => (o && o.answerCount > 0 ? o.difficultyLevel : state?.difficulty?.currentLevel ?? 3);
  ordered.forEach((q, index) => {
    const id = q.questionId;
    const compId = getQuestionCompetencyId(q);
    const o = objectives.get(compId) || null;
    let reason = null;
    if (asked.has(id)) reason = 'ALREADY_ASKED';
    else if (completed.has(id)) reason = 'COMPLETED';
    else if (skipped.has(id)) reason = 'SKIPPED';
    else if (q.stageId && q.stageId !== stageId) reason = 'WRONG_STAGE';
    else if (firstPinned && id !== firstPinned.questionId) reason = 'ORDER_PINNED';
    else if (mode === 'FOCUSED_SKILL_PRACTICE' && session.focusedCompetencyId && !(q.competencyIds || [compId]).includes(session.focusedCompetencyId)) reason = 'OUTSIDE_FOCUS';
    else if (
      o &&
      levelOf(q.difficulty) >= 4 &&
      o.incorrectConcepts.some((c) => !has(o.correctedConcepts, c)) &&
      ordered.some((other) => other !== q && !asked.has(other.questionId) && getQuestionCompetencyId(other) === compId && levelOf(other.difficulty) < levelOf(q.difficulty))
    ) {
      reason = 'PREREQUISITE_UNRESOLVED';
    } else if (
      realistic &&
      o &&
      o.status === 'SUFFICIENT' &&
      (q.priority === 'LOW' || (q.priority !== 'HIGH' && levelOf(q.difficulty) < effectiveLevel(o))) &&
      openHighElsewhere(compId)
    ) {
      // Enough evidence already, and this question is below the demonstrated level / low value.
      reason = 'COMPETENCY_ALREADY_SUFFICIENT';
    } else if (realistic && o && q.priority !== 'HIGH' && hasEvidence(o) && levelOf(q.difficulty) - effectiveLevel(o) >= 3) {
      // Far above what the candidate has shown so far: not a fair or useful question now.
      reason = 'ABOVE_DEMONSTRATED_LEVEL';
    }
    const time = fitOf(q, timeSnapshot, state?.timeBudget);
    // HIGH priority may start without its follow-up budget, but the core answer itself
    // (response + thinking) must still fit before the wrap-up reserve.
    const coreSeconds = (Number(q.expectedResponseSeconds) || 120) + (Number(q.thinkingAllowanceSeconds) || 15);
    if (!reason && time.fit === 'NO_FIT' && !(q.priority === 'HIGH' && coreSeconds <= time.usable)) reason = 'DOES_NOT_FIT_TIME';
    if (reason) {
      if (reason !== 'ALREADY_ASKED') rejected.push({ questionId: id, reason });
      return;
    }
    const qLevel = levelOf(q.difficulty);
    const oLevel = o?.difficultyLevel ?? state?.difficulty?.currentLevel ?? 3;
    const components = {
      relevance: (PRIORITY[q.priority] ?? 0.6) * 0.7 + ((q.requirementIds || []).length ? 0.3 : 0.15),
      importance: o?.importance ?? 0.5,
      coverageGap: !o ? 0.5 : o.status === 'SUFFICIENT' ? 0 : 1 - Math.min(1, o.coverage / Math.max(0.01, o.targetCoverage)),
      uncertainty: uncertaintyOf(o),
      difficultyFit: 1 - Math.abs(qLevel - oLevel) / 4,
      memory: o && o.memoryHooks > 0 && EXPERIENCE_TYPES.has(q.questionType) ? 1 : 0,
      timeFit: time.fit === 'FIT' ? 1 : 0.4,
      order: 1 - index / Math.max(1, ordered.length),
    };
    const score = Object.entries(components).reduce((sum, [k, v]) => sum + (W[k] ?? 0) * v, 0);
    eligible.push({ question: q, objective: o, score, components, index, fit: time.fit });
  });

  eligible.sort((a, b) => b.score - a.score || a.index - b.index);
  const top = eligible[0] || null;
  const firstInOrder = eligible.slice().sort((a, b) => a.index - b.index)[0] || null;
  const plan = {
    stageId,
    selectedQuestionId: top?.question.questionId || null,
    competencyId: top ? getQuestionCompetencyId(top.question) : null,
    objective: top
      ? top.objective
        ? `${top.objective.status === 'NEEDS_FOLLOW_UP' ? 'Clarify' : 'Assess'} ${top.objective.name}${top.objective.unresolvedConcepts[0] ? ` (open: ${top.objective.unresolvedConcepts[0]})` : ''}`
        : 'Continue the blueprint'
      : 'No eligible question in this stage',
    reasonCode: top ? reasonCodeFor(top.objective) : rejected.some((r) => r.reason === 'DOES_NOT_FIT_TIME') ? 'REMAINING_QUESTIONS_DO_NOT_FIT_TIME' : 'STAGE_EXHAUSTED',
    reordered: Boolean(top && firstInOrder && top !== firstInOrder),
    recommendedDifficulty: top ? top.objective?.difficultyLevel ?? state?.difficulty?.currentLevel ?? null : null,
    allowedQuestionIds: eligible.slice(0, 3).map((e) => e.question.questionId),
    ranking: eligible.slice(0, 5).map((e) => ({
      questionId: e.question.questionId,
      score: r2(e.score),
      components: Object.fromEntries(Object.entries(e.components).map(([k, v]) => [k, r2(v)])),
    })),
    rejected: rejected.slice(0, 10),
  };
  return { question: top?.question || null, plan };
};

module.exports = { selectQuestionInStage, DEFAULT_WEIGHTS, getWeights, resetWeightsCache };
