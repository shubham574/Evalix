const mongoose = require('mongoose');

/**
 * The Candidate Intelligence Model: one consolidated, versioned view per candidate, rebuilt
 * deterministically from CandidateFact / CandidateEpisode / CandidateProcedure after every
 * consolidation. It holds rollups and pointers, not copies of evidence.
 */
const competencyRollupSchema = new mongoose.Schema(
  {
    competency: { type: String, required: true },
    demonstrated: { type: Number, default: 0 },
    partiallyDemonstrated: { type: Number, default: 0 },
    described: { type: Number, default: 0 },
    claimedOnly: { type: Number, default: 0 },
    knowledgeGaps: { type: Number, default: 0 },
    misconceptions: { type: Number, default: 0 },
    lastObservedAt: { type: Date, default: null },
  },
  { _id: false }
);

const candidateInterviewModelSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true },
    version: { type: Number, default: 0 },
    profile: {
      targetRoles: { type: [String], default: [] },
      careerInterests: { type: [String], default: [] },
      experienceSummary: { type: [String], default: [] },
    },
    skills: {
      byStatus: { type: mongoose.Schema.Types.Mixed, default: {} },
      demonstrated: { type: [String], default: [] },
      partiallyDemonstrated: { type: [String], default: [] },
      unverified: { type: [String], default: [] },
    },
    knowledgeGaps: { type: [String], default: [] },
    misconceptions: { type: [String], default: [] },
    projects: { type: [String], default: [] },
    competencies: { type: [competencyRollupSchema], default: [] },
    openClarificationFactIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    counts: {
      facts: { type: Number, default: 0 },
      episodes: { type: Number, default: 0 },
      procedures: { type: Number, default: 0 },
    },
    sessionsConsolidated: {
      type: [
        {
          sessionObjectId: mongoose.Schema.Types.ObjectId,
          targetRole: String,
          consolidatedThroughTurn: Number,
          finalized: Boolean,
          consolidatedAt: Date,
          _id: false,
        },
      ],
      default: [],
    },
    lastConsolidatedAt: { type: Date, default: null },
    // Set when the candidate deleted all memory: sessions created before it are never consolidated again.
    memoryDeletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'candidate_interview_models' }
);

const CandidateInterviewModel = mongoose.model('CandidateInterviewModel', candidateInterviewModelSchema);
module.exports = { CandidateInterviewModel };
