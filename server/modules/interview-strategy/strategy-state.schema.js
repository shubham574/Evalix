const { z } = require('zod');

/**
 * Interview strategy state, stored as SessionMemory.strategy (see the audit for why it is
 * embedded rather than a separate collection). Plain JSON, bounded, versioned. It holds ONLY
 * what M5 does not: asked / completed / skipped questions and follow-up counts stay on
 * InterviewSession (authoritative) and are read from there.
 */
const STRATEGY_SCHEMA_VERSION = 1;
const DIFFICULTY_LEVELS = ['FOUNDATIONAL', 'BASIC', 'INTERMEDIATE', 'ADVANCED', 'EXPERT'];
const COVERAGE_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'SUFFICIENT', 'NEEDS_FOLLOW_UP'];
const PRIOR_SIGNALS = ['NONE', 'RESUME_ONLY', 'PREVIOUSLY_DEMONSTRATED', 'PREVIOUSLY_PARTIAL', 'PREVIOUS_GAP', 'OPEN_CLARIFICATION'];

const LIMITS = {
  concepts: 12,
  evidence: 20,
  difficultyWindow: 4,
  dynamicQuestions: 40,
  checkpoints: 30,
  decisions: 20,
  appliedKeys: 80,
  priorNotes: 3,
};

const conceptList = z.array(z.string()).default([]);

const objectiveSchema = z.object({
  competencyId: z.string(),
  name: z.string(),
  priority: z.enum(['HIGH', 'MEDIUM', 'LOW']),
  importance: z.number().min(0).max(1),
  targetCoverage: z.number().min(0),
  questionIds: z.array(z.string()).default([]),
  coverage: z.number().min(0).default(0),
  status: z.enum(COVERAGE_STATUSES).default('NOT_STARTED'),
  answerCount: z.number().int().min(0).default(0),
  qualityCounts: z.record(z.string(), z.number()).default({}),
  demonstratedConcepts: conceptList,
  partiallyDemonstratedConcepts: conceptList,
  incorrectConcepts: conceptList,
  correctedConcepts: conceptList,
  unresolvedConcepts: conceptList,
  contradictions: conceptList,
  evidence: z
    .array(z.object({ turnNumber: z.number(), quality: z.string().nullable(), questionId: z.string().nullable().optional(), source: z.string() }))
    .default([]),
  difficultyLevel: z.number().int().min(1).max(5),
  difficultyWindow: z.array(z.number()).default([]),
  answersSinceDifficultyChange: z.number().int().min(0).default(0),
  lastProbe: z.string().nullable().default(null),
  priorSignal: z.enum(PRIOR_SIGNALS).default('NONE'),
  priorNotes: z.array(z.string()).default([]),
  memoryHooks: z.number().int().min(0).default(0),
  updatedAtTurn: z.number().int().min(0).default(0),
});

const decisionRef = z.object({
  turnNumber: z.number().int(),
  competencyId: z.string().nullable(),
  questionId: z.string().nullable(),
  objective: z.string(),
  reasonCode: z.string(),
  recommendedDifficulty: z.number().int().nullable(),
  allowedQuestionIds: z.array(z.string()).default([]),
});

const strategyStateSchema = z.object({
  schemaVersion: z.literal(STRATEGY_SCHEMA_VERSION),
  version: z.number().int().min(0),
  status: z.enum(['INITIALIZED', 'ACTIVE', 'ADAPTING', 'COMPLETED']),
  mode: z.enum(['REALISTIC_MOCK', 'GUIDED_PRACTICE', 'FOCUSED_SKILL_PRACTICE']),
  seniorityLevel: z.string().nullable().default(null),
  objectives: z.array(objectiveSchema),
  difficulty: z.object({
    currentLevel: z.number().int().min(1).max(5),
    minimumLevel: z.number().int().min(1).max(5),
    maximumLevel: z.number().int().min(1).max(5),
    window: z.array(z.number()).default([]),
    answersSinceChange: z.number().int().min(0).default(0),
    recentPerformanceTrend: z.enum(['IMPROVING', 'STABLE', 'DECLINING', 'UNKNOWN']).default('UNKNOWN'),
    lastChange: z.object({ from: z.number(), to: z.number(), reasonCode: z.string(), turnNumber: z.number() }).nullable().default(null),
  }),
  timeBudget: z.object({
    totalSeconds: z.number().min(0),
    reservedWrapUpSeconds: z.number().min(0),
  }),
  currentFocus: decisionRef.nullable().default(null),
  nextObjective: decisionRef.nullable().default(null),
  dynamicQuestions: z
    .array(
      z.object({
        questionId: z.string(),
        parentQuestionId: z.string(),
        competencyId: z.string().nullable(),
        reasonCode: z.string(),
        followUpType: z.string(),
        focusConcept: z.string().nullable(),
        expectedConcepts: z.array(z.string()).default([]),
        evaluationRubricId: z.string().nullable(),
        text: z.string(),
        turnNumber: z.number().int(),
      })
    )
    .default([]),
  checkpoints: z.array(z.object({ type: z.string(), turnNumber: z.number().int(), competencyId: z.string().nullable(), detail: z.string() })).default([]),
  pendingCheckpoint: z.object({ type: z.string(), turnNumber: z.number().int(), competencyId: z.string().nullable(), detail: z.string() }).nullable().default(null),
  timeCheckpointsPassed: z.array(z.string()).default([]),
  appliedKeys: z.array(z.string()).default([]),
  lastAppliedTurnNumber: z.number().int().min(0).default(0),
});

/** Parse a stored state; null when absent or not this schema (caller re-initialises/recovers). */
const parseStrategyState = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const r = strategyStateSchema.safeParse(raw);
  return r.success ? r.data : null;
};

const levelOf = (difficulty) => {
  const i = DIFFICULTY_LEVELS.indexOf(String(difficulty || '').toUpperCase());
  return i >= 0 ? i + 1 : 3;
};

module.exports = {
  STRATEGY_SCHEMA_VERSION,
  DIFFICULTY_LEVELS,
  COVERAGE_STATUSES,
  PRIOR_SIGNALS,
  LIMITS,
  strategyStateSchema,
  parseStrategyState,
  levelOf,
};
