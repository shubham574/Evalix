require('dotenv').config();
const mongoose = require('mongoose');
const env = require('../../config/env');
const Assessment = require('../../models/Assessment');
const InterviewQuestion = require('../../models/InterviewQuestion');
const JobAnalysis = require('../../models/JobAnalysis');
const LiveInterview = require('../../models/LiveInterview');
const MCQ = require('../../models/MCQ');
const MockInterview = require('../../models/MockInterview');

/**
 * Legacy model indexes ({ userId, createdAt } for history and per-user lookups; audit D-2).
 * ADDITIVE ONLY: createIndexes() never drops an existing index. Safe to re-run.
 */
const MODELS = [Assessment, InterviewQuestion, JobAnalysis, LiveInterview, MCQ, MockInterview];

const runMigration = async () => {
  await mongoose.connect(env.MONGODB_URI);
  for (const M of MODELS) {
    await M.createCollection().catch((e) => {
      if (e.codeName !== 'NamespaceExists') throw e;
    });
    await M.createIndexes();
    const idx = await M.collection.indexes();
    console.log(`${M.collection.collectionName}: ${idx.map((i) => i.name).join(', ')}`);
  }
  console.log('Legacy history indexes ensured (nothing dropped).');
  await mongoose.disconnect();
};

if (require.main === module) {
  runMigration().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration, MODELS };
