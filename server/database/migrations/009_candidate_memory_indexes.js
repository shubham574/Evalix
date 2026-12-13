require('dotenv').config();
const mongoose = require('mongoose');
const env = require('../../config/env');
const { CandidateFact } = require('../../modules/candidate-memory/models/candidateFact.model');
const { CandidateEpisode } = require('../../modules/candidate-memory/models/candidateEpisode.model');
const { CandidateProcedure } = require('../../modules/candidate-memory/models/candidateProcedure.model');
const { CandidateInterviewModel } = require('../../modules/candidate-memory/models/candidateInterviewModel.model');
const { MemoryConsolidationJob } = require('../../modules/candidate-memory/models/memoryConsolidationJob.model');

/**
 * Candidate Intelligence Model indexes. ADDITIVE ONLY: createIndexes() builds the indexes the
 * schemas declare and never drops an existing index (syncIndexes() would drop any index not in
 * the schema, including ones added by hand in Atlas). Safe to re-run.
 */
const MODELS = [CandidateFact, CandidateEpisode, CandidateProcedure, CandidateInterviewModel, MemoryConsolidationJob];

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
  console.log('Candidate memory indexes ensured (nothing dropped).');
  await mongoose.disconnect();
};

if (require.main === module) {
  runMigration().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration, MODELS };
