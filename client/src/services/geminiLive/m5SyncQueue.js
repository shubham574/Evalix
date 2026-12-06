/**
 * Serialises calls to the Evalix backend (transcript turns and tool executions) so they reach
 * M5 in the order they happened: a candidate's answer is persisted before the tool call it
 * triggered. Transient failures (network, 5xx, 429) are retried with backoff; client errors
 * (4xx) are not. Retries are safe because every call carries an idempotency key / call id.
 */
const isRetryable = (err) => {
  const status = err?.response?.status ?? err?.status;
  if (!status) return true; // network error
  return status >= 500 || status === 429;
};

export const createM5SyncQueue = ({ maxAttempts = 3, baseDelayMs = 300, sleep } = {}) => {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let tail = Promise.resolve();
  let closed = false;
  let pending = 0;

  const run = async (task) => {
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (closed) throw new Error('M5 sync queue closed');
      try {
        return await task();
      } catch (err) {
        lastErr = err;
        if (!isRetryable(err) || attempt === maxAttempts) break;
        await wait(baseDelayMs * 2 ** (attempt - 1));
      }
    }
    throw lastErr;
  };

  return {
    /** Enqueue a task; resolves/rejects with its own result without breaking the chain. */
    enqueue(task) {
      pending += 1;
      const result = tail.then(() => run(task));
      tail = result.catch(() => undefined).finally(() => {
        pending -= 1;
      });
      return result;
    },
    /** Resolves when everything enqueued so far has settled. */
    drain() {
      return tail;
    },
    get pending() {
      return pending;
    },
    close() {
      closed = true;
    },
  };
};
