require('dotenv').config();
const mongoose = require('mongoose');
const env = require('../../config/env');
const { INTERVIEW_TYPE_ALIASES, INTERVIEW_TYPE_VALUES } = require('../../modules/common/domain/interview-types');

/**
 * Normalise legacy interview type spellings (e.g. BEHAVIOURAL -> BEHAVIORAL) in the
 * operational collections that M1/M4/M5 read and validate.
 *
 * Safety properties:
 * - Only explicit aliases from INTERVIEW_TYPE_ALIASES are rewritten; unknown values are
 *   reported (never modified) so a human can decide.
 * - Uses targeted `$set` on the single interview-type path: no other field is touched and
 *   document _ids, versions and references are preserved.
 * - Idempotent: after one run no document matches the alias filters, so re-running is a no-op.
 * - Blueprint checksums (M5/M6 integrity) do not include interviewType, so locked sessions
 *   keep verifying after migration.
 * - Derived historical reports (evaluations, practice reports) are intentionally left as-is.
 *
 * Usage: node database/migrations/008_canonical_interview_types.js [--dry-run]
 */
const TARGETS = [
  { collection: 'interview_intakes', path: 'interviewPreferences.interviewType' },
  { collection: 'interview_blueprints', path: 'interviewType' },
  { collection: 'interview_blueprint_jobs', path: 'requestedConfig.interviewType' },
  { collection: 'interview_sessions', path: 'interviewType' },
];

const migrateInterviewTypes = async ({ db = mongoose.connection.db, dryRun = false, logger = console } = {}) => {
  const known = new Set([...INTERVIEW_TYPE_VALUES, ...Object.keys(INTERVIEW_TYPE_ALIASES)]);
  const report = [];

  for (const { collection, path } of TARGETS) {
    const coll = db.collection(collection);
    for (const [alias, canonical] of Object.entries(INTERVIEW_TYPE_ALIASES)) {
      const filter = { [path]: alias };
      const matched = await coll.countDocuments(filter);
      let modified = 0;
      if (!dryRun && matched > 0) {
        const res = await coll.updateMany(filter, { $set: { [path]: canonical } });
        modified = res.modifiedCount;
      }
      report.push({ collection, path, from: alias, to: canonical, matched, modified });
    }

    // Report (but never modify) values outside the canonical set and alias list.
    const unknown = await coll.distinct(path, { [path]: { $exists: true, $nin: [...known, null] } });
    if (unknown.length > 0) {
      logger.warn(`[008] ${collection}.${path} has unrecognised interview types (left unchanged): ${unknown.join(', ')}`);
      report.push({ collection, path, unknownValues: unknown });
    }
  }

  return { dryRun, report };
};

const runMigration = async () => {
  const dryRun = process.argv.includes('--dry-run');
  await mongoose.connect(env.MONGODB_URI);
  const result = await migrateInterviewTypes({ dryRun });
  console.table(result.report.filter((r) => r.from));
  console.log(`Canonical interview type migration ${dryRun ? '(dry run) ' : ''}complete.`);
  await mongoose.disconnect();
};

if (require.main === module) {
  runMigration().catch(async (err) => {
    console.error('Interview type migration failed:', err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { migrateInterviewTypes, TARGETS };
