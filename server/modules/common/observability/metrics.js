/**
 * Lightweight in-process latency metrics with p50/p95 summaries and structured logging.
 *
 * - No external dependency: keeps a bounded reservoir of recent samples per metric name.
 * - Logs one JSON line per sample when METRICS_LOG_ENABLED=true (never logs payloads,
 *   transcripts, API keys or other sensitive content — only names, durations and ids).
 * - Per-process: under PM2 cluster each worker has its own reservoir.
 */

const MAX_SAMPLES_PER_METRIC = 500;
const reservoirs = new Map();

const isLogEnabled = () => process.env.METRICS_LOG_ENABLED === 'true';

// Only these context keys may appear in logs; everything else is dropped.
const SAFE_CONTEXT_KEYS = new Set([
  'requestId',
  'sessionId',
  'intakeId',
  'jobId',
  'stage',
  'provider',
  'model',
  'outcome',
  'action',
  'source',
  'attempt',
  'chunks',
  'cached',
]);

const pickSafeContext = (context = {}) => {
  const safe = {};
  for (const [key, value] of Object.entries(context || {})) {
    if (!SAFE_CONTEXT_KEYS.has(key)) continue;
    if (value === undefined || value === null) continue;
    safe[key] = typeof value === 'object' ? String(value) : value;
  }
  return safe;
};

const recordDuration = (name, durationMs, context = {}) => {
  const value = Number(durationMs);
  if (!name || !Number.isFinite(value) || value < 0) return;

  let samples = reservoirs.get(name);
  if (!samples) {
    samples = [];
    reservoirs.set(name, samples);
  }
  samples.push(value);
  if (samples.length > MAX_SAMPLES_PER_METRIC) {
    samples.splice(0, samples.length - MAX_SAMPLES_PER_METRIC);
  }

  if (isLogEnabled()) {
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({
        type: 'metric',
        metric: name,
        durationMs: Math.round(value),
        at: new Date().toISOString(),
        ...pickSafeContext(context),
      })
    );
  }
};

const percentile = (sortedValues, p) => {
  if (sortedValues.length === 0) return null;
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return sortedValues[index];
};

const summarise = (name) => {
  const samples = reservoirs.get(name) || [];
  if (samples.length === 0) {
    return { metric: name, count: 0, p50: null, p95: null, max: null, mean: null };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    metric: name,
    count: sorted.length,
    p50: Math.round(percentile(sorted, 50)),
    p95: Math.round(percentile(sorted, 95)),
    max: Math.round(sorted[sorted.length - 1]),
    mean: Math.round(sum / sorted.length),
  };
};

const summariseAll = () =>
  Array.from(reservoirs.keys())
    .sort()
    .map((name) => summarise(name));

const resetMetrics = () => reservoirs.clear();

/**
 * Start a timer. Call the returned function to record the elapsed duration.
 */
const startTimer = (name, context = {}) => {
  const startedAt = process.hrtime.bigint();
  return (extraContext = {}) => {
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    recordDuration(name, elapsedMs, { ...context, ...extraContext });
    return elapsedMs;
  };
};

/**
 * Time an async function and record its duration (also on failure, with outcome=error).
 */
const timeAsync = async (name, fn, context = {}) => {
  const stop = startTimer(name, context);
  try {
    const result = await fn();
    stop({ outcome: 'ok' });
    return result;
  } catch (err) {
    stop({ outcome: 'error' });
    throw err;
  }
};

module.exports = {
  recordDuration,
  startTimer,
  timeAsync,
  summarise,
  summariseAll,
  resetMetrics,
};
