import api, { API_BASE_URL, getLastAuthToken } from './axios';
import { API } from './endpoints';

const unwrap = (res) => res?.data?.data ?? res?.data;

export const evalixV1 = {
  // Module 1: Candidate Profile & Intakes
  getProfile: async () => unwrap(await api.get(API.V1.CANDIDATES.PROFILE)),
  createProfile: async (payload) => unwrap(await api.post(API.V1.CANDIDATES.PROFILE, payload)),
  updateProfile: async (payload) => unwrap(await api.put(API.V1.CANDIDATES.PROFILE, payload)),

  listIntakes: async () => unwrap(await api.get(API.V1.INTAKES.LIST)),
  createIntake: async (payload) => unwrap(await api.post(API.V1.INTAKES.CREATE, payload)),
  getIntake: async (intakeId) => unwrap(await api.get(API.V1.INTAKES.GET(intakeId))),
  uploadResume: async (intakeId, file) => {
    const fd = new FormData();
    fd.append('resume', file);
    return unwrap(await api.post(API.V1.INTAKES.UPLOAD_RESUME(intakeId), fd));
  },
  uploadJobDescription: async (intakeId, file) => {
    const fd = new FormData();
    fd.append('jobDescription', file);
    return unwrap(await api.post(API.V1.INTAKES.UPLOAD_JD(intakeId), fd));
  },
  submitIntake: async (intakeId) => unwrap(await api.post(API.V1.INTAKES.SUBMIT(intakeId), {})),

  // Module 2: Document Intelligence
  getExtractionStatus: async (intakeId) =>
    unwrap(await api.get(API.V1.INTAKES.EXTRACTION_STATUS(intakeId))),
  retryExtraction: async (intakeId, documentType) =>
    unwrap(await api.post(API.V1.INTAKES.RETRY_EXTRACTION(intakeId), { documentType })),

  // Module 3: Candidate Intelligence
  analyzeCandidateIntelligence: async (intakeId) =>
    unwrap(await api.post(API.V1.INTAKES.ANALYZE(intakeId), {})),
  completeCandidateReview: async (intakeId) =>
    unwrap(await api.post(API.V1.INTAKES.COMPLETE_REVIEW(intakeId), {})),
  getAnalysisStatus: async (intakeId) =>
    unwrap(await api.get(API.V1.INTAKES.ANALYSIS_STATUS(intakeId))),
  getCompleteAnalysis: async (intakeId) =>
    unwrap(await api.get(API.V1.INTAKES.ANALYSIS_COMPLETE(intakeId))),

  // Module 4: Interview Blueprint
  generateBlueprint: async (intakeId, config = {}) =>
    unwrap(await api.post(API.V1.INTAKES.GENERATE_BLUEPRINT(intakeId), config)),
  getBlueprintStatus: async (intakeId) =>
    unwrap(await api.get(API.V1.INTAKES.BLUEPRINT_STATUS(intakeId))),
  getCurrentBlueprint: async (intakeId) =>
    unwrap(await api.get(API.V1.INTAKES.BLUEPRINT_CURRENT(intakeId))),

  // Module 5 & 8: Live Sessions (REALISTIC_MOCK, GUIDED_PRACTICE, FOCUSED_SKILL_PRACTICE)
  createSession: async (intakeId, payload) =>
    unwrap(await api.post(API.V1.INTAKES.CREATE_SESSION(intakeId), payload)),
  getSession: async (sessionId) => unwrap(await api.get(API.V1.SESSIONS.GET(sessionId))),
  startSession: async (sessionId, consentGranted = true, voiceMode = 'LEGACY') =>
    unwrap(await api.post(API.V1.SESSIONS.START(sessionId), { consentGranted, voiceMode })),
  pauseSession: async (sessionId) => unwrap(await api.post(API.V1.SESSIONS.PAUSE(sessionId), {})),
  resumeSession: async (sessionId) => unwrap(await api.post(API.V1.SESSIONS.RESUME(sessionId), {})),
  endSession: async (sessionId, reason = 'CANDIDATE_ENDED') =>
    unwrap(await api.post(API.V1.SESSIONS.END(sessionId), { reason })),
  submitTurn: async (sessionId, payload) =>
    unwrap(await api.post(API.V1.SESSIONS.TURNS(sessionId), payload)),
  // Opening small talk (standard voice): Shristi's reaction + the first question. Not stored.
  warmUp: async (sessionId, transcriptText) =>
    unwrap(await api.post(API.V1.SESSIONS.WARM_UP(sessionId), { transcriptText })),
  getTranscript: async (sessionId) => unwrap(await api.get(API.V1.SESSIONS.TRANSCRIPT(sessionId))),

  // Module 5: Gemini Live voice (feature-flagged). The returned token is ephemeral:
  // keep it in memory only, never in storage.
  getVoiceConfig: async (sessionId) => unwrap(await api.get(API.V1.SESSIONS.VOICE_CONFIG(sessionId))),
  issueLiveToken: async (sessionId, { consentGranted = false, reconnect = false } = {}) =>
    unwrap(await api.post(API.V1.SESSIONS.LIVE_TOKEN(sessionId), { consentGranted, reconnect })),
  executeLiveTool: async (sessionId, { callId, name, args }) =>
    unwrap(await api.post(API.V1.SESSIONS.LIVE_TOOLS(sessionId), { callId, name, args: args || {} })),
  persistLiveTurn: async (sessionId, payload) =>
    unwrap(await api.post(API.V1.SESSIONS.LIVE_TURNS(sessionId), payload)),
  /**
   * Fire-and-forget transcript write that survives tab close (fetch keepalive). Idempotent on
   * the server (idempotencyKey), so sending a turn that also went through the queue is safe.
   */
  persistLiveTurnOnUnload: (sessionId, payload) => {
    const token = getLastAuthToken();
    if (!token || typeof fetch !== 'function') return false;
    try {
      fetch(`${API_BASE_URL}${API.V1.SESSIONS.LIVE_TURNS(sessionId)}`, {
        method: 'POST',
        keepalive: true,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  },
  fallbackToLegacyVoice: async (sessionId, reason = 'LIVE_VOICE_FAILURE') =>
    unwrap(await api.post(API.V1.SESSIONS.VOICE_PROVIDER(sessionId), { voiceProvider: 'LEGACY', reason })),

  // Module 8: Guided Practice
  requestHint: async (sessionId, { questionId, idempotencyKey }) =>
    unwrap(await api.post(API.V1.SESSIONS.HINT(sessionId), { questionId, idempotencyKey })),
  submitPracticeAttempt: async (sessionId, payload) =>
    unwrap(await api.post(API.V1.SESSIONS.ATTEMPTS(sessionId), payload)),
  getPracticeFeedback: async (sessionId, questionId = null) =>
    unwrap(
      await api.get(API.V1.SESSIONS.FEEDBACK(sessionId), {
        params: questionId ? { questionId } : undefined,
      })
    ),
  prepareRetry: async (sessionId, questionId = null) =>
    unwrap(await api.post(API.V1.SESSIONS.RETRY(sessionId), questionId ? { questionId } : {})),
  continuePracticeQuestion: async (sessionId, idempotencyKey) =>
    unwrap(await api.post(API.V1.SESSIONS.CONTINUE(sessionId), { idempotencyKey })),

  // Module 6: Evaluation & Report
  requestEvaluation: async (sessionId) =>
    unwrap(await api.post(API.V1.SESSIONS.REQUEST_EVALUATION(sessionId), {})),
  getEvaluationStatus: async (sessionId) =>
    unwrap(await api.get(API.V1.SESSIONS.EVALUATION_STATUS(sessionId))),
  getEvaluationReport: async (sessionId) =>
    unwrap(await api.get(API.V1.SESSIONS.REPORT(sessionId))),

  // Module 7: Student Coaching, Development Plan & Longitudinal Progress
  generateLearningInsights: async (sessionId) =>
    unwrap(await api.post(API.V1.SESSIONS.GENERATE_INSIGHTS(sessionId), {})),
  getLearningInsights: async (sessionId) =>
    unwrap(await api.get(API.V1.SESSIONS.GET_INSIGHTS(sessionId))),
  generateDevelopmentPlan: async (sessionId) =>
    unwrap(await api.post(API.V1.SESSIONS.GENERATE_PLAN(sessionId), {})),
  getDevelopmentPlan: async (sessionId) =>
    unwrap(await api.get(API.V1.SESSIONS.GET_PLAN(sessionId))),
  updateObjectiveProgress: async (planId, objectiveId, payload) =>
    unwrap(await api.post(API.V1.DEVELOPMENT_PLANS.UPDATE_PROGRESS(planId, objectiveId), payload)),
  getMyPracticeHistory: async (params = {}) =>
    unwrap(await api.get(API.V1.CANDIDATES.PRACTICE_HISTORY, { params })),
  getMyCompetencyProgress: async (params = {}) =>
    unwrap(await api.get(API.V1.CANDIDATES.COMPETENCY_PROGRESS, { params })),
};
