const { z } = require('zod');
const { EPISODE_TYPES } = require('../models/candidateEpisode.model');
const { FACT_TYPES } = require('../models/candidateFact.model');

/**
 * Contract for ONE extraction call over a batch of finalised turns. The LLM proposes; nothing
 * here is trusted until extraction/evidence-validator.js has checked every reference against
 * the real InterviewTurn documents. Items are validated one by one, so a single malformed item
 * is dropped instead of failing the whole batch. The model reports no confidence: confidence is
 * computed from evidence (consolidation/merge-rules.js).
 */
const upper = (v) => (typeof v === 'string' ? v.trim().toUpperCase().replace(/[\s-]+/g, '_') : v);
const str = (max, min = 0) => z.string().trim().min(min).max(max);
const list = (max, itemMax = 160) => z.array(str(itemMax, 1)).max(max).default([]);
const turnNo = z.coerce.number().int().min(0);

const INTERVIEW_SKILL_STATUSES = [
  'NOT_ESTABLISHED',
  'CANDIDATE_CONFIRMED',
  'EXPERIENCE_DESCRIBED',
  'PARTIALLY_DEMONSTRATED',
  'DEMONSTRATED',
  'CONTRADICTED',
];

// Short forms models commonly emit.
const EPISODE_ALIASES = { PROJECT: 'PROJECT_EXPERIENCE', DEBUGGING: 'PROBLEM_SOLVING', INCIDENT: 'PROBLEM_SOLVING', DESIGN_DECISION: 'ARCHITECTURE_DECISION', ARCHITECTURE: 'ARCHITECTURE_DECISION', CAREER: 'CAREER_EXPERIENCE', LEARNING: 'LEARNING_EVENT', DISCUSSION: 'TECHNICAL_DISCUSSION' };
const episodeType = (v) => {
  const u = upper(v);
  return EPISODE_ALIASES[u] || u;
};

const episodeItemSchema = z.object({
  existingEpisodeId: str(64).nullable().optional(),
  episodeType: z.preprocess(episodeType, z.enum(EPISODE_TYPES)),
  title: str(160, 3),
  summary: str(1200, 10),
  domain: str(80).nullable().optional(),
  competencyIds: list(5, 80),
  projectName: str(120).nullable().optional(),
  technologies: list(10, 60),
  events: list(8, 300),
  demonstratedConcepts: list(12, 120),
  unresolvedConcepts: list(12, 120),
  outcomes: list(6, 300),
  evidenceTurnNumbers: z.array(turnNo).min(1).max(20),
  importance: z.coerce.number().int().min(1).max(5).default(3),
});

const factItemSchema = z.object({
  factType: z.preprocess(upper, z.enum(FACT_TYPES)),
  subject: str(120, 1),
  statement: str(600).default(''),
  // Required for SKILL facts; ignored (OBSERVED) for every other type.
  status: z.preprocess(upper, z.enum(INTERVIEW_SKILL_STATUSES)).nullable().optional(),
  competencyIds: list(5, 80),
  evidence: z
    .array(z.object({ turnNumber: turnNo, quote: str(300, 3) }))
    .min(1)
    .max(5),
});

const procedureItemSchema = z.object({
  procedureName: str(160, 3),
  domain: str(80, 2),
  task: str(200, 3),
  trigger: str(300).default(''),
  steps: z
    .array(
      z.object({
        order: z.coerce.number().int().min(1).max(50),
        action: str(300, 2),
        explanation: str(400).nullable().optional(),
        toolUsed: str(80).nullable().optional(),
        decisionPoint: str(300).nullable().optional(),
        evidenceTurnNumber: turnNo,
      })
    )
    .min(1)
    .max(15),
  toolsAndTechnologies: list(12, 60),
  alternatives: list(6, 200),
  outcome: str(400).nullable().optional(),
  limitations: list(6, 200),
  verificationStatus: z.preprocess(upper, z.enum(['DESCRIBED', 'DEMONSTRATED'])).default('DESCRIBED'),
  competencyIds: list(5, 80),
});

// Shown to the model (withOutputSchema) — the real validation is per item below.
const memoryExtractionSchema = z.object({
  episodes: z.array(episodeItemSchema).max(8).default([]),
  facts: z.array(factItemSchema).max(30).default([]),
  procedures: z.array(procedureItemSchema).max(5).default([]),
});

const lenientEnvelope = z.object({
  episodes: z.array(z.unknown()).default([]),
  facts: z.array(z.unknown()).default([]),
  procedures: z.array(z.unknown()).default([]),
});

/** Parse item by item; malformed items are counted and dropped. */
const parseExtraction = (raw) => {
  const env = lenientEnvelope.safeParse(raw && typeof raw === 'object' ? raw : {});
  if (!env.success) return { ok: false, error: 'EXTRACTION_NOT_AN_OBJECT', episodes: [], facts: [], procedures: [], invalidItems: 0 };
  let invalidItems = 0;
  const take = (items, schema, max) =>
    items.slice(0, max).flatMap((item) => {
      const r = schema.safeParse(item);
      if (r.success) return [r.data];
      invalidItems += 1;
      return [];
    });
  return {
    ok: true,
    episodes: take(env.data.episodes, episodeItemSchema, 8),
    facts: take(env.data.facts, factItemSchema, 30),
    procedures: take(env.data.procedures, procedureItemSchema, 5),
    invalidItems,
  };
};

module.exports = {
  memoryExtractionSchema,
  episodeItemSchema,
  factItemSchema,
  procedureItemSchema,
  parseExtraction,
  INTERVIEW_SKILL_STATUSES,
};
