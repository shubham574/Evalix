const mongoose = require('mongoose');

/**
 * One consolidation job per interview session (unique sessionObjectId). The job is re-queued
 * mid-session and at completion; `consolidatedThroughTurn` is a cursor advanced in the SAME
 * transaction as the memory writes, so a crash, retry or duplicate trigger never processes a
 * turn twice and never skips one. Lease fields follow common/jobs/lease.js.
 */
const memoryConsolidationJobSchema = new mongoose.Schema(
  {
    idempotencyKey: { type: String, required: true, unique: true }, // `cim:${sessionObjectId}`
    sessionObjectId: { type: mongoose.Schema.Types.ObjectId, ref: 'InterviewSession', required: true, unique: true },
    userId: { type: String, required: true },
    status: { type: String, enum: ['QUEUED', 'PROCESSING', 'RETRY_WAIT', 'COMPLETED', 'FAILED'], default: 'QUEUED' },
    consolidatedThroughTurn: { type: Number, default: 0 },
    // Set when the session has ended and every eligible turn has been consolidated.
    finalized: { type: Boolean, default: false },
    // A trigger that arrived while the job was PROCESSING: run again after this attempt.
    rerunRequested: { type: Boolean, default: false },
    lastReason: { type: String, default: null },
    requestedAt: { type: Date, default: Date.now },
    attemptCount: { type: Number, default: 0 },
    maximumAttempts: { type: Number, default: 4 },
    nextAttemptAt: { type: Date, default: Date.now },
    lockedBy: { type: String, default: null },
    lockedAt: { type: Date, default: null },
    leaseExpiresAt: { type: Date, default: null },
    lastErrorCode: { type: String, default: null },
    lastErrorMessage: { type: String, default: null },
    stats: {
      batches: { type: Number, default: 0 },
      turnsProcessed: { type: Number, default: 0 },
      episodes: { type: Number, default: 0 },
      facts: { type: Number, default: 0 },
      procedures: { type: Number, default: 0 },
      droppedUnverified: { type: Number, default: 0 },
      lastExtractionMs: { type: Number, default: 0 },
      lastQueueDelayMs: { type: Number, default: 0 },
    },
  },
  { timestamps: true, collection: 'candidate_memory_jobs' }
);

memoryConsolidationJobSchema.index({ status: 1, nextAttemptAt: 1 });
memoryConsolidationJobSchema.index({ userId: 1 });

const MemoryConsolidationJob = mongoose.model('MemoryConsolidationJob', memoryConsolidationJobSchema);
module.exports = { MemoryConsolidationJob };
