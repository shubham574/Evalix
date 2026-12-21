const crypto = require('crypto');
const { z } = require('zod');
const env = require('../../../../config/env');
const ApiError = require('../../../common/errors/AppError');
const { withTransaction } = require('../../../common/db/transaction');
const { startTimer } = require('../../../common/observability/metrics');
const InterviewSession = require('../../session/interviewSession.model');
const InterviewTurn = require('../../turns/interviewTurn.model');
const InterviewEvent = require('../../events/interviewEvent.model');
const { SESSION_STATUSES, isTerminalStatus } = require('../../session/session-state-machine');
const { validateAdaptiveProposal } = require('../../adaptive/probe-validator');
const { applyAdaptiveAction, progressionUpdateFields } = require('../../runtime/state-transitions');
const { getQuestionCompetencyId } = require('../../runtime/question-manager');
const { accumulateActiveTime } = require('../../runtime/time-manager');
const { updateSessionMemoryAfterTurn } = require('../../memory/memory.service');
const {
  LIVE_PROMPT_VERSION,
  LIVE_SUPPORTED_PRACTICE_MODES,
  LIVE_TOOL_NAMES,
  LIVE_CONTROL_MESSAGES,
  buildLiveSystemInstruction,
  buildLiveConnectConfig,
} = require('./gemini-live.config');
const { loadLiveState, buildLiveContext, getWarmUpStatus, publicQuestionView, questionText } = require('./gemini-live-context.service');
const candidateMemory = require('../../../candidate-memory');

const LIVE_TRANSCRIPT_GRACE_AFTER_COMPLETION_MS = 2 * 60 * 1000;
const PROBE_TYPES = [
  'CLARIFICATION',
  'DEEP_DIVE',
  'EXAMPLE_REQUEST',
  'TRADE_OFF',
  'EDGE_CASE',
  'IMPACT_VERIFICATION',
  'OWNERSHIP_VERIFICATION',
  'ALTERNATIVE_APPROACH',
];

const shortText = (max) => z.string().trim().max(max);
const questionIdArg = z.string().trim().min(1).max(80);

/** Server allowlist of Live tools with strict argument schemas. */
const TOOL_ARG_SCHEMAS = {
  [LIVE_TOOL_NAMES.GET_CURRENT_QUESTION]: z.object({}).passthrough(),
  [LIVE_TOOL_NAMES.BEGIN_INTERVIEW]: z.object({}).passthrough(),
  [LIVE_TOOL_NAMES.REQUEST_FOLLOW_UP]: z.object({
    questionId: questionIdArg,
    followUpText: z.string().trim().min(5).max(500),
    followUpType: z.string().trim().max(40).optional(),
    reason: shortText(300).optional(),
  }),
  [LIVE_TOOL_NAMES.ADVANCE_QUESTION]: z.object({
    questionId: questionIdArg,
    reason: shortText(300).optional(),
    candidateRequestedSkip: z.boolean().optional(),
  }),
  [LIVE_TOOL_NAMES.REQUEST_CLARIFICATION]: z.object({ questionId: questionIdArg }),
  [LIVE_TOOL_NAMES.REPEAT_QUESTION]: z.object({ questionId: questionIdArg.optional() }),
  [LIVE_TOOL_NAMES.PAUSE_INTERVIEW]: z.object({ reason: shortText(200).optional() }),
  [LIVE_TOOL_NAMES.END_INTERVIEW]: z.object({ reason: z.enum(['CANDIDATE_REQUESTED', 'INTERVIEW_COMPLETE']) }),
  [LIVE_TOOL_NAMES.RECORD_ANSWER_INSIGHTS]: z.object({
    questionId: questionIdArg,
    summary: z.string().trim().min(1).max(400),
    conceptsDiscussed: z.array(shortText(120)).max(10).optional(),
    potentialMissingConcepts: z.array(shortText(120)).max(10).optional(),
  }),
};

const LIVE_TOOL_ALLOWLIST = Object.freeze(Object.keys(TOOL_ARG_SCHEMAS));

/**
 * Record an executed Live action in the interview strategy (dynamic follow-up registry, focus,
 * checkpoints). Same idempotent SessionMemory update as the text path, keyed by the tool call
 * id, so a replayed tool call is a no-op. Best effort: progression is already committed by M5.
 */
const recordLiveStrategyEvent = async (session, state, callId, event) => {
  if (!state.strategyTurn?.enabled) return;
  try {
    await updateSessionMemoryAfterTurn(
      session._id,
      {
        turnNumber: Math.max(1, Number(session.totalTurnCount || 1)),
        speaker: 'AI',
        turnKey: `live_strategy:${callId}`,
        strategyEvent: { ...event, key: `${event.kind}:live:${callId}` },
      },
      null,
      { strategyInit: state.strategyLoad?.recovered ? state.strategyLoad.state : null }
    );
  } catch (err) {
    console.warn(`[strategy] Live strategy update failed for ${session.sessionId}: ${err.message}`);
  }
};

const defaultTokenClientFactory = () => {
  // Lazy require keeps the SDK out of code paths (and tests) that never mint tokens.
  const { GoogleGenAI } = require('@google/genai');
  return new GoogleGenAI({ apiKey: env.GEMINI_API_KEY, httpOptions: { apiVersion: env.GEMINI_LIVE_API_VERSION } });
};

const createGeminiLiveService = ({ runtime, tokenClientFactory = defaultTokenClientFactory, clock = () => new Date() }) => {
  let tokenClient = null;
  const getTokenClient = () => {
    if (!tokenClient) tokenClient = tokenClientFactory();
    return tokenClient;
  };

  // ---------------------------------------------------------------- availability policy
  const getAvailability = ({ userId, session = null }) => {
    if (!env.GEMINI_LIVE_ENABLED) return { available: false, reason: 'LIVE_VOICE_DISABLED' };
    if (!env.GEMINI_API_KEY) return { available: false, reason: 'LIVE_VOICE_NOT_CONFIGURED' };
    const allowlisted = env.GEMINI_LIVE_ALLOWED_USER_IDS.includes(userId);
    const defaultLive = env.INTERVIEW_VOICE_PROVIDER === 'gemini_live';
    if (!defaultLive && !allowlisted) return { available: false, reason: 'LIVE_VOICE_NOT_ENABLED_FOR_USER' };
    if (session && !LIVE_SUPPORTED_PRACTICE_MODES.includes(session.practiceMode || 'REALISTIC_MOCK')) {
      return { available: false, reason: 'LIVE_VOICE_MODE_UNSUPPORTED' };
    }
    if (session?.liveVoice?.fallbackAt) return { available: false, reason: 'LIVE_VOICE_FALLBACK_ACTIVE' };
    return { available: true, reason: null, defaultProvider: defaultLive ? 'GEMINI_LIVE' : 'LEGACY' };
  };

  const getVoiceConfig = async ({ sessionId, userId }) => {
    const session = await runtime.loadAuthorizedSession(sessionId, userId);
    const availability = getAvailability({ userId, session });
    return {
      sessionVoiceProvider: session.voiceProvider || 'LEGACY',
      liveAvailable: availability.available,
      unavailableReason: availability.reason,
      defaultProvider: availability.available ? availability.defaultProvider : 'LEGACY',
      liveConsentGiven: Boolean(session.liveVoice?.consentAt),
      model: availability.available ? env.GEMINI_LIVE_MODEL : null,
      disclosure:
        'Live voice mode streams your microphone audio to Google Gemini to generate the interviewer\'s spoken replies. ' +
        'Evalix stores the text transcript of the interview (not the raw audio) for your feedback report.',
    };
  };

  // ---------------------------------------------------------------- token issuance
  const issueLiveToken = async ({ sessionId, userId, consentGranted = false, reconnect = false }) => {
    const stop = startTimer('interview.live.token', { sessionId });
    const session = await runtime.loadAuthorizedSession(sessionId, userId);

    const availability = getAvailability({ userId, session });
    if (!availability.available) {
      throw new ApiError(403, 'Gemini Live voice is not available for this session', availability.reason);
    }
    if (![SESSION_STATUSES.IN_PROGRESS, SESSION_STATUSES.PAUSED].includes(session.status)) {
      throw new ApiError(409, `Live voice requires an active session (status '${session.status}')`, 'SESSION_NOT_ACTIVE');
    }
    if (!session.liveVoice?.consentAt && consentGranted !== true) {
      throw new ApiError(400, 'Consent to process interview audio with Google Gemini is required', 'LIVE_CONSENT_REQUIRED');
    }

    // Claim the session for the Live pipeline (mutual exclusion with the legacy pipeline).
    if (session.voiceProvider !== 'GEMINI_LIVE') {
      const candidateTurns = await InterviewTurn.countDocuments({ sessionId: session._id, speaker: 'CANDIDATE' });
      if (candidateTurns > 0) {
        throw new ApiError(
          409,
          'This session already has turns from the legacy voice pipeline; Live voice can only be used from the start of a session',
          'VOICE_PROVIDER_CONFLICT'
        );
      }
      const claimed = await InterviewSession.findOneAndUpdate(
        { _id: session._id, voiceProvider: { $ne: 'GEMINI_LIVE' } },
        { $set: { voiceProvider: 'GEMINI_LIVE' } },
        { returnDocument: 'after' }
      );
      if (claimed) session.voiceProvider = 'GEMINI_LIVE';
    }

    const now = clock();
    const { context } = await buildLiveContext(session, now);
    const systemInstruction = buildLiveSystemInstruction(context);
    const connectConfig = buildLiveConnectConfig({ systemInstruction });
    const expireTime = new Date(now.getTime() + env.GEMINI_LIVE_TOKEN_TTL_MS).toISOString();
    const newSessionExpireTime = new Date(now.getTime() + env.GEMINI_LIVE_NEW_SESSION_WINDOW_MS).toISOString();

    let token;
    try {
      token = await getTokenClient().authTokens.create({
        config: {
          uses: 1,
          expireTime,
          newSessionExpireTime,
          // Lock the model and EVERY set config field (instruction, tools, voice, modality):
          // the browser cannot alter them when connecting with this token.
          liveConnectConstraints: { model: env.GEMINI_LIVE_MODEL, config: connectConfig },
          lockAdditionalFields: [],
        },
      });
    } catch (err) {
      stop({ outcome: 'provider_error' });
      console.error(`[gemini-live] Token mint failed for ${session.sessionId}: ${err?.message || err}`);
      throw new ApiError(502, 'Could not start a Live voice connection. Please try again or use standard voice.', 'LIVE_TOKEN_FAILED');
    }
    if (!token?.name) {
      stop({ outcome: 'provider_error' });
      throw new ApiError(502, 'Live voice provider returned no token', 'LIVE_TOKEN_FAILED');
    }

    await InterviewSession.updateOne(
      { _id: session._id },
      {
        $set: {
          'liveVoice.model': env.GEMINI_LIVE_MODEL,
          'liveVoice.lastTokenIssuedAt': now,
          ...(session.liveVoice?.consentAt ? {} : { 'liveVoice.consentAt': now }),
        },
        $inc: { 'liveVoice.tokensIssued': 1 },
      }
    );
    await InterviewEvent.create({
      eventId: `evt_${crypto.randomUUID()}`,
      sessionId: session._id,
      intakeId: session.intakeId,
      eventType: 'LIVE_VOICE_TOKEN_ISSUED',
      // Never store the token itself.
      payload: { model: env.GEMINI_LIVE_MODEL, reconnect: Boolean(reconnect), promptVersion: LIVE_PROMPT_VERSION },
      outboxStatus: 'INTERNAL',
    });
    stop({ outcome: 'ok', reconnect: Boolean(reconnect) });

    return {
      token: token.name,
      expiresAt: expireTime,
      newSessionExpiresAt: newSessionExpireTime,
      model: env.GEMINI_LIVE_MODEL,
      apiVersion: env.GEMINI_LIVE_API_VERSION,
      // The browser sends only these non-sensitive fields; everything else is locked server-side.
      clientConfig: {
        responseModalities: ['AUDIO'],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
      audio: { inputMimeType: 'audio/pcm;rate=16000', inputSampleRate: 16000, outputSampleRate: 24000 },
      controlMessage: reconnect ? LIVE_CONTROL_MESSAGES.RESTORE : LIVE_CONTROL_MESSAGES.START,
      session: {
        sessionId: session.sessionId,
        status: session.status,
        voiceProvider: 'GEMINI_LIVE',
        currentQuestionId: session.currentQuestionId || null,
      },
    };
  };

  // ---------------------------------------------------------------- tools
  const recordToolEvent = async (session, callId, name, args, result) => {
    try {
      await InterviewEvent.create({
        eventId: `live_tool_${session._id}_${callId}`,
        sessionId: session._id,
        intakeId: session.intakeId,
        eventType: 'LIVE_TOOL_EXECUTED',
        payload: { callId, name, args, result },
        outboxStatus: 'INTERNAL',
      });
    } catch (err) {
      if (err?.code !== 11000) throw err; // duplicate = concurrent replay, already recorded
    }
  };

  const findToolReplay = async (session, callId) => {
    const existing = await InterviewEvent.findOne({ eventId: `live_tool_${session._id}_${callId}` }).lean();
    return existing ? existing.payload?.result : null;
  };

  const currentStateResult = (state, session) => ({
    status: session.status,
    activeQuestion: publicQuestionView(state.internalBlueprint, state.currentQuestion, session),
    followUpsRemaining: Math.max(0, Number(state.followUpPolicy?.maxFollowUps ?? 0) - Number(session.currentFollowUpCount || 0)),
    minutesRemaining: Math.round(Number(state.timeSnapshot.remainingSessionSeconds || 0) / 60),
    timeMode: state.timeSnapshot.timeMode,
  });

  const staleResult = (state, session) => ({
    approved: false,
    stale: true,
    guidance: 'That question is no longer active. Continue with the active question below.',
    ...currentStateResult(state, session),
  });

  const notActiveResult = (session) => ({
    approved: false,
    reason: session.status === SESSION_STATUSES.PAUSED ? 'INTERVIEW_PAUSED' : 'INTERVIEW_NOT_ACTIVE',
    guidance:
      session.status === SESSION_STATUSES.PAUSED
        ? 'The interview is paused. Tell the candidate they can resume whenever they are ready.'
        : 'The interview is not active. Thank the candidate and stop.',
  });

  /** Persist a progression change with optimistic concurrency (turn counters are untouched). */
  const persistProgression = async (session, expectedVersion, extraSet = {}) => {
    const fields = progressionUpdateFields(session);
    // Transcript appends own the turn counters ($inc); never overwrite them from a tool.
    delete fields.totalTurnCount;
    delete fields.lastCompletedTurnNumber;
    const saved = await InterviewSession.findOneAndUpdate(
      { _id: session._id, stateVersion: expectedVersion },
      { $set: { ...fields, ...extraSet }, $inc: { stateVersion: 1 } },
      { returnDocument: 'after' }
    );
    return saved;
  };

  const toolHandlers = {
    [LIVE_TOOL_NAMES.GET_CURRENT_QUESTION]: async ({ session, state }) => {
      const warmUp = await getWarmUpStatus(session);
      return {
        approved: true,
        warmUpPending: warmUp.active,
        ...currentStateResult(state, session),
        guidance: warmUp.active
          ? `The opening warm-up is not finished: introduce yourself and make brief small talk first, then call ${LIVE_TOOL_NAMES.BEGIN_INTERVIEW} before asking this question.`
          : state.currentQuestion
            ? 'Continue with the active question.'
            : 'No question is active: call advance_question to get the first question.',
      };
    },

    [LIVE_TOOL_NAMES.BEGIN_INTERVIEW]: async ({ session, state }) => {
      if (session.status !== SESSION_STATUSES.IN_PROGRESS) return notActiveResult(session);
      if (!session.liveVoice?.warmUpCompletedAt) {
        // Conditional on null so two racing calls cannot both claim the transition.
        await InterviewSession.updateOne(
          { _id: session._id, 'liveVoice.warmUpCompletedAt': null },
          {
            $set: {
              'liveVoice.warmUpCompletedAt': clock(),
              'liveVoice.pendingAiTurn': state.currentQuestion
                ? { turnType: 'CORE_QUESTION', action: 'MOVE_NEXT_QUESTION', questionId: state.currentQuestion.questionId }
                : null,
            },
          }
        );
      }
      return {
        approved: true,
        ...currentStateResult(state, session),
        guidance: state.currentQuestion
          ? 'The warm-up is over. Make a short natural transition (no stage names) and ask the active question in your own words, keeping its meaning.'
          : 'No question is active: call advance_question to get the first question.',
      };
    },

    [LIVE_TOOL_NAMES.REPEAT_QUESTION]: async ({ session, state }) => {
      await InterviewSession.updateOne(
        { _id: session._id },
        { $set: { 'liveVoice.pendingAiTurn': { turnType: 'CLARIFICATION', action: 'CLARIFY_OR_REPEAT' } } }
      );
      return {
        approved: true,
        activeQuestion: publicQuestionView(state.internalBlueprint, state.currentQuestion, session),
        guidance: 'Repeat the active question clearly, word for word or very close to it. Do not add hints.',
      };
    },

    [LIVE_TOOL_NAMES.REQUEST_CLARIFICATION]: async ({ session, state, args }) => {
      if (!state.currentQuestion || args.questionId !== state.currentQuestion.questionId) return staleResult(state, session);
      await InterviewSession.updateOne(
        { _id: session._id },
        { $set: { 'liveVoice.pendingAiTurn': { turnType: 'CLARIFICATION', action: 'CLARIFY_OR_REPEAT' } } }
      );
      return {
        approved: true,
        activeQuestion: publicQuestionView(state.internalBlueprint, state.currentQuestion, session),
        guidance:
          'Rephrase the question in simpler words or explain the scope of answer expected (what to talk about, not what the answer is). Do not give the answer or a hint. This does not count against the candidate.',
      };
    },

    [LIVE_TOOL_NAMES.REQUEST_FOLLOW_UP]: async ({ session, state, args }) => {
      if (session.status !== SESSION_STATUSES.IN_PROGRESS) return notActiveResult(session);
      if (!state.currentQuestion || args.questionId !== state.currentQuestion.questionId) return staleResult(state, session);

      const { memory } = await candidateMemory.getWorkingMemory(session);
      const previousFollowUps = (memory?.askedFollowUps || [])
        .filter((f) => f.questionId === state.currentQuestion.questionId)
        .map((f) => f.text);
      const followUpType = PROBE_TYPES.includes(String(args.followUpType || '').toUpperCase())
        ? String(args.followUpType).toUpperCase()
        : 'DEEP_DIVE';

      const validation = validateAdaptiveProposal({
        proposedDecision: { action: 'ASK_FOLLOW_UP', intent: 'ANSWER', followUpType, spokenResponse: args.followUpText },
        session,
        blueprint: state.internalBlueprint,
        currentStage: state.currentStage,
        currentQuestion: state.currentQuestion,
        nextQuestionCandidate: state.nextQuestionCandidate,
        nextStageCandidate: state.nextStageCandidate,
        followUpPolicy: state.followUpPolicy,
        timeSnapshot: state.timeSnapshot,
        allowedActions: state.allowedActions,
        previousFollowUps,
      });
      if (!validation.valid) {
        const repeated = validation.reason === 'Repeated follow-up';
        const leak = validation.reason === 'Spoken response leaks evaluation internals';
        return {
          approved: false,
          reason: validation.reason,
          guidance: leak
            ? 'Rephrase the follow-up without referring to evaluation or scoring.'
            : repeated
            ? 'You already asked that. Ask a different follow-up or call advance_question.'
            : 'Do not ask a follow-up. Call advance_question to move on.',
          ...currentStateResult(state, session),
        };
      }

      const expectedVersion = session.stateVersion;
      const now = clock();
      accumulateActiveTime(session, now);
      session.lastActivityAt = now;
      applyAdaptiveAction({
        session,
        action: 'ASK_FOLLOW_UP',
        internalBlueprint: state.internalBlueprint,
        currentQuestion: state.currentQuestion,
        nextQuestionCandidate: state.nextQuestionCandidate,
        spokenResponse: args.followUpText,
        now,
        selectQuestionForStage: state.strategyTurn?.selectForStage,
      });
      const saved = await persistProgression(session, expectedVersion, {
        'liveVoice.pendingAiTurn': {
          turnType: 'FOLLOW_UP',
          action: 'ASK_FOLLOW_UP',
          followUpType: validation.normalizedFollowUpType,
          questionId: state.currentQuestion.questionId,
        },
      });
      if (!saved) return { approved: false, stale: true, guidance: 'The interview state changed. Call get_current_question.' };
      await recordLiveStrategyEvent(saved, state, args.__callId, {
        kind: 'ACTION',
        action: 'ASK_FOLLOW_UP',
        questionId: state.currentQuestion.questionId,
        competencyId: getQuestionCompetencyId(state.currentQuestion),
        isFollowUp: true,
        parentQuestionId: state.currentQuestion.questionId,
        followUpType: validation.normalizedFollowUpType,
        focusConcept: null,
        evaluationRubricId: state.currentQuestion.evaluationRubricId || null,
        text: args.followUpText,
        timeSnapshot: state.timeSnapshot,
      });

      return {
        approved: true,
        followUpType: validation.normalizedFollowUpType,
        followUpsRemaining: Math.max(0, Number(state.followUpPolicy.maxFollowUps) - Number(saved.currentFollowUpCount || 0)),
        // The model may already have spoken the follow-up while waiting: never make it repeat.
        guidance: 'Approved. If you have not said this follow-up aloud yet, ask it now, once. If you already asked it, do not repeat it: just listen.',
      };
    },

    [LIVE_TOOL_NAMES.ADVANCE_QUESTION]: async ({ session, state, args }) => {
      if (session.status !== SESSION_STATUSES.IN_PROGRESS) return notActiveResult(session);
      if (state.currentQuestion && args.questionId !== state.currentQuestion.questionId) return staleResult(state, session);

      const { timeMode } = state.timeSnapshot;
      let action;
      if (timeMode === 'TIME_EXPIRED') action = 'WRAP_UP_INTERVIEW';
      else if (timeMode === 'STAGE_BUDGET_EXCEEDED' && state.nextStageCandidate) action = 'ADVANCE_STAGE';
      else if (state.nextQuestionCandidate) action = 'MOVE_NEXT_QUESTION';
      else if (state.nextStageCandidate) action = 'ADVANCE_STAGE';
      else action = 'WRAP_UP_INTERVIEW';

      const intent = args.candidateRequestedSkip ? 'SKIP' : 'ANSWER';
      const validation = validateAdaptiveProposal({
        proposedDecision: { action, intent, spokenResponse: '' },
        session,
        blueprint: state.internalBlueprint,
        currentStage: state.currentStage,
        currentQuestion: state.currentQuestion,
        nextQuestionCandidate: state.nextQuestionCandidate,
        nextStageCandidate: state.nextStageCandidate,
        followUpPolicy: state.followUpPolicy,
        timeSnapshot: state.timeSnapshot,
        allowedActions: state.allowedActions,
      });
      if (!validation.valid) {
        return {
          approved: false,
          reason: validation.reason,
          guidance: 'Stay on the active question for now.',
          ...currentStateResult(state, session),
        };
      }

      const expectedVersion = session.stateVersion;
      const now = clock();
      accumulateActiveTime(session, now);
      session.lastActivityAt = now;
      if (args.candidateRequestedSkip && state.currentQuestion) {
        session.skippedQuestionIds = session.skippedQuestionIds || [];
        if (!session.skippedQuestionIds.includes(state.currentQuestion.questionId)) {
          session.skippedQuestionIds.push(state.currentQuestion.questionId);
        }
      }
      const transition = applyAdaptiveAction({
        session,
        action,
        internalBlueprint: state.internalBlueprint,
        currentQuestion: state.currentQuestion,
        nextQuestionCandidate: state.nextQuestionCandidate,
        now,
        selectQuestionForStage: state.strategyTurn?.selectForStage,
      });
      const next = transition.nextActiveQuestion;
      session.activePrompt = {
        turnNumber: Number(session.totalTurnCount || 0) + 1,
        stageId: transition.nextActiveStageId,
        questionId: next?.questionId || null,
        competencyId: getQuestionCompetencyId(next),
        isFollowUp: false,
        text: questionText(next),
        startedAt: now,
      };

      const saved = await persistProgression(session, expectedVersion, {
        'liveVoice.pendingAiTurn': {
          turnType: transition.sessionWillComplete ? 'CLOSING' : transition.aiTurnType,
          action,
          questionId: next?.questionId || null,
          isCoreQuestion: transition.isNewCoreQuestion,
        },
        'liveVoice.completionPending': transition.sessionWillComplete,
      });
      if (!saved) return { approved: false, stale: true, guidance: 'The interview state changed. Call get_current_question.' };
      const stratPlan = transition.stageTransitioned
        ? state.strategyTurn?.stagePlans?.[transition.nextActiveStageId] || null
        : state.strategyTurn?.plan || null;
      await recordLiveStrategyEvent(saved, state, args.__callId, {
        kind: 'ACTION',
        action,
        questionId: next?.questionId || null,
        competencyId: getQuestionCompetencyId(next),
        isFollowUp: false,
        isNewCoreQuestion: transition.isNewCoreQuestion,
        plan: transition.isNewCoreQuestion ? stratPlan : null,
        nextPlan: state.strategyTurn?.plan || null,
        stageChanged: transition.stageTransitioned,
        stageId: transition.nextActiveStageId,
        timeSnapshot: state.timeSnapshot,
        sessionWillComplete: transition.sessionWillComplete,
      });

      const events = [];
      if (transition.stageTransitioned) {
        events.push({ eventType: 'STAGE_TRANSITIONED', payload: { nextStageId: transition.nextActiveStageId, source: 'GEMINI_LIVE' } });
      }
      if (next && transition.isNewCoreQuestion) {
        events.push({ eventType: 'QUESTION_ASKED', payload: { questionId: next.questionId, source: 'GEMINI_LIVE' } });
      }
      if (events.length) {
        await InterviewEvent.create(
          events.map((e) => ({
            eventId: `evt_${crypto.randomUUID()}`,
            sessionId: session._id,
            intakeId: session.intakeId,
            outboxStatus: 'INTERNAL',
            ...e,
          }))
        );
      }

      if (transition.sessionWillComplete || !next) {
        return {
          approved: true,
          interviewComplete: true,
          guidance:
            'All planned questions are done. Thank the candidate warmly, tell them their feedback report will be ready shortly, then call end_interview with reason INTERVIEW_COMPLETE.',
        };
      }
      const view = publicQuestionView(state.internalBlueprint, next, saved);
      return {
        approved: true,
        interviewComplete: false,
        stageChanged: transition.stageTransitioned,
        nextQuestion: view,
        guidance: transition.stageTransitioned
          ? 'Move on in natural words (do not read out stage or section names), then ask the question.'
          : 'Briefly acknowledge the previous answer (no evaluation), then ask this question.',
      };
    },

    [LIVE_TOOL_NAMES.PAUSE_INTERVIEW]: async ({ session, args, userId }) => {
      if (session.status === SESSION_STATUSES.PAUSED) return { approved: true, paused: true, guidance: 'The interview is already paused.' };
      if (session.status !== SESSION_STATUSES.IN_PROGRESS) return notActiveResult(session);
      await runtime.pauseSession({ sessionId: session.sessionId, userId, reason: args.reason || 'CANDIDATE_REQUESTED_LIVE' });
      return {
        approved: true,
        paused: true,
        guidance: 'Tell the candidate the interview is paused and they can press Resume when ready. Then stay silent.',
      };
    },

    [LIVE_TOOL_NAMES.END_INTERVIEW]: async ({ session, args, userId }) => {
      if (isTerminalStatus(session.status)) return { approved: true, ended: true, guidance: 'The interview has ended.' };
      if (args.reason === 'INTERVIEW_COMPLETE' && !session.liveVoice?.completionPending) {
        return {
          approved: false,
          reason: 'QUESTIONS_REMAINING',
          guidance: 'There are still planned questions. Call advance_question instead.',
        };
      }
      await runtime.endSession({
        sessionId: session.sessionId,
        userId,
        reason: args.reason === 'INTERVIEW_COMPLETE' ? 'COMPLETED' : 'CANDIDATE_ENDED',
      });
      return { approved: true, ended: true, guidance: 'Say a brief, warm goodbye. Do not ask further questions.' };
    },

    [LIVE_TOOL_NAMES.RECORD_ANSWER_INSIGHTS]: async ({ session, state, args }) => {
      const known = new Set(session.askedQuestionIds || []);
      if (!known.has(args.questionId)) return { recorded: false, reason: 'UNKNOWN_QUESTION' };
      const question = (state.internalBlueprint.questionPlan || []).find((q) => q.questionId === args.questionId);
      await updateSessionMemoryAfterTurn(session._id, {
        turnNumber: Math.max(1, Number(session.totalTurnCount || 1)),
        speaker: 'CANDIDATE',
        turnKey: `live_insight:${args.__callId}`,
        questionId: args.questionId,
        competencyId: getQuestionCompetencyId(question),
        spokenText: '', // insights are not transcript evidence
        intent: 'ANSWER',
        answerUnderstanding: {
          summary: args.summary,
          coveredConcepts: args.conceptsDiscussed || [],
          missingConcepts: args.potentialMissingConcepts || [],
          incorrectConcepts: [],
          answerQuality: null, // non-authoritative: never feeds performance trend or scoring
        },
        // Live insights count toward coverage but never change difficulty (no quality rating).
        strategyEvent: state.strategyTurn?.enabled
          ? {
              kind: 'EVIDENCE',
              key: `EVIDENCE:live:${args.__callId}`,
              questionId: args.questionId,
              competencyId: getQuestionCompetencyId(question),
              intent: 'ANSWER',
              answerUnderstanding: {
                coveredConcepts: args.conceptsDiscussed || [],
                missingConcepts: args.potentialMissingConcepts || [],
                incorrectConcepts: [],
                answerQuality: null,
              },
              source: 'LIVE_INSIGHT',
            }
          : null,
      }, null, { strategyInit: state.strategyLoad?.recovered ? state.strategyLoad.state : null });
      return { recorded: true };
    },
  };

  const executeTool = async ({ sessionId, userId, callId, name, args = {} }) => {
    if (!LIVE_TOOL_ALLOWLIST.includes(name)) {
      throw new ApiError(400, `Unknown Live tool '${String(name).slice(0, 60)}'`, 'LIVE_TOOL_NOT_ALLOWED');
    }
    const parsed = TOOL_ARG_SCHEMAS[name].safeParse(args || {});
    if (!parsed.success) {
      throw new ApiError(400, `Invalid arguments for ${name}: ${parsed.error.issues[0]?.message}`, 'LIVE_TOOL_INVALID_ARGS');
    }

    const stop = startTimer('interview.live.tool', { sessionId, tool: name });
    const session = await runtime.loadAuthorizedSession(sessionId, userId);
    if (session.voiceProvider !== 'GEMINI_LIVE') {
      throw new ApiError(409, 'Session is not using Gemini Live voice', 'VOICE_PROVIDER_CONFLICT');
    }

    const replay = await findToolReplay(session, callId);
    if (replay) {
      stop({ outcome: 'replay' });
      return { ...replay, replayed: true };
    }

    // Guardrail: no answer handling during the opening warm-up. If the model skips
    // begin_interview, its first advance/follow-up starts the interview instead of
    // skipping the first question; insights about small talk are dropped.
    let handlerName = name;
    if ([LIVE_TOOL_NAMES.ADVANCE_QUESTION, LIVE_TOOL_NAMES.REQUEST_FOLLOW_UP, LIVE_TOOL_NAMES.RECORD_ANSWER_INSIGHTS].includes(name)) {
      const warmUp = await getWarmUpStatus(session);
      if (warmUp.active) {
        if (name === LIVE_TOOL_NAMES.RECORD_ANSWER_INSIGHTS) {
          stop({ outcome: 'rejected' });
          return { recorded: false, reason: 'WARM_UP_IN_PROGRESS' };
        }
        handlerName = LIVE_TOOL_NAMES.BEGIN_INTERVIEW;
      }
    }

    const state = await loadLiveState(session, clock());
    const result = await toolHandlers[handlerName]({
      session,
      state,
      userId,
      args: { ...parsed.data, __callId: callId },
    });
    await recordToolEvent(session, callId, name, parsed.data, result);
    stop({ outcome: result.approved === false ? 'rejected' : 'ok' });
    return result;
  };

  // ---------------------------------------------------------------- transcripts
  const persistTranscriptTurn = async ({
    sessionId,
    userId,
    idempotencyKey,
    speaker,
    text,
    interrupted = false,
    startedAt = null,
    endedAt = null,
  }) => {
    const session = await runtime.loadAuthorizedSession(sessionId, userId);
    if (session.voiceProvider !== 'GEMINI_LIVE') {
      throw new ApiError(409, 'Session is not using Gemini Live voice', 'VOICE_PROVIDER_CONFLICT');
    }

    const existing = await InterviewTurn.findOne({ sessionId: session._id, idempotencyKey }).lean();
    if (existing) return { replayed: true, turnNumber: existing.turnNumber, persisted: true };

    const spoken = String(text || '').trim();
    if (!spoken) return { replayed: false, persisted: false, reason: 'EMPTY_TRANSCRIPT' };

    const now = clock();
    if (isTerminalStatus(session.status)) {
      const endedAtMs = new Date(session.completedAt || session.abandonedAt || 0).getTime();
      if (!endedAtMs || now.getTime() - endedAtMs > LIVE_TRANSCRIPT_GRACE_AFTER_COMPLETION_MS) {
        throw new ApiError(409, 'Session has ended; transcript can no longer be appended', 'SESSION_ENDED');
      }
    } else if (![SESSION_STATUSES.IN_PROGRESS, SESSION_STATUSES.PAUSED].includes(session.status)) {
      throw new ApiError(409, `Session is not active (status '${session.status}')`, 'SESSION_NOT_ACTIVE');
    }

    const pending = speaker === 'AI' ? session.liveVoice?.pendingAiTurn || null : null;
    // Opening small talk is not an answer to the first question: keep it out of evaluation.
    const inWarmUp = !pending && (await getWarmUpStatus(session)).active;
    const priorAiTurns = speaker === 'AI' ? await InterviewTurn.countDocuments({ sessionId: session._id, speaker: 'AI' }) : 0;
    const aiTurnType = isTerminalStatus(session.status)
      ? 'CLOSING'
      : pending?.turnType || (inWarmUp || (priorAiTurns <= 1 && !session.askedQuestionIds?.length) ? 'OPENING' : 'CLARIFICATION');
    const questionId = inWarmUp
      ? null
      : speaker === 'AI' && pending?.questionId !== undefined
        ? pending.questionId
        : session.currentQuestionId || null;

    try {
      const result = await withTransaction(async (dbSession) => {
        const opts = dbSession ? { session: dbSession } : {};
        const updated = await InterviewSession.findOneAndUpdate(
          { _id: session._id },
          {
            $inc: { totalTurnCount: 1 },
            ...(speaker === 'AI' ? { $set: { 'liveVoice.pendingAiTurn': null } } : {}),
          },
          { returnDocument: 'after', ...opts }
        );
        // Accumulate active interview time up to now, guarded on lastActivityAt so a concurrent
        // tool update (which accumulates from the same base) is never double-counted.
        if (session.status === SESSION_STATUSES.IN_PROGRESS) {
          const baseLastActivityAt = session.lastActivityAt;
          accumulateActiveTime(session, now);
          await InterviewSession.updateOne(
            { _id: session._id, lastActivityAt: baseLastActivityAt },
            {
              $set: {
                lastActivityAt: now,
                activeDurationSeconds: session.activeDurationSeconds,
                stageProgress: session.stageProgress,
              },
            },
            opts
          );
        }
        const turnNumber = updated.totalTurnCount;
        await InterviewSession.updateOne(
          { _id: session._id, lastCompletedTurnNumber: { $lt: turnNumber } },
          { $set: { lastCompletedTurnNumber: turnNumber } },
          opts
        );

        const base = {
          sessionId: session._id,
          turnNumber,
          idempotencyKey,
          speaker,
          stageId: session.currentStageId,
          questionId,
          competencyId: session.activePrompt?.questionId === questionId ? session.activePrompt?.competencyId || null : null,
          spokenText: spoken,
          interrupted: Boolean(interrupted),
          startedAt: startedAt ? new Date(startedAt) : now,
          endedAt: endedAt ? new Date(endedAt) : now,
        };
        const doc =
          speaker === 'CANDIDATE'
            ? {
                ...base,
                turnType: 'CANDIDATE_ANSWER',
                rawTranscript: spoken,
                transcriptStatus: 'FINAL',
                processingStatus: 'PROCESSED',
                sttMetadata: { provider: 'gemini-live', source: 'INPUT_AUDIO_TRANSCRIPTION', model: session.liveVoice?.model || null },
              }
            : {
                ...base,
                turnType: aiTurnType,
                transcriptStatus: 'NONE',
                processingStatus: 'COMPLETED',
                ttsMetadata: {
                  provider: 'gemini-live',
                  source: 'OUTPUT_AUDIO_TRANSCRIPTION',
                  nativeAudio: true,
                  model: session.liveVoice?.model || null,
                  interrupted: Boolean(interrupted),
                },
                adaptiveDecision: pending
                  ? { action: pending.action, followUpType: pending.followUpType || 'NONE', policyValidated: true, source: 'GEMINI_LIVE_TOOL' }
                  : { action: 'CONVERSATIONAL', policyValidated: true, source: 'GEMINI_LIVE' },
                llmMetadata: { provider: 'gemini-live', model: session.liveVoice?.model || null, promptVersion: LIVE_PROMPT_VERSION },
              };
        const [created] = await InterviewTurn.create([doc], opts);

        const memoryAfterCommit = await updateSessionMemoryAfterTurn(
          session._id,
          {
            turnNumber,
            speaker,
            turnKey: idempotencyKey,
            questionId,
            competencyId: doc.competencyId,
            stageId: session.currentStageId,
            spokenText: spoken,
            isFollowUp: speaker === 'AI' && pending?.turnType === 'FOLLOW_UP',
            followUpType: pending?.followUpType || 'NONE',
            isCoreQuestion: speaker === 'AI' && Boolean(pending?.isCoreQuestion),
          },
          dbSession
        );
        return { turnNumber: created.turnNumber, memoryAfterCommit, sessionAfterCommit: updated };
      });
      // Same post-commit hook as the text path: one memory architecture for both.
      if (result.sessionAfterCommit) {
        void candidateMemory.afterTurnCommitted({ session: result.sessionAfterCommit, memory: result.memoryAfterCommit });
      }
      return { replayed: false, persisted: true, turnNumber: result.turnNumber };
    } catch (err) {
      if (err?.code === 11000) {
        const raced = await InterviewTurn.findOne({ sessionId: session._id, idempotencyKey }).lean();
        if (raced) return { replayed: true, persisted: true, turnNumber: raced.turnNumber };
      }
      throw err;
    }
  };

  // ---------------------------------------------------------------- fallback
  const fallbackToLegacy = async ({ sessionId, userId, reason = 'LIVE_VOICE_FAILURE' }) => {
    const session = await runtime.loadAuthorizedSession(sessionId, userId);
    if (session.voiceProvider !== 'GEMINI_LIVE') {
      return { voiceProvider: session.voiceProvider || 'LEGACY', changed: false };
    }
    const now = clock();
    const updated = await InterviewSession.findOneAndUpdate(
      { _id: session._id, voiceProvider: 'GEMINI_LIVE' },
      {
        $set: {
          voiceProvider: 'LEGACY',
          'liveVoice.fallbackAt': now,
          'liveVoice.fallbackReason': String(reason).slice(0, 100),
          'liveVoice.pendingAiTurn': null,
        },
      },
      { returnDocument: 'after' }
    );
    if (updated) {
      await InterviewEvent.create({
        eventId: `evt_${crypto.randomUUID()}`,
        sessionId: session._id,
        intakeId: session.intakeId,
        eventType: 'VOICE_PROVIDER_CHANGED',
        payload: { from: 'GEMINI_LIVE', to: 'LEGACY', reason: String(reason).slice(0, 100) },
        outboxStatus: 'INTERNAL',
      });
    }
    return {
      voiceProvider: 'LEGACY',
      changed: Boolean(updated),
      activePrompt: updated?.activePrompt ? { questionId: updated.activePrompt.questionId, text: updated.activePrompt.text } : null,
    };
  };

  return {
    getAvailability,
    getVoiceConfig,
    issueLiveToken,
    executeTool,
    persistTranscriptTurn,
    fallbackToLegacy,
  };
};

module.exports = {
  createGeminiLiveService,
  LIVE_TOOL_ALLOWLIST,
  TOOL_ARG_SCHEMAS,
};
