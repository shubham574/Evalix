const mongoose = require('mongoose');

/**
 * Episodic memory: one meaningful experience the candidate described or worked through in an
 * interview (a project, an incident, a design decision...). Grouped from several turns, never
 * one per sentence. Identity is stable: (userId, episodeKey) is unique, where episodeKey is
 * derived from the session and the normalised title, so re-running consolidation cannot
 * duplicate an episode.
 */
const EPISODE_TYPES = [
  'PROJECT_EXPERIENCE',
  'TECHNICAL_DISCUSSION',
  'PROBLEM_SOLVING',
  'ARCHITECTURE_DECISION',
  'CAREER_EXPERIENCE',
  'LEARNING_EVENT',
];

const candidateEpisodeSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    sessionObjectId: { type: mongoose.Schema.Types.ObjectId, ref: 'InterviewSession', required: true },
    episodeKey: { type: String, required: true },
    episodeType: { type: String, enum: EPISODE_TYPES, required: true },
    title: { type: String, required: true, maxlength: 160 },
    summary: { type: String, required: true, maxlength: 1200 },
    context: {
      domain: { type: String, default: null, maxlength: 80 },
      competencies: { type: [String], default: [] }, // normalised competency names (portable across blueprints)
      projectName: { type: String, default: null, maxlength: 120 },
      technologies: { type: [String], default: [] },
    },
    events: { type: [String], default: [] },
    demonstratedConcepts: { type: [String], default: [] },
    unresolvedConcepts: { type: [String], default: [] },
    outcomes: { type: [String], default: [] },
    evidenceTurnNumbers: { type: [Number], default: [] },
    evidenceTurnIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    relatedEpisodeIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    // Deterministic (evidence count + type), NOT the LLM's self-reported confidence.
    confidence: { type: Number, min: 0, max: 1, default: 0.5 },
    importance: { type: Number, min: 1, max: 5, default: 3 },
    occurredAt: { type: Date, required: true },
    version: { type: Number, default: 1 },
    candidateCorrection: {
      text: { type: String, default: null, maxlength: 1000 },
      correctedAt: { type: Date, default: null },
    },
  },
  { timestamps: true, collection: 'candidate_episodes' }
);

candidateEpisodeSchema.index({ userId: 1, episodeKey: 1 }, { unique: true });
candidateEpisodeSchema.index({ userId: 1, occurredAt: -1 });
candidateEpisodeSchema.index({ userId: 1, sessionObjectId: 1 });
candidateEpisodeSchema.index({ userId: 1, 'context.competencies': 1 });
candidateEpisodeSchema.index({ userId: 1, 'context.technologies': 1 });

const CandidateEpisode = mongoose.model('CandidateEpisode', candidateEpisodeSchema);
module.exports = { CandidateEpisode, EPISODE_TYPES };
