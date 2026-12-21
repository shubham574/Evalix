/**
 * Stop a job whose lease was lost (audit D-5).
 *
 * Fenced writes already stop a worker that lost its lease from overwriting the new owner's
 * result, but the job itself kept running and kept spending LLM calls. The polling worker
 * aborts a per-job AbortSignal when lease renewal reports the lease lost; wrapping the job's
 * LLM provider with that signal cancels the in-flight call and fails every later one at once.
 */
const { createLlmProvider } = require('../llm/provider-factory');

class LeaseLostError extends Error {
  constructor(message = 'Job lease lost; another worker owns this job now') {
    super(message);
    this.name = 'LeaseLostError';
    this.code = 'LEASE_LOST';
  }
}

const combine = (a, b) => {
  if (!a) return b;
  if (!b) return a;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  const c = new AbortController();
  const fwd = (s) => () => c.abort(s.reason);
  if (a.aborted || b.aborted) c.abort((a.aborted ? a : b).reason);
  a.addEventListener('abort', fwd(a), { once: true });
  b.addEventListener('abort', fwd(b), { once: true });
  return c.signal;
};

/**
 * @param {object|null} provider LLM provider (null = the default provider, created lazily)
 * @param {AbortSignal|undefined} signal the job's lease signal
 */
const withLeaseSignal = (provider, signal) => {
  if (!signal) return provider;
  let base = provider;
  const get = () => {
    if (!base) base = createLlmProvider();
    return base;
  };
  const guard = () => {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new LeaseLostError();
  };
  return {
    generateStructuredJson: async (args = {}) => {
      guard();
      return get().generateStructuredJson({ ...args, signal: combine(args.signal, signal) });
    },
    generateText: async (args = {}) => {
      guard();
      return get().generateText({ ...args, signal: combine(args.signal, signal) });
    },
  };
};

module.exports = { withLeaseSignal, LeaseLostError };
