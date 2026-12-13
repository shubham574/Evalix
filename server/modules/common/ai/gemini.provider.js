const { GoogleGenAI } = require('@google/genai');
const { recordDuration } = require('../observability/metrics');

/**
 * Shared Gemini provider used by every V1 module (and progressively by legacy services).
 *
 * Responsibilities:
 * - Reuse one SDK client per API key (no client construction per call).
 * - Structured JSON generation with optional Zod validation.
 * - Streaming text generation (async iterator of text deltas).
 * - Per-call model / temperature / token / timeout overrides.
 * - Caller AbortSignal support (lease loss, client disconnect, barge-in).
 * - Bounded retries for transient and rate-limit errors (opt-in; default 0 so
 *   job workers keep their own job-level retry semantics).
 * - Optional model fallback chain (e.g. flash -> flash-lite on NOT_FOUND/503).
 * - Usage + latency metrics (never logs prompts or outputs).
 */

class LlmProviderError extends Error {
  constructor(message, category = 'TRANSIENT', cause = null) {
    super(message);
    this.name = 'LlmProviderError';
    // 'RATE_LIMIT' | 'AUTH_ERROR' | 'TRANSIENT' | 'INVALID_JSON' | 'TIMEOUT' | 'ABORTED' | 'SCHEMA_INVALID' | 'MODEL_UNAVAILABLE'
    this.category = category;
    this.cause = cause;
  }
}

const classifyProviderError = (err) => {
  if (err instanceof LlmProviderError) return err.category;
  const msg = (err?.message || '').toLowerCase();
  if (
    msg.includes('api_key_invalid') ||
    msg.includes('permission_denied') ||
    msg.includes('invalid api key') ||
    msg.includes('api key not valid') ||
    msg.includes('no gemini api key')
  ) {
    return 'AUTH_ERROR';
  }
  if (msg.includes('429') || msg.includes('rate limit') || msg.includes('quota') || msg.includes('resource_exhausted')) {
    return 'RATE_LIMIT';
  }
  if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('abort')) {
    return 'TIMEOUT';
  }
  if (msg.includes('invalid json') || msg.includes('unexpected token')) {
    return 'INVALID_JSON';
  }
  if (msg.includes('not_found') || msg.includes('not found') || msg.includes('404')) {
    return 'MODEL_UNAVAILABLE';
  }
  if (msg.includes('503') || msg.includes('unavailable') || msg.includes('overloaded')) {
    return 'TRANSIENT';
  }
  return 'TRANSIENT';
};

const RETRYABLE_CATEGORIES = new Set(['RATE_LIMIT', 'TRANSIENT']);

// One client per API key, reused across calls.
const clientCache = new Map();
const getGeminiClient = (apiKey) => {
  if (!clientCache.has(apiKey)) {
    clientCache.set(apiKey, new GoogleGenAI({ apiKey }));
  }
  return clientCache.get(apiKey);
};

const parseJsonText = (rawText) => {
  const text = String(rawText || '').trim();
  try {
    return JSON.parse(text);
  } catch {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (fenced) {
      try {
        return JSON.parse(fenced[1]);
      } catch {
        /* fall through */
      }
    }
    // Last resort: first {...} span
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(text.slice(first, last + 1));
      } catch {
        /* fall through */
      }
    }
    throw new LlmProviderError('Model returned invalid JSON', 'INVALID_JSON');
  }
};

const toUsage = (usageMetadata) =>
  usageMetadata
    ? {
        promptTokens: usageMetadata.promptTokenCount || 0,
        completionTokens: usageMetadata.candidatesTokenCount || 0,
        totalTokens: usageMetadata.totalTokenCount || 0,
      }
    : null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Build an AbortController that fires on timeout or when the caller's signal aborts.
 */
const linkAbort = ({ timeoutMs, signal }) => {
  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error('LLM call timed out')), timeoutMs) : null;
  const onAbort = () => controller.abort(signal.reason || new Error('Aborted by caller'));
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  };
  return { controller, cleanup };
};

class GeminiProvider {
  /**
   * @param {object} options
   * @param {string} [options.apiKey]
   * @param {string} [options.model]
   * @param {string[]} [options.fallbackModels] - tried in order when the primary model is unavailable
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxRetries] - retries for RATE_LIMIT/TRANSIENT errors (default 0)
   * @param {number} [options.retryBaseDelayMs]
   * @param {number} [options.temperature]
   * @param {number} [options.maxOutputTokens]
   * @param {string} [options.metricName] - metric prefix for latency recording
   * @param {string} [options.thinkingLevel] - Gemini thinking level (e.g. 'LOW'); unset = model default
   */
  constructor({
    apiKey = process.env.GEMINI_API_KEY,
    model = process.env.AI_EXTRACTION_MODEL || 'gemini-3.5-flash',
    fallbackModels = [],
    timeoutMs = 120000,
    maxRetries = 0,
    retryBaseDelayMs = 800,
    temperature = 0.1,
    maxOutputTokens = 8192,
    metricName = 'llm',
    thinkingLevel = null,
  } = {}) {
    this.providerName = 'gemini';
    this.apiKey = apiKey;
    this.model = model;
    this.fallbackModels = Array.isArray(fallbackModels) ? fallbackModels.filter(Boolean) : [];
    this.timeoutMs = timeoutMs;
    this.maxRetries = Math.max(0, Number(maxRetries) || 0);
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.temperature = temperature;
    this.maxOutputTokens = maxOutputTokens;
    this.metricName = metricName;
    this.thinkingLevel = thinkingLevel || null;
  }

  assertConfigured(signal) {
    if (!this.apiKey) {
      throw new LlmProviderError('No Gemini API key configured', 'AUTH_ERROR');
    }
    if (signal?.aborted) {
      throw new LlmProviderError('LLM call aborted before start', 'ABORTED');
    }
  }

  async runWithPolicy(operation, { signal, requestId, metric }) {
    const models = [this.model, ...this.fallbackModels.filter((m) => m !== this.model)];
    let lastError = null;

    for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
      const model = models[modelIndex];
      for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
        const startedAt = Date.now();
        try {
          const result = await operation(model);
          recordDuration(`${metric}.latency`, Date.now() - startedAt, {
            requestId,
            model,
            provider: this.providerName,
            outcome: 'ok',
            attempt,
          });
          return { ...result, model };
        } catch (err) {
          const category = signal?.aborted ? 'ABORTED' : classifyProviderError(err);
          recordDuration(`${metric}.latency`, Date.now() - startedAt, {
            requestId,
            model,
            provider: this.providerName,
            outcome: category,
            attempt,
          });
          lastError =
            err instanceof LlmProviderError
              ? err
              : new LlmProviderError(err?.message || 'LLM call failed', category, err);
          if (category === 'ABORTED' || category === 'AUTH_ERROR') throw lastError;
          if (category === 'MODEL_UNAVAILABLE') break; // try next model
          if (!RETRYABLE_CATEGORIES.has(category) || attempt >= this.maxRetries) break;
          await sleep(this.retryBaseDelayMs * 2 ** attempt);
        }
      }
      // Only fall back to the next model when the model itself was unavailable or overloaded.
      if (!lastError || !['MODEL_UNAVAILABLE', 'TRANSIENT'].includes(lastError.category)) break;
    }
    throw lastError || new LlmProviderError('LLM call failed', 'TRANSIENT');
  }

  /**
   * Generate JSON. If `schema` (a Zod schema) is supplied the parsed data is validated and
   * a SCHEMA_INVALID error is thrown on mismatch.
   */
  async generateStructuredJson({
    systemInstruction,
    userPrompt,
    requestId,
    signal = undefined,
    schema = null,
    temperature = undefined,
    maxOutputTokens = undefined,
    timeoutMs = undefined,
  }) {
    this.assertConfigured(signal);
    const ai = getGeminiClient(this.apiKey);

    const result = await this.runWithPolicy(
      async (model) => {
        const { controller, cleanup } = linkAbort({ timeoutMs: timeoutMs ?? this.timeoutMs, signal });
        try {
          const response = await ai.models.generateContent({
            model,
            contents: userPrompt,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
              temperature: temperature ?? this.temperature,
              maxOutputTokens: maxOutputTokens ?? this.maxOutputTokens,
              ...(this.thinkingLevel ? { thinkingConfig: { thinkingLevel: this.thinkingLevel } } : {}),
              abortSignal: controller.signal,
            },
          });
          return { data: parseJsonText(response.text || ''), usage: toUsage(response.usageMetadata) };
        } finally {
          cleanup();
        }
      },
      { signal, requestId, metric: `${this.metricName}.json` }
    );

    let data = result.data;
    if (schema) {
      const parsed = schema.safeParse(data);
      if (!parsed.success) {
        throw new LlmProviderError(
          `Model output failed schema validation: ${parsed.error.issues[0]?.message || 'invalid'}`,
          'SCHEMA_INVALID'
        );
      }
      data = parsed.data;
    }

    return {
      data,
      provider: this.providerName,
      model: result.model,
      requestId,
      usage: result.usage,
    };
  }

  /**
   * Plain text generation (markdown, prose).
   */
  async generateText({
    systemInstruction,
    userPrompt,
    requestId,
    signal = undefined,
    temperature = undefined,
    maxOutputTokens = undefined,
    timeoutMs = undefined,
  }) {
    this.assertConfigured(signal);
    const ai = getGeminiClient(this.apiKey);
    const result = await this.runWithPolicy(
      async (model) => {
        const { controller, cleanup } = linkAbort({ timeoutMs: timeoutMs ?? this.timeoutMs, signal });
        try {
          const response = await ai.models.generateContent({
            model,
            contents: userPrompt,
            config: {
              ...(systemInstruction ? { systemInstruction } : {}),
              temperature: temperature ?? this.temperature,
              maxOutputTokens: maxOutputTokens ?? this.maxOutputTokens,
              ...(this.thinkingLevel ? { thinkingConfig: { thinkingLevel: this.thinkingLevel } } : {}),
              abortSignal: controller.signal,
            },
          });
          return { text: response.text || '', usage: toUsage(response.usageMetadata) };
        } finally {
          cleanup();
        }
      },
      { signal, requestId, metric: `${this.metricName}.text` }
    );
    return { text: result.text, provider: this.providerName, model: result.model, requestId, usage: result.usage };
  }

  /**
   * Stream text deltas. Yields { delta, text } objects; records first-token latency.
   * No retries mid-stream (a partially consumed stream cannot be replayed safely).
   */
  async *streamText({
    systemInstruction,
    userPrompt,
    requestId,
    signal = undefined,
    temperature = undefined,
    maxOutputTokens = undefined,
    timeoutMs = undefined,
    responseMimeType = undefined,
  }) {
    this.assertConfigured(signal);
    const ai = getGeminiClient(this.apiKey);
    const { controller, cleanup } = linkAbort({ timeoutMs: timeoutMs ?? this.timeoutMs, signal });
    const startedAt = Date.now();
    let firstTokenRecorded = false;
    let text = '';
    try {
      const stream = await ai.models.generateContentStream({
        model: this.model,
        contents: userPrompt,
        config: {
          ...(systemInstruction ? { systemInstruction } : {}),
          ...(responseMimeType ? { responseMimeType } : {}),
          temperature: temperature ?? this.temperature,
          maxOutputTokens: maxOutputTokens ?? this.maxOutputTokens,
              ...(this.thinkingLevel ? { thinkingConfig: { thinkingLevel: this.thinkingLevel } } : {}),
          abortSignal: controller.signal,
        },
      });
      for await (const chunk of stream) {
        const delta = chunk?.text || '';
        if (!delta) continue;
        if (!firstTokenRecorded) {
          firstTokenRecorded = true;
          recordDuration(`${this.metricName}.stream.first_token`, Date.now() - startedAt, {
            requestId,
            model: this.model,
          });
        }
        text += delta;
        yield { delta, text };
      }
      recordDuration(`${this.metricName}.stream.total`, Date.now() - startedAt, {
        requestId,
        model: this.model,
        outcome: 'ok',
      });
    } catch (err) {
      const category = signal?.aborted ? 'ABORTED' : classifyProviderError(err);
      throw err instanceof LlmProviderError ? err : new LlmProviderError(err?.message || 'Stream failed', category, err);
    } finally {
      cleanup();
    }
  }
}

module.exports = {
  GeminiProvider,
  LlmProviderError,
  classifyProviderError,
  getGeminiClient,
  parseJsonText,
};
