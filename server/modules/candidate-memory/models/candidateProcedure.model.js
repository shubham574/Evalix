const mongoose = require('mongoose');

/**
 * Procedural memory: HOW the candidate performs a task (debugging, deploying, designing...),
 * in their own steps. Unique per (userId, procedureKey) = normalised `domain:task`, so the
 * same workflow described in several interviews accumulates observations instead of
 * duplicating. Each step carries the turn it came from; steps the candidate did not say are
 * never added.
 *
 * This is the CANDIDATE's procedure. Shristi's own interview playbooks are versioned
 * application policy (prompts/blueprints) and are never written here.
 */
const stepSchema = new mongoose.Schema(
  {
    order: { type: Number, required: true },
    action: { type: String, required: true, maxlength: 300 },
    explanation: { type: String, default: null, maxlength: 400 },
    toolUsed: { type: String, default: null, maxlength: 80 },
    decisionPoint: { type: String, default: null, maxlength: 300 },
    evidenceTurnNumber: { type: Number, required: true },
  },
  { _id: false }
);

const observationSchema = new mongoose.Schema(
  {
    sessionObjectId: { type: mongoose.Schema.Types.ObjectId, required: true },
    steps: { type: [stepSchema], default: [] },
    verificationStatus: { type: String, enum: ['UNVERIFIED', 'DESCRIBED', 'DEMONSTRATED'], default: 'DESCRIBED' },
    evidenceTurnNumbers: { type: [Number], default: [] },
    observedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const candidateProcedureSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    procedureKey: { type: String, required: true },
    procedureName: { type: String, required: true, maxlength: 160 },
    domain: { type: String, required: true, maxlength: 80 },
    task: { type: String, required: true, maxlength: 200 },
    trigger: { type: String, default: '', maxlength: 300 },
    // Latest described version; earlier versions stay in `observations`.
    steps: { type: [stepSchema], default: [] },
    toolsAndTechnologies: { type: [String], default: [] },
    alternatives: { type: [String], default: [] },
    outcome: { type: String, default: null, maxlength: 400 },
    limitations: { type: [String], default: [] },
    evidence: {
      type: [{ sessionObjectId: mongoose.Schema.Types.ObjectId, turnNumber: Number, turnId: mongoose.Schema.Types.ObjectId, _id: false }],
      default: [],
    },
    observations: { type: [observationSchema], default: [] },
    verificationStatus: { type: String, enum: ['UNVERIFIED', 'DESCRIBED', 'DEMONSTRATED'], default: 'DESCRIBED' },
    confidence: { type: Number, min: 0, max: 1, default: 0.4 },
    competencies: { type: [String], default: [] },
    lastObservedAt: { type: Date, default: Date.now },
    version: { type: Number, default: 1 },
    candidateCorrection: {
      text: { type: String, default: null, maxlength: 1000 },
      correctedAt: { type: Date, default: null },
    },
  },
  { timestamps: true, collection: 'candidate_procedures' }
);

candidateProcedureSchema.index({ userId: 1, procedureKey: 1 }, { unique: true });
candidateProcedureSchema.index({ userId: 1, domain: 1, lastObservedAt: -1 });
candidateProcedureSchema.index({ userId: 1, toolsAndTechnologies: 1 });

const CandidateProcedure = mongoose.model('CandidateProcedure', candidateProcedureSchema);
module.exports = { CandidateProcedure };
