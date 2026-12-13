const mongoose = require('mongoose');
const { evidenceRefSchema } = require('./evidence.schema');

/**
 * Semantic memory: one consolidated, evidence-backed statement about the candidate, unique per
 * (userId, factKey) where factKey = `${factType}:${normalisedSubject}`.
 *
 * SKILL status ladder (never inferred from absence of evidence):
 *   RESUME_CLAIMED         only on the resume (never treated as demonstrated)
 *   NOT_ESTABLISHED        discussed, but the interview evidence was insufficient either way
 *   CANDIDATE_CONFIRMED    the candidate said they have it
 *   EXPERIENCE_DESCRIBED   the candidate described concrete use
 *   PARTIALLY_DEMONSTRATED showed part of the expected understanding
 *   DEMONSTRATED           showed it convincingly in an interview answer
 *   CONTRADICTED           the candidate's words contradict a prior claim (e.g. resume)
 *   CONFLICTED             interview statements disagree with each other -> needs clarification
 * Every status change keeps the old evidence: contradictions are preserved, never overwritten.
 */
const FACT_TYPES = ['SKILL', 'PROJECT', 'EXPERIENCE', 'CAREER_INTEREST', 'MISCONCEPTION', 'KNOWLEDGE_GAP'];
const SKILL_STATUSES = [
  'RESUME_CLAIMED',
  'NOT_ESTABLISHED',
  'CANDIDATE_CONFIRMED',
  'EXPERIENCE_DESCRIBED',
  'PARTIALLY_DEMONSTRATED',
  'DEMONSTRATED',
  'CONTRADICTED',
  'CONFLICTED',
];
const OBSERVED_STATUS = 'OBSERVED'; // non-skill facts (projects, misconceptions, gaps, interests)

const candidateFactSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    factKey: { type: String, required: true },
    factType: { type: String, enum: FACT_TYPES, required: true },
    subject: { type: String, required: true, maxlength: 120 },
    statement: { type: String, default: '', maxlength: 600 },
    status: { type: String, enum: [...SKILL_STATUSES, OBSERVED_STATUS], required: true },
    competencies: { type: [String], default: [] },
    // Deterministic, from evidence (see consolidation/merge-rules.js).
    confidence: { type: Number, min: 0, max: 1, default: 0.3 },
    needsClarification: { type: Boolean, default: false },
    // For MISCONCEPTION / KNOWLEDGE_GAP: later shown correct in an interview.
    resolved: { type: Boolean, default: false },
    evidence: { type: [evidenceRefSchema], default: [] },
    statusHistory: {
      type: [{ status: String, at: Date, sessionObjectId: mongoose.Schema.Types.ObjectId, _id: false }],
      default: [],
    },
    sessionsObserved: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    firstObservedAt: { type: Date, default: Date.now },
    lastObservedAt: { type: Date, default: Date.now },
    version: { type: Number, default: 1 },
    candidateCorrection: {
      text: { type: String, default: null, maxlength: 1000 },
      correctedAt: { type: Date, default: null },
    },
  },
  { timestamps: true, collection: 'candidate_facts' }
);

candidateFactSchema.index({ userId: 1, factKey: 1 }, { unique: true });
candidateFactSchema.index({ userId: 1, factType: 1, lastObservedAt: -1 });
candidateFactSchema.index({ userId: 1, needsClarification: 1 });
candidateFactSchema.index({ userId: 1, competencies: 1 });

const CandidateFact = mongoose.model('CandidateFact', candidateFactSchema);
module.exports = { CandidateFact, FACT_TYPES, SKILL_STATUSES, OBSERVED_STATUS };
