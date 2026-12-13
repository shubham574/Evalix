const mongoose = require('mongoose');

/**
 * A pointer into the authoritative evidence store (InterviewTurn) plus a SHORT quote that was
 * verified to occur verbatim in that turn. Transcripts are never copied into memory.
 * sourceType RESUME marks a resume-derived claim (no interview turn behind it).
 */
const evidenceRefSchema = new mongoose.Schema(
  {
    sourceType: { type: String, enum: ['INTERVIEW_TURN', 'RESUME', 'CANDIDATE_CORRECTION'], default: 'INTERVIEW_TURN' },
    sessionObjectId: { type: mongoose.Schema.Types.ObjectId, ref: 'InterviewSession', default: null },
    turnNumber: { type: Number, default: null },
    turnId: { type: mongoose.Schema.Types.ObjectId, ref: 'InterviewTurn', default: null },
    quote: { type: String, default: '', maxlength: 300 },
    // What this evidence says about the fact (status observed at that point).
    observedStatus: { type: String, default: null },
    observedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

module.exports = { evidenceRefSchema };
