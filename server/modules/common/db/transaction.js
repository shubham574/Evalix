const mongoose = require('mongoose');

/**
 * Execute a callback inside a MongoDB transaction when supported (replica set / mongos).
 * If the connected MongoDB server is a standalone instance without replica set support,
 * falls back to executing without a transaction session so local dev still works.
 *
 * @param {(session: import('mongoose').ClientSession | null) => Promise<T>} work
 * @returns {Promise<T>}
 */
let warnedStandalone = false;

const withTransaction = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } catch (err) {
    // Fallback for standalone MongoDB instances that do not support multi-doc transactions
    const msg = err?.message || '';
    if (
      msg.includes('Transaction numbers are only allowed on a replica set member') ||
      msg.includes('sessions are not supported')
    ) {
      // Audit D-7: without a transaction, multi-document writes (e.g. an interview turn) can
      // be left half-applied. Never silently in production/staging; elsewhere warn once.
      const nodeEnv = process.env.NODE_ENV || 'development';
      if (['production', 'staging'].includes(nodeEnv) && process.env.MONGODB_ALLOW_STANDALONE !== 'true') {
        const e = new Error(
          'MongoDB transactions are unavailable (standalone server). Use a replica set or Atlas, or set MONGODB_ALLOW_STANDALONE=true to accept non-atomic writes.'
        );
        e.code = 'TRANSACTIONS_UNAVAILABLE';
        throw e;
      }
      if (!warnedStandalone) {
        warnedStandalone = true;
        console.warn('[db] MongoDB is standalone: running WITHOUT transactions (multi-document writes are not atomic). Use a replica set in production.');
      }
      return work(null);
    }
    throw err;
  } finally {
    await session.endSession();
  }
};

module.exports = { withTransaction };
