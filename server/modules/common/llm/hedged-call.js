/**
 * Hedged request: start `call`; if it has not settled after `hedgeAfterMs` (or it fails
 * first), start ONE more identical call and take whichever succeeds first. The loser is
 * aborted through its AbortSignal.
 *
 * Used for the live interviewer planner, whose latency distribution has a long provider-side
 * tail (measured: p50 ~2.8 s, but individual calls of 17-20 s). The extra cost is a duplicate
 * request only for the slow tail.
 *
 * @template T
 * @param {object} opts
 * @param {(ctx: {signal: AbortSignal, attempt: number}) => Promise<T>} opts.call
 * @param {number} opts.hedgeAfterMs   <= 0 disables hedging (single call)
 * @param {AbortSignal} [opts.signal]  caller cancellation; aborts every in-flight attempt
 * @returns {Promise<{ result: T, attempt: number, hedged: boolean }>}
 */
const hedgedCall = ({ call, hedgeAfterMs, signal = undefined }) =>
  new Promise((resolve, reject) => {
    const maxAttempts = hedgeAfterMs > 0 ? 2 : 1;
    const controllers = [];
    let settled = false;
    let launched = 0;
    let failed = 0;
    let lastError = null;
    let timer = null;

    const onOuterAbort = () => controllers.forEach((c) => c.abort(signal.reason));
    const finish = (fn, value, winner = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuterAbort);
      controllers.forEach((c) => {
        if (c !== winner && !c.signal.aborted) c.abort(new Error('hedged call superseded'));
      });
      fn(value);
    };

    const launch = () => {
      if (settled || launched >= maxAttempts) return;
      launched += 1;
      const attempt = launched;
      const controller = new AbortController();
      controllers.push(controller);
      Promise.resolve()
        .then(() => call({ signal: controller.signal, attempt }))
        .then(
          (result) => finish(resolve, { result, attempt, hedged: launched > 1 }, controller),
          (err) => {
            if (settled) return;
            failed += 1;
            lastError = err;
            if (launched < maxAttempts && !signal?.aborted) {
              clearTimeout(timer);
              launch(); // first attempt failed fast: hedge now instead of waiting
            } else if (failed >= launched) {
              finish(reject, lastError);
            }
          }
        );
    };

    if (signal) {
      if (signal.aborted) {
        reject(signal.reason || new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    launch();
    if (maxAttempts > 1) {
      timer = setTimeout(launch, hedgeAfterMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
  });

module.exports = { hedgedCall };
