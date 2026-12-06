const asyncHandler = require('../../../../utils/asyncHandler');
const { createGeminiLiveService } = require('./gemini-live.service');

/**
 * HTTP layer for Gemini Live voice. The service is bound lazily to the orchestrator's
 * active runtime so tests that swap the runtime (setRuntimeService) get a consistent pair.
 */
let getRuntime = () => require('../../interview-orchestrator.controller').getRuntimeService();
let serviceOverride = null;
let cached = { runtime: null, service: null };

const getService = () => {
  if (serviceOverride) return serviceOverride;
  const runtime = getRuntime();
  if (cached.runtime !== runtime) cached = { runtime, service: createGeminiLiveService({ runtime }) };
  return cached.service;
};

/** Test hook: inject a fully built service (e.g. with a mocked token client), or null to reset. */
const setGeminiLiveService = (service) => {
  serviceOverride = service || null;
};

const getVoiceConfig = asyncHandler(async (req, res) => {
  const data = await getService().getVoiceConfig({ sessionId: req.params.sessionId, userId: req.auth.userId });
  res.status(200).json({ success: true, data });
});

const issueLiveToken = asyncHandler(async (req, res) => {
  const data = await getService().issueLiveToken({
    sessionId: req.params.sessionId,
    userId: req.auth.userId,
    consentGranted: req.body?.consentGranted === true,
    reconnect: req.body?.reconnect === true,
  });
  // Ephemeral credentials must never be cached by browsers or proxies.
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ success: true, data });
});

const executeLiveTool = asyncHandler(async (req, res) => {
  const data = await getService().executeTool({
    sessionId: req.params.sessionId,
    userId: req.auth.userId,
    callId: req.body.callId,
    name: req.body.name,
    args: req.body.args || {},
  });
  res.status(200).json({ success: true, data });
});

const persistLiveTurn = asyncHandler(async (req, res) => {
  const data = await getService().persistTranscriptTurn({
    sessionId: req.params.sessionId,
    userId: req.auth.userId,
    idempotencyKey: req.body.idempotencyKey,
    speaker: req.body.speaker,
    text: req.body.text,
    interrupted: req.body.interrupted === true,
    startedAt: req.body.startedAt || null,
    endedAt: req.body.endedAt || null,
  });
  res.status(data.persisted && !data.replayed ? 201 : 200).json({ success: true, data });
});

const changeVoiceProvider = asyncHandler(async (req, res) => {
  const data = await getService().fallbackToLegacy({
    sessionId: req.params.sessionId,
    userId: req.auth.userId,
    reason: req.body?.reason || 'CANDIDATE_REQUESTED',
  });
  res.status(200).json({ success: true, data });
});

module.exports = {
  setGeminiLiveService,
  getService,
  getVoiceConfig,
  issueLiveToken,
  executeLiveTool,
  persistLiveTurn,
  changeVoiceProvider,
  __setRuntimeGetter: (fn) => {
    getRuntime = fn;
  },
};
