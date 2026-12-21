const mongoose = require('mongoose');

const keyClaimSchema = new mongoose.Schema(
  {
    claimId: { type: String, required: true },
    turnNumber: { type: Number, required: true },
    questionId: { type: String, default: null },
    competencyId: { type: String, default: null },
    summary: { type: String, required: true },
    technologies: { type: [String], default: [] },
    verifiedByFollowUp: { type: Boolean, default: false },
  },
  { _id: false }
);

const competencyCoverageSchema = new mongoose.Schema(
  {
    competencyId: { type: String, required: true },
    competencyName: { type: String, default: '' },
    questionsAsked: { type: Number, default: 0 },
    followUpsAsked: { type: Number, default: 0 },
    signalsObserved: { type: [String], default: [] },
  },
  { _id: false }
);

const recentTurnWindowSchema = new mongoose.Schema(
  {
    turnNumber: { type: Number, required: true },
    speaker: { type: String, required: true },
    questionId: { type: String, default: null },
    textSnippet: { type: String, required: true },
  },
  { _id: false }
);

const conceptEntrySchema = new mongoose.Schema(
  {
    questionId: { type: String, default: null },
    competencyId: { type: String, default: null },
    concept: { type: String, required: true },
    turnNumber: { type: Number, default: 0 },
  },
  { _id: false }
);

const askedFollowUpSchema = new mongoose.Schema(
  {
    questionId: { type: String, default: null },
    turnNumber: { type: Number, required: true },
    followUpType: { type: String, default: 'NONE' },
    text: { type: String, required: true },
  },
  { _id: false }
);

const answerInsightSchema = new mongoose.Schema(
  {
    turnNumber: { type: Number, required: true },
    questionId: { type: String, default: null },
    competencyId: { type: String, default: null },
    intent: { type: String, default: null },
    summary: { type: String, default: '' },
    answerQuality: { type: String, default: null },
    confidence: { type: Number, default: null },
  },
  { _id: false }
);

const sessionMemorySchema = new mongoose.Schema(
  {
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InterviewSession',
      required: true,
      unique: true,
      index: true,
    },
    snapshotVersion: {
      type: Number,
      default: 1,
    },
    lastTurnNumber: {
      type: Number,
      default: 0,
    },
    rollingSummary: {
      type: String,
      default: '',
    },
    keyClaims: {
      type: [keyClaimSchema],
      default: [],
    },
    candidateTopicsMentioned: {
      type: [String],
      default: [],
    },
    competencyCoverage: {
      type: [competencyCoverageSchema],
      default: [],
    },
    openFollowUpThreads: {
      type: [
        {
          questionId: String,
          reason: String,
          priority: { type: Number, default: 1 },
        },
      ],
      default: [],
    },
    recentTurnWindow: {
      type: [recentTurnWindowSchema],
      default: [],
    },
    // --- module5.interviewer.v3 conversational memory (all bounded) ---
    // Compact verified-candidate background built once at session creation.
    candidateSummary: { type: String, default: '' },
    currentStageId: { type: String, default: null },
    skillsDiscussed: { type: [String], default: [] },
    conceptsCovered: { type: [conceptEntrySchema], default: [] },
    conceptsMissing: { type: [conceptEntrySchema], default: [] },
    conceptsIncorrect: { type: [conceptEntrySchema], default: [] },
    askedFollowUps: { type: [askedFollowUpSchema], default: [] },
    answerInsights: { type: [answerInsightSchema], default: [] },
    performanceTrend: {
      strongAnswers: { type: Number, default: 0 },
      adequateAnswers: { type: Number, default: 0 },
      weakAnswers: { type: Number, default: 0 },
      currentDifficulty: { type: String, enum: ['EASIER', 'SAME', 'HARDER'], default: 'SAME' },
    },
    // Candidate Intelligence Model: bounded, evidence-backed context retrieved from earlier
    // interviews when the session was created (null when CIM is disabled or nothing relevant).
    longTermContext: { type: mongoose.Schema.Types.Mixed, default: null },
    // Interview Strategy Engine state (modules/interview-strategy): objectives, evidence-based
    // competency progress, difficulty, time reserve, dynamic follow-up registry, checkpoints.
    // Updated in the same transaction as the turn; validated by strategy-state.schema on read.
    strategy: { type: mongoose.Schema.Types.Mixed, default: null },
    // Idempotency ledger: turn keys whose memory update has already been applied.
    appliedTurnKeys: { type: [String], default: [] },
  },
  {
    timestamps: true,
    collection: 'interview_session_memory',
  }
);

module.exports = mongoose.model('SessionMemory', sessionMemorySchema);
