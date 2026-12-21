require('dotenv').config();
const path = require('path');

const nodeEnv = process.env.NODE_ENV || 'development';
const allowUnscanned =
  process.env.DOCUMENT_EXTRACTION_ALLOW_UNSCANNED !== undefined
    ? process.env.DOCUMENT_EXTRACTION_ALLOW_UNSCANNED === 'true'
    : false;

if (
  ['production', 'staging'].includes(nodeEnv) &&
  allowUnscanned &&
  process.env.DOCUMENT_EXTRACTION_ALLOW_UNSCANNED_OVERRIDE !== 'true'
) {
  throw new Error(
    `Security policy violation: DOCUMENT_EXTRACTION_ALLOW_UNSCANNED=true is forbidden in ${nodeEnv} without DOCUMENT_EXTRACTION_ALLOW_UNSCANNED_OVERRIDE=true`
  );
}

// Signing secret for document download links (audit S-7). Never a well-known string: production
// and staging must configure one; elsewhere an unset secret gets a random per-process value
// (links then work only on the process that issued them, until restart; TTL is minutes).
const resolveDocumentSigningSecret = () => {
  const configured = process.env.DOCUMENT_SIGNING_SECRET || process.env.JWT_SECRET;
  if (configured) return configured;
  if (['production', 'staging'].includes(nodeEnv)) {
    throw new Error(`DOCUMENT_SIGNING_SECRET must be set when NODE_ENV=${nodeEnv}`);
  }
  if (nodeEnv !== 'test') {
    console.warn('[config] DOCUMENT_SIGNING_SECRET is not set; using a random per-process secret.');
  }
  return require('crypto').randomBytes(32).toString('hex');
};

module.exports = {
  PORT: process.env.PORT || 5000,
  NODE_ENV: nodeEnv,
  MONGODB_URI: process.env.MONGODB_URI,
  // No fallback (audit S-7); nothing in the v1 API signs JWTs (Clerk issues the tokens).
  JWT_SECRET: process.env.JWT_SECRET || null,
  JWT_EXPIRE: process.env.JWT_EXPIRE || '7d',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  LIVE_INTERVIEW_GEMINI_API_KEY: process.env.LIVE_INTERVIEW_GEMINI_API_KEY,
  ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY,
  ELEVENLABS_VOICE_ID: process.env.ELEVENLABS_VOICE_ID || 'EXAVITQu4vr4xnSDxMaL',
  CLIENT_URL: process.env.CLIENT_URL || 'http://localhost:5173',

  // Module 1: Candidate Intake & Secure Document Storage
  DOCUMENT_STORAGE_PROVIDER: process.env.DOCUMENT_STORAGE_PROVIDER || 'local',
  DOCUMENT_STORAGE_PATH:
    process.env.DOCUMENT_STORAGE_PATH || path.join(__dirname, '..', 'storage', 'private'),
  MAX_DOCUMENT_SIZE_BYTES: Number(process.env.MAX_DOCUMENT_SIZE_BYTES) || 5 * 1024 * 1024, // 5MB default
  DOCUMENT_SIGNED_URL_TTL_SECONDS: Number(process.env.DOCUMENT_SIGNED_URL_TTL_SECONDS) || 300,
  DOCUMENT_RETENTION_DAYS: Number(process.env.DOCUMENT_RETENTION_DAYS) || 90,
  DOCUMENT_SIGNING_SECRET: resolveDocumentSigningSecret(),
  // Built-in static malware scanner runs by default; set MALWARE_SCAN_ENABLED=false to disable (not recommended).
  MALWARE_SCAN_ENABLED: process.env.MALWARE_SCAN_ENABLED !== 'false',
  // Optional ClamAV (clamd) engine, used in addition to the built-in scanner when CLAMAV_HOST is set.
  CLAMAV_HOST: process.env.CLAMAV_HOST || '',
  CLAMAV_PORT: Number(process.env.CLAMAV_PORT) || 3310,
  CLAMAV_TIMEOUT_MS: Number(process.env.CLAMAV_TIMEOUT_MS) || 30000,

  // Module 2: Resume & Job Description Intelligence Engine
  DOCUMENT_EXTRACTION_ENABLED: process.env.DOCUMENT_EXTRACTION_ENABLED !== 'false',
  DOCUMENT_EXTRACTION_MAX_PAGES: Number(process.env.DOCUMENT_EXTRACTION_MAX_PAGES) || 30,
  DOCUMENT_EXTRACTION_MAX_CHARACTERS: Number(process.env.DOCUMENT_EXTRACTION_MAX_CHARACTERS) || 100000,
  DOCUMENT_EXTRACTION_CHUNK_SIZE: Number(process.env.DOCUMENT_EXTRACTION_CHUNK_SIZE) || 12000,
  DOCUMENT_EXTRACTION_CHUNK_OVERLAP: Number(process.env.DOCUMENT_EXTRACTION_CHUNK_OVERLAP) || 800,
  // Resume chunks extracted in parallel (each is one LLM call of ~30-60s).
  DOCUMENT_EXTRACTION_CHUNK_CONCURRENCY: Number(process.env.DOCUMENT_EXTRACTION_CHUNK_CONCURRENCY) || 3,
  DOCUMENT_EXTRACTION_WORKER_CONCURRENCY: Number(process.env.DOCUMENT_EXTRACTION_WORKER_CONCURRENCY) || 2,
  DOCUMENT_EXTRACTION_MAX_ATTEMPTS: Number(process.env.DOCUMENT_EXTRACTION_MAX_ATTEMPTS) || 3,
  DOCUMENT_EXTRACTION_RETRY_DELAY_MS: Number(process.env.DOCUMENT_EXTRACTION_RETRY_DELAY_MS) || 5000,
  DOCUMENT_EXTRACTION_JOB_LEASE_MS: Number(process.env.DOCUMENT_EXTRACTION_JOB_LEASE_MS) || 120000,
  DOCUMENT_EXTRACTION_HEARTBEAT_INTERVAL_MS:
    Number(process.env.DOCUMENT_EXTRACTION_HEARTBEAT_INTERVAL_MS) ||
    Math.max(1000, Math.floor((Number(process.env.DOCUMENT_EXTRACTION_JOB_LEASE_MS) || 120000) / 3)),
  DOCUMENT_EXTRACTION_TIMEOUT_MS: Number(process.env.DOCUMENT_EXTRACTION_TIMEOUT_MS) || 120000,
  DOCUMENT_EXTRACTION_ALLOW_UNSCANNED: allowUnscanned,
  DOCUMENT_EXTRACTION_ALLOW_UNSCANNED_OVERRIDE:
    process.env.DOCUMENT_EXTRACTION_ALLOW_UNSCANNED_OVERRIDE === 'true',
  DOCUMENT_EXTRACTION_MANUAL_RETRY_COOLDOWN_MS:
    process.env.DOCUMENT_EXTRACTION_MANUAL_RETRY_COOLDOWN_MS !== undefined
      ? Number(process.env.DOCUMENT_EXTRACTION_MANUAL_RETRY_COOLDOWN_MS)
      : 60000,
  DOCUMENT_EXTRACTION_MANUAL_RETRY_RATE_WINDOW_MS:
    process.env.DOCUMENT_EXTRACTION_MANUAL_RETRY_RATE_WINDOW_MS !== undefined
      ? Number(process.env.DOCUMENT_EXTRACTION_MANUAL_RETRY_RATE_WINDOW_MS)
      : 15 * 60 * 1000,
  DOCUMENT_EXTRACTION_MANUAL_RETRY_RATE_MAX:
    process.env.DOCUMENT_EXTRACTION_MANUAL_RETRY_RATE_MAX !== undefined
      ? Number(process.env.DOCUMENT_EXTRACTION_MANUAL_RETRY_RATE_MAX)
      : 5,
  DOCUMENT_EXTRACTION_MAX_DOCX_UNCOMPRESSED_BYTES:
    Number(process.env.DOCUMENT_EXTRACTION_MAX_DOCX_UNCOMPRESSED_BYTES) || 20 * 1024 * 1024,
  AI_EXTRACTION_MODEL: process.env.AI_EXTRACTION_MODEL || 'gemini-3.5-flash',
  // Structured-LLM engine for the v1 modules: 'langchain' (default) or 'native' (@google/genai).
  LLM_ENGINE: process.env.LLM_ENGINE === 'native' ? 'native' : 'langchain',
  // Module 5 per-turn decision: 'langgraph' (StateGraph) or 'legacy' (plain sequential calls)
  INTERVIEW_TURN_ENGINE: process.env.INTERVIEW_TURN_ENGINE === 'legacy' ? 'legacy' : 'langgraph',
  // Optional second Gemini model tried when the primary fails (e.g. overloaded / rate limited).
  LLM_FALLBACK_MODEL: process.env.LLM_FALLBACK_MODEL || '',
  LLM_MAX_RETRIES:
    process.env.LLM_MAX_RETRIES !== undefined ? Number(process.env.LLM_MAX_RETRIES) : 2,
  // Output budget per structured-JSON call. Gemini 3.x thinking tokens count against it, so a low
  // cap truncates long JSON (e.g. a full resume extraction) mid-object.
  LLM_MAX_OUTPUT_TOKENS: Number(process.env.LLM_MAX_OUTPUT_TOKENS) || 32768,
  // Optional cross-provider fallbacks (also need `npm i @langchain/openai` / `@langchain/anthropic`).
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  LLM_FALLBACK_OPENAI_MODEL: process.env.LLM_FALLBACK_OPENAI_MODEL || '',
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || '',
  LLM_FALLBACK_ANTHROPIC_MODEL: process.env.LLM_FALLBACK_ANTHROPIC_MODEL || '',

  // Module 3: Candidate Intelligence & Job Requirement Analysis Engine
  CANDIDATE_INTELLIGENCE_ENABLED: process.env.CANDIDATE_INTELLIGENCE_ENABLED !== 'false',
  CANDIDATE_INTELLIGENCE_WORKER_CONCURRENCY:
    Number(process.env.CANDIDATE_INTELLIGENCE_WORKER_CONCURRENCY) || 2,
  CANDIDATE_INTELLIGENCE_MAX_ATTEMPTS:
    Number(process.env.CANDIDATE_INTELLIGENCE_MAX_ATTEMPTS) || 3,
  CANDIDATE_INTELLIGENCE_RETRY_DELAY_MS:
    Number(process.env.CANDIDATE_INTELLIGENCE_RETRY_DELAY_MS) || 5000,
  CANDIDATE_INTELLIGENCE_JOB_LEASE_MS:
    Number(process.env.CANDIDATE_INTELLIGENCE_JOB_LEASE_MS) || 120000,
  CANDIDATE_INTELLIGENCE_SEMANTIC_MATCHING_ENABLED:
    process.env.CANDIDATE_INTELLIGENCE_SEMANTIC_MATCHING_ENABLED !== 'false',

  // Module 4: Intelligent Interview Blueprint Generator
  INTERVIEW_BLUEPRINT_ENABLED: process.env.INTERVIEW_BLUEPRINT_ENABLED !== 'false',
  INTERVIEW_BLUEPRINT_DEFAULT_DURATION_MINUTES:
    Number(process.env.INTERVIEW_BLUEPRINT_DEFAULT_DURATION_MINUTES) || 45,
  INTERVIEW_BLUEPRINT_WORKER_CONCURRENCY:
    Number(process.env.INTERVIEW_BLUEPRINT_WORKER_CONCURRENCY) || 2,
  INTERVIEW_BLUEPRINT_MAX_ATTEMPTS:
    Number(process.env.INTERVIEW_BLUEPRINT_MAX_ATTEMPTS) || 3,
  INTERVIEW_BLUEPRINT_RETRY_DELAY_MS:
    Number(process.env.INTERVIEW_BLUEPRINT_RETRY_DELAY_MS) || 5000,
  INTERVIEW_BLUEPRINT_JOB_LEASE_MS:
    Number(process.env.INTERVIEW_BLUEPRINT_JOB_LEASE_MS) || 120000,
  INTERVIEW_BLUEPRINT_REGENERATE_RATE_WINDOW_MS:
    process.env.INTERVIEW_BLUEPRINT_REGENERATE_RATE_WINDOW_MS !== undefined
      ? Number(process.env.INTERVIEW_BLUEPRINT_REGENERATE_RATE_WINDOW_MS)
      : 15 * 60 * 1000,
  INTERVIEW_BLUEPRINT_REGENERATE_RATE_MAX:
    process.env.INTERVIEW_BLUEPRINT_REGENERATE_RATE_MAX !== undefined
      ? Number(process.env.INTERVIEW_BLUEPRINT_REGENERATE_RATE_MAX)
      : 5,
  // No hardcoded fallback: when unset, internal service routes are disabled (503).
  // Under NODE_ENV=test only, a random per-process secret is generated so test suites
  // can exercise the internal routes by reading this value.
  INTERNAL_ORCHESTRATOR_SECRET:
    process.env.INTERNAL_ORCHESTRATOR_SECRET ||
    (nodeEnv === 'test' ? `test-${require('crypto').randomBytes(24).toString('hex')}` : ''),

  // Module 5: Live AI Interview Orchestration Engine
  INTERVIEW_ORCHESTRATOR_ENABLED:
    process.env.INTERVIEW_ORCHESTRATOR_ENABLED !== 'false',
  INTERVIEW_ORCHESTRATOR_MAX_FOLLOW_UPS_PER_QUESTION:
    Number(process.env.INTERVIEW_ORCHESTRATOR_MAX_FOLLOW_UPS_PER_QUESTION) || 2,
  INTERVIEW_ORCHESTRATOR_THINKING_GRACE_MS:
    Number(process.env.INTERVIEW_ORCHESTRATOR_THINKING_GRACE_MS) || 30000,
  INTERVIEW_ORCHESTRATOR_INACTIVITY_TIMEOUT_MS:
    Number(process.env.INTERVIEW_ORCHESTRATOR_INACTIVITY_TIMEOUT_MS) || 300000,
  // How long a session may sit idle before the inactivity sweeper abandons it. Deliberately much
  // longer than the 5-minute inactivity timeout above: candidates legitimately think, step away or
  // take a paused break, and abandoning is permanent.
  INTERVIEW_ORCHESTRATOR_ABANDON_AFTER_MS:
    Number(process.env.INTERVIEW_ORCHESTRATOR_ABANDON_AFTER_MS) || 2 * 60 * 60 * 1000,
  INTERVIEW_ORCHESTRATOR_PAUSED_ABANDON_AFTER_MS:
    Number(process.env.INTERVIEW_ORCHESTRATOR_PAUSED_ABANDON_AFTER_MS) || 24 * 60 * 60 * 1000,
  INTERVIEW_ORCHESTRATOR_MEMORY_SNAPSHOT_INTERVAL:
    Number(process.env.INTERVIEW_ORCHESTRATOR_MEMORY_SNAPSHOT_INTERVAL) || 3,
  INTERVIEW_ORCHESTRATOR_LLM_TIMEOUT_MS:
    Number(process.env.INTERVIEW_ORCHESTRATOR_LLM_TIMEOUT_MS) || 20000,
  // Model for the live turn planner (defaults to AI_EXTRACTION_MODEL).
  INTERVIEW_ORCHESTRATOR_MODEL: process.env.INTERVIEW_ORCHESTRATOR_MODEL || '',
  // Slightly higher than extraction for natural conversational phrasing.
  INTERVIEW_ORCHESTRATOR_TEMPERATURE:
    process.env.INTERVIEW_ORCHESTRATOR_TEMPERATURE !== undefined
      ? Number(process.env.INTERVIEW_ORCHESTRATOR_TEMPERATURE)
      : 0.4,
  // Gemini thinking level for the live turn planner. The planner sits on the critical path of
  // every turn; unconstrained thinking measured p50 5.3 s / p95 12.2 s (docs/performance).
  // 'LOW' | 'MEDIUM' | 'HIGH'; set to 'DEFAULT' to leave the model default.
  INTERVIEW_ORCHESTRATOR_THINKING_LEVEL:
    process.env.INTERVIEW_ORCHESTRATOR_THINKING_LEVEL === 'DEFAULT'
      ? null
      : process.env.INTERVIEW_ORCHESTRATOR_THINKING_LEVEL || 'LOW',
  // Hedged planner request: start a second identical call if the first has not answered
  // within this many ms (0 disables). Cuts the provider latency tail.
  INTERVIEW_ORCHESTRATOR_HEDGE_MS:
    process.env.INTERVIEW_ORCHESTRATOR_HEDGE_MS !== undefined
      ? Number(process.env.INTERVIEW_ORCHESTRATOR_HEDGE_MS)
      : 6000,
  // Output cap for the planner (thinking tokens may count against it, so keep headroom).
  INTERVIEW_ORCHESTRATOR_MAX_OUTPUT_TOKENS:
    Number(process.env.INTERVIEW_ORCHESTRATOR_MAX_OUTPUT_TOKENS) || 2048,
  // Server-driven preparation handoff: when resume + JD extraction completes, enqueue the
  // candidate analysis automatically (the client's /analyze call stays idempotent).
  PREPARATION_AUTO_HANDOFF: process.env.PREPARATION_AUTO_HANDOFF !== 'false',
  // Immutable per-session context (blueprint, candidate analysis) cached in-process per turn.
  INTERVIEW_CONTEXT_CACHE_TTL_MS: Number(process.env.INTERVIEW_CONTEXT_CACHE_TTL_MS) || 30 * 60 * 1000,
  INTERVIEW_CONTEXT_CACHE_MAX_ENTRIES: Number(process.env.INTERVIEW_CONTEXT_CACHE_MAX_ENTRIES) || 500,
  // Max time a single turn may hold the session processing lock.
  INTERVIEW_ORCHESTRATOR_TURN_LOCK_MS:
    Number(process.env.INTERVIEW_ORCHESTRATOR_TURN_LOCK_MS) || 60000,
  // --- Voice provider / Gemini Live (speech-to-speech) ---
  // Text interviews ignore these settings entirely.
  INTERVIEW_VOICE_PROVIDER: (process.env.INTERVIEW_VOICE_PROVIDER || 'elevenlabs').toLowerCase(),
  GEMINI_LIVE_ENABLED: process.env.GEMINI_LIVE_ENABLED === 'true',
  GEMINI_LIVE_MODEL: process.env.GEMINI_LIVE_MODEL || 'gemini-4-live',
  GEMINI_LIVE_API_VERSION: process.env.GEMINI_LIVE_API_VERSION || 'v1beta',
  // Empty = the model's default voice. Gemini preset names only (not ElevenLabs voice ids).
  GEMINI_LIVE_VOICE_NAME: process.env.GEMINI_LIVE_VOICE_NAME || '',
  GEMINI_LIVE_LANGUAGE_CODE: process.env.GEMINI_LIVE_LANGUAGE_CODE || 'en-IN',
  // Silence (ms) after speech before Gemini treats the candidate's turn as finished.
  GEMINI_LIVE_SILENCE_MS: Math.min(3000, Math.max(300, Number(process.env.GEMINI_LIVE_SILENCE_MS) || 1200)),
  // Opening small talk is capped: after this many candidate warm-up turns the interview starts.
  GEMINI_LIVE_WARMUP_MAX_TURNS: Number(process.env.GEMINI_LIVE_WARMUP_MAX_TURNS) || 3,
  // Rollout gate: comma-separated Clerk user ids allowed to use Gemini Live. Empty = everyone
  // (only when GEMINI_LIVE_ENABLED=true). Keep it restricted until data-use terms are in place.
  GEMINI_LIVE_ALLOWED_USER_IDS: (process.env.GEMINI_LIVE_ALLOWED_USER_IDS || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean),
  GEMINI_LIVE_TOKEN_TTL_MS: Number(process.env.GEMINI_LIVE_TOKEN_TTL_MS) || 30 * 60 * 1000,
  GEMINI_LIVE_NEW_SESSION_WINDOW_MS: Number(process.env.GEMINI_LIVE_NEW_SESSION_WINDOW_MS) || 60 * 1000,
  GEMINI_LIVE_TOKEN_RATE_WINDOW_MS: Number(process.env.GEMINI_LIVE_TOKEN_RATE_WINDOW_MS) || 10 * 60 * 1000,
  GEMINI_LIVE_TOKEN_RATE_MAX: Number(process.env.GEMINI_LIVE_TOKEN_RATE_MAX) || 20,
  GEMINI_LIVE_TOOL_RATE_MAX_PER_MINUTE: Number(process.env.GEMINI_LIVE_TOOL_RATE_MAX_PER_MINUTE) || 60,
  INTERVIEW_ORCHESTRATOR_REQUIRE_CONSENT:
    process.env.INTERVIEW_ORCHESTRATOR_REQUIRE_CONSENT !== 'false',
  INTERVIEW_ORCHESTRATOR_TURN_RATE_WINDOW_MS:
    process.env.INTERVIEW_ORCHESTRATOR_TURN_RATE_WINDOW_MS !== undefined
      ? Number(process.env.INTERVIEW_ORCHESTRATOR_TURN_RATE_WINDOW_MS)
      : 60 * 1000,
  INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX:
    process.env.INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX !== undefined
      ? Number(process.env.INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX)
      : 30,

  // Module 6: AI Interview Evaluation & Reporting Engine
  INTERVIEW_EVALUATION_ENABLED:
    process.env.INTERVIEW_EVALUATION_ENABLED !== 'false',
  INTERVIEW_EVALUATION_WORKER_CONCURRENCY:
    Number(process.env.INTERVIEW_EVALUATION_WORKER_CONCURRENCY) || 2,
  INTERVIEW_EVALUATION_MAX_ATTEMPTS:
    Number(process.env.INTERVIEW_EVALUATION_MAX_ATTEMPTS) || 3,
  INTERVIEW_EVALUATION_RETRY_DELAY_MS:
    Number(process.env.INTERVIEW_EVALUATION_RETRY_DELAY_MS) || 5000,
  INTERVIEW_EVALUATION_JOB_LEASE_MS:
    Number(process.env.INTERVIEW_EVALUATION_JOB_LEASE_MS) || 120000,
  INTERVIEW_EVALUATION_BATCH_SIZE:
    Number(process.env.INTERVIEW_EVALUATION_BATCH_SIZE) || 3,
  INTERVIEW_EVALUATION_MIN_COVERAGE_PERCENT:
    process.env.INTERVIEW_EVALUATION_MIN_COVERAGE_PERCENT !== undefined
      ? Number(process.env.INTERVIEW_EVALUATION_MIN_COVERAGE_PERCENT)
      : 50,
  INTERVIEW_EVALUATION_EXPOSE_CANDIDATE_SCORES:
    process.env.INTERVIEW_EVALUATION_EXPOSE_CANDIDATE_SCORES === 'true',
  INTERVIEW_EVALUATION_RETRY_RATE_WINDOW_MS:
    process.env.INTERVIEW_EVALUATION_RETRY_RATE_WINDOW_MS !== undefined
      ? Number(process.env.INTERVIEW_EVALUATION_RETRY_RATE_WINDOW_MS)
      : 15 * 60 * 1000,
  INTERVIEW_EVALUATION_RETRY_RATE_MAX:
    process.env.INTERVIEW_EVALUATION_RETRY_RATE_MAX !== undefined
      ? Number(process.env.INTERVIEW_EVALUATION_RETRY_RATE_MAX)
      : 5,

  // Module 7: Recruiter Decision Support & Candidate Development Intelligence
  DECISION_INTELLIGENCE_ENABLED:
    process.env.DECISION_INTELLIGENCE_ENABLED !== 'false',
  DECISION_INTELLIGENCE_WORKER_CONCURRENCY:
    Number(process.env.DECISION_INTELLIGENCE_WORKER_CONCURRENCY) || 2,
  DECISION_INTELLIGENCE_MAX_ATTEMPTS:
    Number(process.env.DECISION_INTELLIGENCE_MAX_ATTEMPTS) || 3,
  DECISION_INTELLIGENCE_RETRY_DELAY_MS:
    Number(process.env.DECISION_INTELLIGENCE_RETRY_DELAY_MS) || 5000,
  DECISION_INTELLIGENCE_JOB_LEASE_MS:
    Number(process.env.DECISION_INTELLIGENCE_JOB_LEASE_MS) || 120000,
  DECISION_INTELLIGENCE_CALIBRATION_MIN_SAMPLES:
    process.env.DECISION_INTELLIGENCE_CALIBRATION_MIN_SAMPLES !== undefined
      ? Number(process.env.DECISION_INTELLIGENCE_CALIBRATION_MIN_SAMPLES)
      : 5,
  PLATFORM_ADMIN_SECRET: process.env.PLATFORM_ADMIN_SECRET || '',

  // Module 8: Guided Practice & Focused Skill Practice Execution Engine
  GUIDED_PRACTICE_MAX_HINTS:
    process.env.GUIDED_PRACTICE_MAX_HINTS !== undefined
      ? Number(process.env.GUIDED_PRACTICE_MAX_HINTS)
      : 3,
  GUIDED_PRACTICE_MAX_ATTEMPTS:
    process.env.GUIDED_PRACTICE_MAX_ATTEMPTS !== undefined
      ? Number(process.env.GUIDED_PRACTICE_MAX_ATTEMPTS)
      : 3,
  FOCUSED_PRACTICE_MAX_QUESTIONS:
    process.env.FOCUSED_PRACTICE_MAX_QUESTIONS !== undefined
      ? Number(process.env.FOCUSED_PRACTICE_MAX_QUESTIONS)
      : 5,

  // ---------------------------------------------------------------- Candidate Intelligence Model
  // Redis working memory (a versioned cache of SessionMemory; MongoDB stays authoritative).
  // Enabled only when REDIS_ENABLED=true AND REDIS_URL is set; every failure falls back to Mongo.
  REDIS_ENABLED: process.env.REDIS_ENABLED === 'true' && Boolean(process.env.REDIS_URL),
  REDIS_URL: process.env.REDIS_URL || '',
  REDIS_KEY_PREFIX: process.env.REDIS_KEY_PREFIX || 'evalix:v1',
  REDIS_CONNECT_TIMEOUT_MS: Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 3000,
  // Per-command budget: a slow Redis must never slow an interview turn down.
  REDIS_COMMAND_TIMEOUT_MS: Number(process.env.REDIS_COMMAND_TIMEOUT_MS) || 150,
  REDIS_SESSION_MEMORY_TTL_SECONDS: Number(process.env.REDIS_SESSION_MEMORY_TTL_SECONDS) || 86400,
  REDIS_MEMORY_MAX_RECENT_TURNS: Number(process.env.REDIS_MEMORY_MAX_RECENT_TURNS) || 10,
  // Long-term candidate memory (episodic / semantic / procedural). Off by default: storing
  // cross-session memories of candidates is a product and privacy decision.
  CANDIDATE_MEMORY_ENABLED: process.env.CANDIDATE_MEMORY_ENABLED === 'true',
  // Consolidate mid-interview after this many new finalised candidate answers (0 = only at the end).
  CANDIDATE_MEMORY_MIDSESSION_BATCH_ANSWERS:
    process.env.CANDIDATE_MEMORY_MIDSESSION_BATCH_ANSWERS !== undefined
      ? Number(process.env.CANDIDATE_MEMORY_MIDSESSION_BATCH_ANSWERS)
      : 6,
  CANDIDATE_MEMORY_MAX_TURNS_PER_EXTRACTION: Number(process.env.CANDIDATE_MEMORY_MAX_TURNS_PER_EXTRACTION) || 24,
  CANDIDATE_MEMORY_WORKER_CONCURRENCY: Number(process.env.CANDIDATE_MEMORY_WORKER_CONCURRENCY) || 1,
  CANDIDATE_MEMORY_JOB_LEASE_MS: Number(process.env.CANDIDATE_MEMORY_JOB_LEASE_MS) || 180000,
  CANDIDATE_MEMORY_MAX_ATTEMPTS: Number(process.env.CANDIDATE_MEMORY_MAX_ATTEMPTS) || 4,
  CANDIDATE_MEMORY_MODEL: process.env.CANDIDATE_MEMORY_MODEL || '',
  // Retrieval budget for a new interview (items and rendered characters sent to the LLM).
  CANDIDATE_MEMORY_RETRIEVAL_MAX_FACTS: Number(process.env.CANDIDATE_MEMORY_RETRIEVAL_MAX_FACTS) || 12,
  CANDIDATE_MEMORY_RETRIEVAL_MAX_EPISODES: Number(process.env.CANDIDATE_MEMORY_RETRIEVAL_MAX_EPISODES) || 4,
  CANDIDATE_MEMORY_RETRIEVAL_MAX_PROCEDURES: Number(process.env.CANDIDATE_MEMORY_RETRIEVAL_MAX_PROCEDURES) || 3,
  CANDIDATE_MEMORY_RETRIEVAL_MAX_CHARS: Number(process.env.CANDIDATE_MEMORY_RETRIEVAL_MAX_CHARS) || 2400,

  // ---- Interview Strategy Engine (docs/architecture/INTERVIEW_STRATEGY_ENGINE.md)
  // Kill switch: false = previous behaviour (next unasked question in blueprint order).
  INTERVIEW_STRATEGY_ENABLED: process.env.INTERVIEW_STRATEGY_ENABLED !== 'false',
  // Optional JSON override of the ranking weights, e.g. {"importance":0.25,"order":0.1}.
  INTERVIEW_STRATEGY_WEIGHTS: process.env.INTERVIEW_STRATEGY_WEIGHTS || '',
  // Extraction reconciliation only re-enqueues intakes submitted within this window (audit P-7).
  DOCUMENT_EXTRACTION_RECONCILE_MAX_AGE_MS: Number(process.env.DOCUMENT_EXTRACTION_RECONCILE_MAX_AGE_MS) || 3 * 24 * 60 * 60 * 1000,
  // Legacy Gemini speech fallbacks (audit V-7): per-attempt timeout and total budget.
  GEMINI_SPEECH_CALL_TIMEOUT_MS: Number(process.env.GEMINI_SPEECH_CALL_TIMEOUT_MS) || 20000,
  GEMINI_SPEECH_TOTAL_BUDGET_MS: Number(process.env.GEMINI_SPEECH_TOTAL_BUDGET_MS) || 45000,
};
