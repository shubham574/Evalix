const env = require('../../../config/env');
const {
  GeminiProvider,
  LlmProviderError,
  classifyProviderError,
} = require('../../common/ai/gemini.provider');

/**
 * Backward-compatible Gemini structured-JSON provider used across Modules 2–7.
 *
 * Now a thin subclass of the shared GeminiProvider (modules/common/ai/gemini.provider.js),
 * which reuses one SDK client per API key, supports per-call overrides, streaming,
 * optional retries/fallback models and latency metrics. Constructor defaults and the
 * `generateStructuredJson({ systemInstruction, userPrompt, requestId, signal })` contract
 * are unchanged, so existing callers and test doubles keep working.
 */
class GeminiExtractionProvider extends GeminiProvider {
  constructor({
    apiKey = env.GEMINI_API_KEY,
    model = env.AI_EXTRACTION_MODEL,
    timeoutMs = env.DOCUMENT_EXTRACTION_TIMEOUT_MS,
    ...rest
  } = {}) {
    super({ apiKey, model, timeoutMs, metricName: rest.metricName || 'llm.extraction', ...rest });
  }
}

module.exports = {
  GeminiExtractionProvider,
  LlmProviderError,
  classifyProviderError,
};
