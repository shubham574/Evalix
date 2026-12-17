const { z } = require('zod');

/**
 * Interviewer action vocabulary. These are the ONLY state-changing actions the LLM may
 * propose; the deterministic adaptive engine validates every proposal before execution.
 */
const INTERVIEWER_ACTIONS = [
  'ASK_FOLLOW_UP',
  'MOVE_NEXT_QUESTION',
  'ADVANCE_STAGE',
  'CLARIFY_OR_REPEAT', // stay on the current question: rephrase, repeat, answer a candidate question, steer back
  'PAUSE_FOR_THINKING',
  'WRAP_UP_INTERVIEW',
];

const FOLLOW_UP_TYPES = [
  'CLARIFICATION',
  'TECHNICAL_DEPTH',
  'DEPTH_PROBE',
  'DEEP_DIVE',
  'ARCHITECTURE',
  'TRADE_OFF',
  'TRADEOFF_PROBE',
  'PERSONAL_CONTRIBUTION',
  'CHALLENGE',
  'PROBLEM_SOLVING',
  'PERFORMANCE',
  'SECURITY',
  'SCALABILITY',
  'EXAMPLE_PROBE',
  'EDGE_CASE_PROBE',
  'NONE',
];

/**
 * Semantic conversational intent of the candidate's utterance (turn planner output).
 */
const TURN_INTENTS = [
  'ANSWER',
  'PARTIAL_ANSWER',
  'DONT_KNOW',
  'ASK_CLARIFICATION',
  'REQUEST_REPEAT',
  'REQUEST_HINT',
  'CANDIDATE_QUESTION',
  'SKIP',
  'PAUSE',
  'END',
  'OFF_TOPIC',
  'ACKNOWLEDGEMENT',
  'UNCLEAR',
];

const ANSWER_QUALITY = ['STRONG', 'ADEQUATE', 'WEAK', 'NONE'];
const DIFFICULTY_ADJUSTMENTS = ['EASIER', 'SAME', 'HARDER'];

// Aliases accepted from the model (and from the product spec's suggested vocabulary).
const ACTION_ALIASES = {
  FOLLOW_UP: 'ASK_FOLLOW_UP',
  ASK_FOLLOWUP: 'ASK_FOLLOW_UP',
  NEXT_QUESTION: 'MOVE_NEXT_QUESTION',
  MOVE_NEXT: 'MOVE_NEXT_QUESTION',
  NEXT_STAGE: 'ADVANCE_STAGE',
  CLARIFY: 'CLARIFY_OR_REPEAT',
  REPEAT: 'CLARIFY_OR_REPEAT',
  RESPOND: 'CLARIFY_OR_REPEAT',
  PAUSE: 'PAUSE_FOR_THINKING',
  END: 'WRAP_UP_INTERVIEW',
  WRAP_UP: 'WRAP_UP_INTERVIEW',
  END_INTERVIEW: 'WRAP_UP_INTERVIEW',
};

const INTENT_ALIASES = {
  SUBSTANTIVE_ANSWER: 'ANSWER',
  REQUEST_SKIP: 'SKIP',
  REQUEST_PAUSE: 'PAUSE',
  REQUEST_END: 'END',
  REQUEST_CLARIFICATION: 'ASK_CLARIFICATION',
  CLARIFICATION: 'ASK_CLARIFICATION',
  QUESTION: 'CANDIDATE_QUESTION',
  DO_NOT_KNOW: 'DONT_KNOW',
  I_DONT_KNOW: 'DONT_KNOW',
};

const upper = (value) =>
  typeof value === 'string' ? value.trim().toUpperCase().replace(/[\s-]+/g, '_') : value;

const shortStringArray = (maxItems, maxLen) =>
  z
    .array(z.coerce.string())
    .default([])
    .transform((items) =>
      items
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, maxItems)
        .map((s) => s.slice(0, maxLen))
    );

const candidateClaimSchema = z.object({
  summary: z.string().min(1).max(240),
  technologies: shortStringArray(8, 50),
});

const answerUnderstandingSchema = z
  .object({
    summary: z.string().max(600).default(''),
    coveredConcepts: shortStringArray(12, 120),
    missingConcepts: shortStringArray(12, 120),
    incorrectConcepts: shortStringArray(8, 160),
    evidenceText: shortStringArray(6, 300),
    confidence: z.coerce.number().min(0).max(1).catch(0.5).default(0.5),
    answerQuality: z.preprocess(upper, z.enum(ANSWER_QUALITY)).catch('ADEQUATE').default('ADEQUATE'),
  })
  .prefault({});

const turnDecisionSchema = z.object({
  action: z.preprocess((v) => ACTION_ALIASES[upper(v)] || upper(v), z.enum(INTERVIEWER_ACTIONS)),
  // Free string: normalised by the probe validator against the question's allowed probe types.
  followUpType: z.preprocess(upper, z.string().max(40)).catch('NONE').default('NONE'),
  reason: z.string().max(600).default(''),
  targetQuestionId: z.string().max(80).nullable().optional(),
  targetStageId: z.string().max(80).nullable().optional(),
  referencedClaimIds: shortStringArray(5, 40),
  difficultyAdjustment: z.preprocess(upper, z.enum(DIFFICULTY_ADJUSTMENTS)).catch('SAME').default('SAME'),
  // The concept a follow-up probes (Interview Strategy Engine: dynamic follow-up registry).
  focusConcept: z.string().max(120).nullable().optional().catch(null),
});

const memoryUpdatesSchema = z
  .object({
    candidateClaims: z.array(candidateClaimSchema).max(5).catch([]).default([]),
    topicsMentioned: shortStringArray(10, 60),
    observedSignals: shortStringArray(8, 100),
  })
  .prefault({});

/**
 * Structured interviewer turn plan returned by ONE LLM call per conversational turn.
 * It combines semantic answer understanding, intent detection, the proposed next action
 * and the natural-language response.
 */
const interviewTurnPlanSchema = z.object({
  intent: z.preprocess((v) => INTENT_ALIASES[upper(v)] || upper(v), z.enum(TURN_INTENTS)).catch('UNCLEAR'),
  answerUnderstanding: answerUnderstandingSchema,
  decision: turnDecisionSchema,
  spokenResponse: z.string().trim().min(1).max(1600),
  memoryUpdates: memoryUpdatesSchema,
});

/**
 * Legacy flat decision schema (module5.interviewer.v2). Retained for backward
 * compatibility with existing consumers and test doubles.
 */
const interviewerDecisionSchema = z.object({
  action: z.enum(INTERVIEWER_ACTIONS),
  followUpType: z.enum(FOLLOW_UP_TYPES).default('NONE'),
  spokenResponse: z.string().min(1).max(1600),
  reasoning: z.string().max(600).default(''),
  candidateClaims: z
    .array(
      z.object({
        summary: z.string().min(1).max(240),
        technologies: z.array(z.string().max(50)).max(8).default([]),
      })
    )
    .max(5)
    .default([]),
  topicsMentioned: z.array(z.string().max(60)).max(10).default([]),
  observedSignals: z.array(z.string().max(100)).max(8).default([]),
  recommendedNextStageId: z.string().max(80).nullable().optional(),
  recommendedNextQuestionId: z.string().max(80).nullable().optional(),
});

/**
 * Accept either the nested turn-plan shape or the legacy flat decision shape and
 * return a candidate object for interviewTurnPlanSchema.
 */
const coerceToTurnPlanShape = (raw) => {
  if (!raw || typeof raw !== 'object') return raw;
  if (raw.decision && typeof raw.decision === 'object') return raw;
  return {
    intent: raw.intent || 'ANSWER',
    answerUnderstanding: raw.answerUnderstanding || {},
    decision: {
      action: raw.action,
      followUpType: raw.followUpType,
      reason: raw.reasoning || raw.reason || '',
      targetQuestionId: raw.recommendedNextQuestionId ?? raw.targetQuestionId ?? null,
      targetStageId: raw.recommendedNextStageId ?? raw.targetStageId ?? null,
      referencedClaimIds: raw.referencedClaimIds || [],
      difficultyAdjustment: raw.difficultyAdjustment,
    },
    spokenResponse: raw.spokenResponse,
    memoryUpdates: raw.memoryUpdates || {
      candidateClaims: raw.candidateClaims || [],
      topicsMentioned: raw.topicsMentioned || [],
      observedSignals: raw.observedSignals || [],
    },
  };
};

const parseTurnPlan = (raw) => interviewTurnPlanSchema.safeParse(coerceToTurnPlanShape(raw));

/**
 * Flatten a validated turn plan into the decision shape consumed by the adaptive engine.
 */
const turnPlanToDecision = (plan) => ({
  action: plan.decision.action,
  followUpType: plan.decision.followUpType || 'NONE',
  spokenResponse: plan.spokenResponse,
  reasoning: plan.decision.reason || '',
  recommendedNextQuestionId: plan.decision.targetQuestionId || null,
  recommendedNextStageId: plan.decision.targetStageId || null,
  referencedClaimIds: plan.decision.referencedClaimIds || [],
  difficultyAdjustment: plan.decision.difficultyAdjustment || 'SAME',
  focusConcept: plan.decision.focusConcept || null,
  intent: plan.intent,
  answerUnderstanding: plan.answerUnderstanding,
  candidateClaims: plan.memoryUpdates.candidateClaims || [],
  topicsMentioned: plan.memoryUpdates.topicsMentioned || [],
  observedSignals: plan.memoryUpdates.observedSignals || [],
});

module.exports = {
  INTERVIEWER_ACTIONS,
  FOLLOW_UP_TYPES,
  TURN_INTENTS,
  ANSWER_QUALITY,
  DIFFICULTY_ADJUSTMENTS,
  interviewTurnPlanSchema,
  interviewerDecisionSchema,
  coerceToTurnPlanShape,
  parseTurnPlan,
  turnPlanToDecision,
};
