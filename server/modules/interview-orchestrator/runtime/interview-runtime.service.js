const crypto = require('crypto');
const mongoose = require('mongoose');
const ApiError = require('../../../utils/ApiError');
const AppError = require('../../common/errors/AppError');
const env = require('../../../config/env');
const { withTransaction } = require('../../common/db/transaction');
const { InterviewIntake } = require('../../intake/interviewIntake.model');
const { InterviewBlueprint } = require('../../interview-blueprint/models/interviewBlueprint.model');
const {
  toInternalOrchestratorBlueprint,
} = require('../../interview-blueprint/serializers/blueprint.serializer');
const InterviewSession = require('../session/interviewSession.model');
const InterviewTurn = require('../turns/interviewTurn.model');
const InterviewEvent = require('../events/interviewEvent.model');
const SessionMemory = require('../memory/sessionMemory.model');
const {
  SESSION_STATUSES,
  assertSessionTransition,
  canAcceptTurn,
  isTerminalStatus,
} = require('../session/session-state-machine');
const {
  initializeStageProgress,
  getCurrentStage,
  getNextStage,
  isOpeningOrGreetingStage,
} = require('./stage-manager');
const {
  getQuestionCompetencyId,
  findQuestionById,
  getNextUnaskedQuestion,
  markQuestionAsked,
  getFollowUpPolicy,
} = require('./question-manager');
const {
  buildFocusedPracticeSnapshot,
  getEffectiveBlueprintForSession,
} = require('../practice/focused-practice.service');
const {
  getQuestionLearningObjective,
} = require('../practice/guided-practice.service');
const {
  getTimeSnapshot,
  accumulateActiveTime,
  accumulatePausedTime,
} = require('./time-manager');
const {
  initializeSessionMemory,
  getSessionMemory,
  updateSessionMemoryAfterTurn,
} = require('../memory/memory.service');
const { createInterviewerAgent } = require('../conversation/interviewer.agent');
const {
  resolveAdaptiveDecision,
  computeAllowedActions,
} = require('../adaptive/adaptive-engine');
const { createSttAdapter } = require('../voice/stt.adapter');
const { createTtsAdapter } = require('../voice/tts.adapter');
const { recordTtsInterruption } = require('../voice/interruption-handler');
const { CandidateJobAnalysis } = require('../../candidate-intelligence/analysis/candidateJobAnalysis.model');
const { buildCandidateContext } = require('../context/candidate-context-builder');
const { createAnswerClassifier } = require('../conversation/answer-classifier');
const { startTimer } = require('../../common/observability/metrics');
const { applyAdaptiveAction, progressionUpdateFields } = require('./state-transitions');
const {
  DEFAULT_INTERVIEW_TYPE,
  requireCanonicalInterviewType,
} = require('../../common/domain/interview-types');

const ADVANCING_ACTIONS = new Set(['MOVE_NEXT_QUESTION', 'ADVANCE_STAGE', 'WRAP_UP_INTERVIEW']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const computeBlueprintChecksum = (bp) => {
  const canonical = JSON.stringify({
    blueprintId: String(bp.blueprintId || bp._id),
    blueprintVersion: bp.blueprintVersion,
    stages: bp.stages || [],
    coreQuestions: bp.coreQuestions || [],
    personalisedQuestions: bp.personalisedQuestions || [],
    followUpPolicies: bp.followUpPolicies || [],
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
};

const findSessionByIdentifier = async (sessionIdOrObjectId) => {
  const query = mongoose.isValidObjectId(sessionIdOrObjectId)
    ? { $or: [{ sessionId: sessionIdOrObjectId }, { _id: sessionIdOrObjectId }] }
    : { sessionId: sessionIdOrObjectId };
  return InterviewSession.findOne(query);
};

const createInterviewRuntimeService = ({
  llmProvider = null,
  sttProvider = null,
  ttsProvider = null,
  answerClassifier = null,
} = {}) => {
  const interviewerAgent = createInterviewerAgent({ llmProvider });
  const sttAdapter = createSttAdapter({ sttProvider });
  const ttsAdapter = createTtsAdapter({ ttsProvider });
  const classifier = { ...createAnswerClassifier(), ...(answerClassifier || {}) };

  /**
   * Per-session processing lock so concurrent turns can never interleave LLM work and
   * state writes for the same session. Expires automatically (TURN_LOCK_MS) if a process dies.
   */
  const acquireTurnLock = async (sessionObjectId, key) => {
    const now = new Date();
    const res = await InterviewSession.updateOne(
      {
        _id: sessionObjectId,
        $or: [
          { 'turnLock.key': null },
          { 'turnLock.key': { $exists: false } },
          { 'turnLock.expiresAt': { $lt: now } },
        ],
      },
      {
        $set: {
          turnLock: {
            key,
            acquiredAt: now,
            expiresAt: new Date(now.getTime() + env.INTERVIEW_ORCHESTRATOR_TURN_LOCK_MS),
          },
        },
      }
    );
    return res.modifiedCount === 1;
  };

  const releaseTurnLock = async (sessionObjectId, key) => {
    await InterviewSession.updateOne(
      { _id: sessionObjectId, 'turnLock.key': key },
      { $set: { turnLock: { key: null, acquiredAt: null, expiresAt: null } } }
    ).catch(() => {});
  };

  const buildReplay = async (sessionObjectId, candidateTurn) => {
    const pairedAiTurn = await InterviewTurn.findOne({
      sessionId: sessionObjectId,
      turnNumber: candidateTurn.turnNumber + 1,
      speaker: 'AI',
    });
    const latestSession = await InterviewSession.findById(sessionObjectId);
    return {
      idempotentReplay: true,
      ignored: candidateTurn.processingStatus === 'IGNORED',
      session: latestSession,
      candidateTurn,
      aiTurn: pairedAiTurn,
      tts: null,
    };
  };

  const loadAuthorizedSession = async (sessionIdentifier, userId, { bypassOwnership = false } = {}) => {
    const session = await findSessionByIdentifier(sessionIdentifier);
    if (!session) {
      throw new ApiError(404, 'Interview session not found');
    }
    if (!bypassOwnership && session.userId !== userId) {
      throw new ApiError(403, 'Not authorized to access this interview session');
    }
    return session;
  };

  const emitCompletedOutboxEvent = async (session, dbSession = null) => {
    const existing = await InterviewEvent.findOne({
      sessionId: session._id,
      eventType: 'INTERVIEW_SESSION_COMPLETED',
    }).session(dbSession || null);
    if (existing) return existing;

    const payload = {
      sessionId: session.sessionId,
      sessionObjectId: String(session._id),
      intakeId: String(session.intakeId),
      blueprintId: String(session.blueprintId),
      blueprintVersion: session.blueprintVersion,
      candidateProfileId: String(session.candidateProfileId),
      candidateAnalysisId: String(session.candidateAnalysisId),
      interviewType: session.interviewType,
      targetRole: session.targetRole,
      seniorityLevel: session.seniorityLevel,
      totalTurns: session.totalTurnCount,
      askedQuestionIds: session.askedQuestionIds || [],
      completedQuestionIds: session.completedQuestionIds || [],
      coveredCompetencyIds: session.coveredCompetencyIds || [],
      activeDurationSeconds: session.activeDurationSeconds,
      pausedDurationSeconds: session.pausedDurationSeconds,
      completedAt: session.completedAt || new Date(),
      terminationReason: session.terminationReason || 'COMPLETED',
    };

    const doc = {
      eventId: `evt_${crypto.randomUUID()}`,
      sessionId: session._id,
      intakeId: session.intakeId,
      eventType: 'INTERVIEW_SESSION_COMPLETED',
      payload,
      outboxStatus: 'PENDING_DISPATCH',
      occurredAt: new Date(),
    };

    if (dbSession) {
      const created = await InterviewEvent.create([doc], { session: dbSession });
      return created[0];
    }
    return InterviewEvent.create(doc);
  };

  const VALID_PRACTICE_MODES = ['REALISTIC_MOCK', 'GUIDED_PRACTICE', 'FOCUSED_SKILL_PRACTICE'];

  const createSession = async ({
    intakeId,
    userId,
    blueprintId = null,
    practiceMode = 'REALISTIC_MOCK',
    competencyId = null,
    maxQuestions = null,
  }) => {
    if (!VALID_PRACTICE_MODES.includes(practiceMode)) {
      throw new ApiError(400, `Invalid practiceMode '${practiceMode}'`);
    }
    if (!mongoose.isValidObjectId(intakeId)) {
      throw new ApiError(400, 'Invalid intakeId');
    }
    const intake = await InterviewIntake.findById(intakeId);
    if (!intake) {
      throw new ApiError(404, 'Interview intake not found');
    }
    if (intake.userId !== userId) {
      throw new ApiError(403, 'Not authorized to create session for this intake');
    }

    let blueprintDoc = null;
    if (blueprintId) {
      if (!mongoose.isValidObjectId(blueprintId)) {
        throw new ApiError(400, 'Invalid blueprintId');
      }
      blueprintDoc = await InterviewBlueprint.findOne({
        _id: blueprintId,
        intakeId: intake._id,
      });
    } else {
      blueprintDoc = await InterviewBlueprint.findOne({
        intakeId: intake._id,
      }).sort({ blueprintVersion: -1, createdAt: -1 });
    }

    if (!blueprintDoc) {
      throw new ApiError(404, 'Interview blueprint not found for this intake');
    }
    if (blueprintDoc.status !== 'READY') {
      throw new ApiError(
        409,
        `Cannot start interview session: blueprint status is '${blueprintDoc.status}', expected 'READY'`
      );
    }

    const internalBlueprint = toInternalOrchestratorBlueprint(blueprintDoc);
    const blueprintChecksum = computeBlueprintChecksum(internalBlueprint);

    let effectiveBlueprint = internalBlueprint;
    let focusedCompetencyId = null;
    let executionSnapshot = null;
    let guidedState = null;

    if (practiceMode === 'FOCUSED_SKILL_PRACTICE') {
      const focused = buildFocusedPracticeSnapshot({
        internalBlueprint,
        competencyId,
        maxQuestions,
      });
      focusedCompetencyId = focused.executionSnapshot.focusedCompetencyId;
      executionSnapshot = focused.executionSnapshot;
      effectiveBlueprint = {
        ...internalBlueprint,
        stagePlan: executionSnapshot.stagePlan,
        questionPlan: executionSnapshot.questionPlan,
      };
    } else if (practiceMode === 'GUIDED_PRACTICE') {
      executionSnapshot = {
        practiceMode: 'GUIDED_PRACTICE',
        maxHintsPerQuestion: env.GUIDED_PRACTICE_MAX_HINTS,
        maxAttemptsPerQuestion: env.GUIDED_PRACTICE_MAX_ATTEMPTS,
        createdAt: new Date().toISOString(),
      };
      guidedState = {
        currentQuestionId: null,
        currentAttemptCount: 0,
        hintsUsedForCurrentQuestion: 0,
        awaitingContinue: false,
        selectedAttemptIdByQuestion: {},
        continuedQuestionIds: [],
      };
    }

    const stageProgress = initializeStageProgress(effectiveBlueprint);
    const firstStage = stageProgress[0] || null;
    const sessionId = `sess_${crypto.randomUUID()}`;

    // Verified candidate background for persistent memory (best effort; never blocks creation).
    let sessionCandidateContext = null;
    try {
      const analysisForMemory = blueprintDoc.candidateAnalysisId
        ? await CandidateJobAnalysis.findById(blueprintDoc.candidateAnalysisId).lean()
        : null;
      sessionCandidateContext = buildCandidateContext({
        session: { targetRole: intake.targetRole, seniorityLevel: intake.seniorityLevel },
        internalBlueprint: effectiveBlueprint,
        analysisDoc: analysisForMemory,
      });
    } catch (_) {
      sessionCandidateContext = null;
    }

    const createdSession = await withTransaction(async (dbSession) => {
      // Lock the blueprint for session immutability
      await InterviewBlueprint.updateOne(
        { _id: blueprintDoc._id },
        { $set: { isLockedForSession: true } },
        dbSession ? { session: dbSession } : undefined
      );

      const sessionDoc = {
        sessionId,
        userId,
        intakeId: intake._id,
        candidateProfileId: blueprintDoc.candidateProfileId,
        candidateAnalysisId: blueprintDoc.candidateAnalysisId,
        blueprintId: blueprintDoc._id,
        blueprintVersion: blueprintDoc.blueprintVersion,
        blueprintChecksum,
        // Canonical type: legacy blueprint spellings (BEHAVIOURAL) are normalised; the intake
        // preference is the fallback for blueprints created before the type was persisted.
        interviewType: requireCanonicalInterviewType(
          effectiveBlueprint.interviewType ||
            intake.interviewPreferences?.interviewType ||
            DEFAULT_INTERVIEW_TYPE
        ),
        practiceMode,
        focusedCompetencyId,
        executionSnapshot,
        guidedState,
        targetRole: effectiveBlueprint.targetRole || intake.targetRole || 'Software Engineer',
        seniorityLevel: effectiveBlueprint.seniorityLevel || intake.seniorityLevel || 'MID',
        status: SESSION_STATUSES.READY,
        stateVersion: 0,
        consentRequired: env.INTERVIEW_ORCHESTRATOR_REQUIRE_CONSENT,
        consentGranted: false,
        currentStageId: firstStage?.stageId || null,
        currentStageIndex: 0,
        stageProgress,
        totalDurationSeconds: effectiveBlueprint.totalDurationSeconds || 2700,
      };

      const [session] = dbSession
        ? await InterviewSession.create([sessionDoc], { session: dbSession })
        : [await InterviewSession.create(sessionDoc)];

      await initializeSessionMemory(session, effectiveBlueprint, dbSession, { candidateContext: sessionCandidateContext });

      const events = [
        {
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: intake._id,
          eventType: 'SESSION_CREATED',
          payload: { sessionId, blueprintId: String(blueprintDoc._id), blueprintVersion: blueprintDoc.blueprintVersion },
          outboxStatus: 'INTERNAL',
        },
        {
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: intake._id,
          eventType: 'SESSION_READY',
          payload: { sessionId, blueprintChecksum },
          outboxStatus: 'INTERNAL',
        },
      ];

      if (dbSession) {
        await InterviewEvent.create(events, { session: dbSession, ordered: true });
      } else {
        await InterviewEvent.create(events);
      }

      return session;
    });

    return createdSession;
  };

  const startSession = async ({ sessionId, userId, consentGranted = false, skipTts = false }) => {
    const session = await loadAuthorizedSession(sessionId, userId);

    if (session.status === SESSION_STATUSES.IN_PROGRESS) {
      const existingTurn = await InterviewTurn.findOne({
        sessionId: session._id,
        turnNumber: session.lastCompletedTurnNumber || 1,
      });
      return { session, openingTurn: existingTurn, tts: null };
    }

    assertSessionTransition(session.status, SESSION_STATUSES.IN_PROGRESS);

    if (session.consentRequired && consentGranted !== true) {
      throw new ApiError(
        400,
        'Candidate consent is required before starting the live interview session'
      );
    }

    const blueprintDoc = await InterviewBlueprint.findById(session.blueprintId);
    if (!blueprintDoc) {
      throw new ApiError(404, 'Associated interview blueprint not found');
    }
    const rawInternalBlueprint = toInternalOrchestratorBlueprint(blueprintDoc);
    const internalBlueprint = getEffectiveBlueprintForSession(session, rawInternalBlueprint);
    const now = new Date();

    const currentStage = getCurrentStage(session);
    const firstQuestion = currentStage
      ? getNextUnaskedQuestion(session, internalBlueprint, currentStage.stageId)
      : internalBlueprint.questionPlan?.[0] || null;

    let openingText = `Welcome to your ${session.targetRole} interview! Please take a comfortable breath — there is zero rush today. Let's begin with our opening: `;
    let turnType = 'OPENING';
    if (session.practiceMode === 'GUIDED_PRACTICE' && firstQuestion) {
      const objective = getQuestionLearningObjective(firstQuestion, internalBlueprint);
      openingText = `Welcome to Guided Practice for ${session.targetRole}. Learning objective: ${objective} Question: ${
        firstQuestion.prompt || firstQuestion.questionText
      }`;
      turnType = 'CORE_QUESTION';
    } else if (firstQuestion && !isOpeningOrGreetingStage(currentStage)) {
      openingText = `Welcome to your ${session.targetRole} interview! Let's begin with your first question: ${
        firstQuestion.prompt || firstQuestion.questionText
      }`;
      turnType = 'CORE_QUESTION';
    } else if (firstQuestion) {
      openingText += firstQuestion.prompt || firstQuestion.questionText;
      turnType = 'OPENING';
    } else {
      openingText += 'Could you briefly introduce yourself and share what excites you about this role?';
    }

    // Gemini Live sessions speak natively; never synthesise (or bill) ElevenLabs audio for them.
    const ttsResult = skipTts
      ? { ok: true, skipped: true, metadata: { provider: 'gemini-live', skipped: true, reason: 'NATIVE_AUDIO_PROVIDER' } }
      : await ttsAdapter.synthesizeSpeech({ text: openingText });

    const updatedSession = await withTransaction(async (dbSession) => {
      session.status = SESSION_STATUSES.IN_PROGRESS;
      session.consentGranted = Boolean(consentGranted || !session.consentRequired);
      session.consentRecordedAt = now;
      session.startedAt = now;
      session.lastActivityAt = now;
      session.totalTurnCount = 1;
      session.lastCompletedTurnNumber = 1;
      session.stateVersion += 1;

      if (firstQuestion) {
        markQuestionAsked(session, firstQuestion);
      }

      if (session.practiceMode === 'GUIDED_PRACTICE') {
        session.guidedState = {
          ...(session.guidedState || {}),
          currentQuestionId: firstQuestion?.questionId || null,
          currentAttemptCount: 0,
          hintsUsedForCurrentQuestion: 0,
          awaitingContinue: false,
          selectedAttemptIdByQuestion: session.guidedState?.selectedAttemptIdByQuestion || {},
          continuedQuestionIds: session.guidedState?.continuedQuestionIds || [],
        };
      }

      session.activePrompt = {
        turnNumber: 1,
        stageId: currentStage?.stageId || null,
        questionId: firstQuestion?.questionId || null,
        competencyId: getQuestionCompetencyId(firstQuestion),
        isFollowUp: false,
        text: openingText,
        startedAt: now,
      };

      const savedStartSession = await InterviewSession.findOneAndUpdate(
        { _id: session._id },
        {
          $set: {
            status: SESSION_STATUSES.IN_PROGRESS,
            consentGranted: session.consentGranted,
            consentRecordedAt: session.consentRecordedAt,
            startedAt: session.startedAt,
            lastActivityAt: session.lastActivityAt,
            totalTurnCount: session.totalTurnCount,
            lastCompletedTurnNumber: session.lastCompletedTurnNumber,
            stateVersion: session.stateVersion,
            askedQuestionIds: session.askedQuestionIds,
            coveredCompetencyIds: session.coveredCompetencyIds,
            currentQuestionId: session.currentQuestionId,
            currentQuestionIndex: session.currentQuestionIndex,
            currentFollowUpCount: session.currentFollowUpCount,
            stageProgress: session.stageProgress,
            activePrompt: session.activePrompt,
            ...(session.guidedState ? { guidedState: session.guidedState } : {}),
          },
        },
        { returnDocument: 'after', session: dbSession || undefined }
      );

      const turnDoc = {
        sessionId: session._id,
        turnNumber: 1,
        idempotencyKey: `opening-${session.sessionId}`,
        speaker: 'AI',
        turnType,
        stageId: currentStage?.stageId || null,
        questionId: firstQuestion?.questionId || null,
        competencyId: getQuestionCompetencyId(firstQuestion),
        spokenText: openingText,
        transcriptStatus: 'NONE',
        processingStatus: ttsResult.ok ? 'COMPLETED' : 'TTS_FAILED',
        ttsMetadata: ttsResult.metadata,
        startedAt: now,
        endedAt: now,
      };

      const [openingTurn] = dbSession
        ? await InterviewTurn.create([turnDoc], { session: dbSession })
        : [await InterviewTurn.create(turnDoc)];

      await updateSessionMemoryAfterTurn(
        session._id,
        {
          turnNumber: 1,
          speaker: 'AI',
          questionId: firstQuestion?.questionId || null,
          competencyId: getQuestionCompetencyId(firstQuestion),
          spokenText: openingText,
          isCoreQuestion: Boolean(firstQuestion),
        },
        dbSession
      );

      const events = [
        {
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: session.intakeId,
          eventType: 'SESSION_STARTED',
          payload: { sessionId: session.sessionId, stageId: currentStage?.stageId || null },
          outboxStatus: 'INTERNAL',
        },
        {
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: session.intakeId,
          eventType: 'CONSENT_RECORDED',
          payload: { consentGranted: session.consentGranted, recordedAt: now },
          outboxStatus: 'INTERNAL',
        },
      ];

      if (ttsResult && !ttsResult.ok) {
        events.push({
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: session.intakeId,
          eventType: 'TTS_FAILED',
          payload: { turnNumber: 1, error: ttsResult.error },
          outboxStatus: 'INTERNAL',
        });
      }

      if (dbSession) {
        await InterviewEvent.create(events, { session: dbSession, ordered: true });
      } else {
        await InterviewEvent.create(events);
      }

      return { session: savedStartSession, openingTurn };
    });

    return {
      session: updatedSession.session,
      openingTurn: updatedSession.openingTurn,
      tts: ttsResult,
    };
  };

  const pauseSession = async ({ sessionId, userId, reason = 'CANDIDATE_REQUESTED' }) => {
    const session = await loadAuthorizedSession(sessionId, userId);
    assertSessionTransition(session.status, SESSION_STATUSES.PAUSED);
    const now = new Date();

    accumulateActiveTime(session, now);
    session.status = SESSION_STATUSES.PAUSED;
    session.pausedAt = now;
    session.lastActivityAt = now;
    session.stateVersion += 1;
    await session.save();

    await InterviewEvent.create({
      eventId: `evt_${crypto.randomUUID()}`,
      sessionId: session._id,
      intakeId: session.intakeId,
      eventType: 'SESSION_PAUSED',
      payload: { reason, pausedAt: now },
      outboxStatus: 'INTERNAL',
    });

    return session;
  };

  const resumeSession = async ({ sessionId, userId }) => {
    const session = await loadAuthorizedSession(sessionId, userId);
    assertSessionTransition(session.status, SESSION_STATUSES.IN_PROGRESS);
    const now = new Date();

    accumulatePausedTime(session, now);
    session.status = SESSION_STATUSES.IN_PROGRESS;
    session.pausedAt = null;
    session.lastActivityAt = now;
    session.stateVersion += 1;
    await session.save();

    await InterviewEvent.create({
      eventId: `evt_${crypto.randomUUID()}`,
      sessionId: session._id,
      intakeId: session.intakeId,
      eventType: 'SESSION_RESUMED',
      payload: { resumedAt: now, pausedDurationSeconds: session.pausedDurationSeconds },
      outboxStatus: 'INTERNAL',
    });

    return session;
  };

  const endSession = async ({
    sessionId,
    userId,
    reason = 'CANDIDATE_ENDED',
    abandon = false,
    bypassOwnership = false,
  }) => {
    const session = await loadAuthorizedSession(sessionId, userId, { bypassOwnership });

    if (session.practiceMode === 'GUIDED_PRACTICE') {
      throw new ApiError(
        409,
        'Guided practice sessions do not use live turn submission; use /attempts, /hint, /retry, and /continue'
      );
    }
    if (isTerminalStatus(session.status)) {
      const completedEvent = await InterviewEvent.findOne({
        sessionId: session._id,
        eventType: 'INTERVIEW_SESSION_COMPLETED',
      });
      return { session, completedEvent };
    }

    const targetStatus = abandon ? SESSION_STATUSES.ABANDONED : SESSION_STATUSES.COMPLETED;
    assertSessionTransition(session.status, targetStatus);
    const now = new Date();

    const result = await withTransaction(async (dbSession) => {
      if (session.status === SESSION_STATUSES.IN_PROGRESS) {
        accumulateActiveTime(session, now);
      } else if (session.status === SESSION_STATUSES.PAUSED) {
        accumulatePausedTime(session, now);
      }

      session.status = targetStatus;
      session.terminationReason = reason;
      session.lastActivityAt = now;
      session.stateVersion += 1;
      if (abandon) {
        session.abandonedAt = now;
      } else {
        session.completedAt = now;
      }

      await session.save(dbSession ? { session: dbSession } : undefined);

      let completedEvent = null;
      if (abandon) {
        const evtDoc = {
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: session.intakeId,
          eventType: 'SESSION_ABANDONED',
          payload: { reason, abandonedAt: now },
          outboxStatus: 'INTERNAL',
        };
        if (dbSession) {
          await InterviewEvent.create([evtDoc], { session: dbSession });
        } else {
          await InterviewEvent.create(evtDoc);
        }
      } else {
        completedEvent = await emitCompletedOutboxEvent(session, dbSession);
      }

      return { session, completedEvent };
    });

    return result;
  };

  const processTurn = async ({
    sessionId,
    userId = null,
    idempotencyKey,
    transcriptText = '',
    audioBuffer = null,
    mimeType = 'audio/webm',
    filename = 'audio.webm',
    transcriptStatus = 'FINAL',
    confidence = null,
    bypassOwnership = false,
    expectedStateVersion = null,
    signal = undefined,
  }) => {
    if (!idempotencyKey || typeof idempotencyKey !== 'string') {
      throw new ApiError(400, 'idempotencyKey is required for turn submission');
    }
    const stopTotalTimer = startTimer('interview.turn.total');

    const session = await loadAuthorizedSession(sessionId, userId, { bypassOwnership });

    if (session.practiceMode === 'GUIDED_PRACTICE') {
      throw new ApiError(
        409,
        'Guided practice sessions do not use live turn submission; use /attempts, /hint, /retry, and /continue'
      );
    }

    // Idempotency check BEFORE status guard so retries of the final turn succeed cleanly
    const existingCandidateTurn = await InterviewTurn.findOne({
      sessionId: session._id,
      idempotencyKey,
    });
    if (existingCandidateTurn) {
      const pairedAiTurn = await InterviewTurn.findOne({
        sessionId: session._id,
        turnNumber: existingCandidateTurn.turnNumber + 1,
        speaker: 'AI',
      });
      return {
        idempotentReplay: true,
        ignored: existingCandidateTurn.processingStatus === 'IGNORED',
        session,
        candidateTurn: existingCandidateTurn,
        aiTurn: pairedAiTurn,
        tts: null,
      };
    }

    if (!canAcceptTurn(session.status)) {
      throw new ApiError(
        409,
        `Session cannot accept turns while in status '${session.status}'`
      );
    }

    // Live and legacy voice paths are mutually exclusive: never process an utterance twice.
    assertLegacyVoiceProvider(session);

    if (
      expectedStateVersion !== null &&
      expectedStateVersion !== undefined &&
      Number(expectedStateVersion) !== session.stateVersion
    ) {
      throw new ApiError(409, 'Optimistic concurrency conflict: session stateVersion mismatch');
    }

    // Acquire the per-session processing lock. A duplicate submission of the SAME turn waits
    // for the in-flight one and replays it; a DIFFERENT concurrent turn is rejected (409).
    const lockDeadline = Date.now() + env.INTERVIEW_ORCHESTRATOR_TURN_LOCK_MS;
    let lockAcquired = await acquireTurnLock(session._id, idempotencyKey);
    while (!lockAcquired) {
      const inFlight = await InterviewSession.findById(session._id).select('turnLock').lean();
      const holder = inFlight?.turnLock?.key || null;
      if (holder && holder !== idempotencyKey) {
        throw new ApiError(409, 'Another turn is already being processed for this session', 'TURN_IN_PROGRESS');
      }
      const finished = await InterviewTurn.findOne({ sessionId: session._id, idempotencyKey });
      if (finished) {
        return buildReplay(session._id, finished);
      }
      if (Date.now() > lockDeadline) {
        throw new ApiError(409, 'Timed out waiting for in-flight turn', 'TURN_IN_PROGRESS');
      }
      await sleep(100);
      lockAcquired = await acquireTurnLock(session._id, idempotencyKey);
    }

    try {
      // Re-check after acquiring the lock: the same turn may have committed meanwhile.
      const committed = await InterviewTurn.findOne({ sessionId: session._id, idempotencyKey });
      if (committed) {
        return buildReplay(session._id, committed);
      }
      const freshSession = await InterviewSession.findById(session._id);
      if (!freshSession || !canAcceptTurn(freshSession.status)) {
        throw new ApiError(409, `Session cannot accept turns while in status '${freshSession?.status}'`);
      }
      if (freshSession.stateVersion !== session.stateVersion) {
        throw new ApiError(409, 'Optimistic concurrency conflict: session was modified concurrently');
      }
      const result = await executeLockedTurn({
        session: freshSession,
        idempotencyKey,
        transcriptText,
        audioBuffer,
        mimeType,
        filename,
        transcriptStatus,
        confidence,
        signal,
      });
      stopTotalTimer({ sessionId: session.sessionId, outcome: 'ok', action: result?.aiTurn?.adaptiveDecision?.action });
      return result;
    } catch (err) {
      stopTotalTimer({ sessionId: session.sessionId, outcome: 'error' });
      throw err;
    } finally {
      await releaseTurnLock(session._id, idempotencyKey);
    }
  };

  const assertLegacyVoiceProvider = (session) => {
    if (session.voiceProvider === 'GEMINI_LIVE') {
      throw new AppError(
        409,
        'This session is using the Gemini Live voice pipeline; switch the session back to the legacy voice provider before submitting turns',
        'VOICE_PROVIDER_CONFLICT'
      );
    }
  };

  const executeLockedTurn = async ({
    session,
    idempotencyKey,
    transcriptText,
    audioBuffer,
    mimeType,
    filename,
    transcriptStatus,
    confidence,
    signal,
  }) => {
    const stopSttTimer = startTimer('interview.turn.stt', { sessionId: session.sessionId });
    const sttResult = await sttAdapter.resolveCandidateInput({
      audioBuffer,
      mimeType,
      filename,
      transcriptText,
      transcriptStatus,
      confidence,
    });
    stopSttTimer({ source: audioBuffer ? 'audio' : 'text' });

    // Partial STT transcripts must NEVER trigger LLM decisions or advance interview state
    if (sttResult.ignoredForDecision) {
      return {
        idempotentReplay: false,
        ignored: true,
        reason: sttResult.reason,
        session,
        candidateTurn: null,
        aiTurn: null,
        tts: null,
      };
    }

    const now = new Date();
    const expectedVersion = session.stateVersion;

    // Empty / silent transcript handling: gentle clarification without advancing core question count
    if (sttResult.emptyTranscript) {
      const candidateTurnNumber = session.totalTurnCount + 1;
      const aiTurnNumber = session.totalTurnCount + 2;
      const clarifyText =
        'I did not catch that clearly — could you please repeat your response when you are ready?';

      const ttsResult = await ttsAdapter.synthesizeSpeech({ text: clarifyText });

      const updatedSession = await InterviewSession.findOneAndUpdate(
        { _id: session._id, stateVersion: expectedVersion },
        {
          $set: {
            lastActivityAt: now,
            totalTurnCount: aiTurnNumber,
            lastCompletedTurnNumber: aiTurnNumber,
          },
          $inc: { stateVersion: 1 },
        },
        { returnDocument: 'after' }
      );
      if (!updatedSession) {
        throw new ApiError(409, 'Concurrent turn modification detected');
      }

      const [candTurn, aiTurn] = await InterviewTurn.create([
        {
          sessionId: session._id,
          turnNumber: candidateTurnNumber,
          idempotencyKey,
          speaker: 'CANDIDATE',
          turnType: 'CANDIDATE_ANSWER',
          stageId: session.currentStageId,
          questionId: session.currentQuestionId,
          spokenText: '',
          rawTranscript: '',
          transcriptStatus: 'EMPTY',
          processingStatus: 'PROCESSED',
          sttMetadata: sttResult.metadata,
          startedAt: now,
          endedAt: now,
        },
        {
          sessionId: session._id,
          turnNumber: aiTurnNumber,
          idempotencyKey: `${idempotencyKey}:ai`,
          speaker: 'AI',
          turnType: 'CLARIFICATION',
          stageId: session.currentStageId,
          questionId: session.currentQuestionId,
          spokenText: clarifyText,
          transcriptStatus: 'NONE',
          processingStatus: ttsResult.ok ? 'COMPLETED' : 'TTS_FAILED',
          ttsMetadata: ttsResult.metadata,
          startedAt: now,
          endedAt: now,
        },
      ]);

      return {
        idempotentReplay: false,
        ignored: false,
        emptyTranscript: true,
        session: updatedSession,
        candidateTurn: candTurn,
        aiTurn,
        tts: ttsResult,
      };
    }

    const stopContextTimer = startTimer('interview.turn.context', { sessionId: session.sessionId });
    const blueprintDoc = await InterviewBlueprint.findById(session.blueprintId);
    if (!blueprintDoc) {
      throw new ApiError(404, 'Interview blueprint not found');
    }
    const rawInternalBlueprint = toInternalOrchestratorBlueprint(blueprintDoc);
    const internalBlueprint = getEffectiveBlueprintForSession(session, rawInternalBlueprint);
    const memory = await getSessionMemory(session._id);

    const currentStage = getCurrentStage(session);
    const currentQuestion = findQuestionById(internalBlueprint, session.currentQuestionId);
    const nextQuestionCandidate = currentStage
      ? getNextUnaskedQuestion(session, internalBlueprint, currentStage.stageId)
      : null;
    const nextStageInfo = getNextStage(session);
    const nextStageCandidate = nextStageInfo?.stage || null;
    const followUpPolicy = getFollowUpPolicy(internalBlueprint, currentQuestion?.questionId);
    const timeSnapshot = getTimeSnapshot(session, now);

    // Load candidate intelligence analysis snapshot for contextual grounding
    let analysisDoc = null;
    if (session.candidateAnalysisId) {
      analysisDoc = await CandidateJobAnalysis.findById(session.candidateAnalysisId).lean();
    }
    if (!analysisDoc && session.intakeId) {
      analysisDoc = await CandidateJobAnalysis.findOne({ intakeId: session.intakeId }).lean();
    }
    const candidateContext = buildCandidateContext({ session, internalBlueprint, analysisDoc });

    stopContextTimer();

    const currentQuestionId = currentQuestion?.questionId || null;
    const previousFollowUps = (memory?.askedFollowUps || [])
      .filter((f) => currentQuestionId && f.questionId === currentQuestionId)
      .map((f) => f.text);
    const allowedActions = computeAllowedActions({
      session,
      currentQuestion,
      nextQuestionCandidate,
      nextStageCandidate,
      followUpPolicy,
      timeSnapshot,
    });

    // 1. Explicit short commands (whole-utterance match only) are handled deterministically.
    //    Weak signals ("yes", "no", "hmm") depend on context and go to the semantic planner
    //    whenever a question is active.
    const command = classifier.detectCommand(sttResult.transcript);
    const useDeterministicCommand =
      command && (command.commandStrength === 'STRONG' || !currentQuestion);

    let agentResult;
    let classification;
    if (useDeterministicCommand) {
      classification = command;
      agentResult = {
        ok: false,
        skipped: true,
        fallbackUsed: false,
        llmMetadata: { provider: 'none', skippedReason: 'EXPLICIT_COMMAND', promptVersion: interviewerAgent.PROMPT_VERSION },
      };
    } else {
      // 2. ONE structured semantic call: understanding + intent + action proposal + response.
      const stopLlmTimer = startTimer('interview.turn.llm', { sessionId: session.sessionId });
      agentResult = await interviewerAgent.planTurn({
        blueprint: internalBlueprint,
        session,
        memory,
        currentStage,
        currentQuestion,
        nextQuestionCandidate,
        nextStageCandidate,
        followUpPolicy,
        timeSnapshot,
        allowedActions,
        candidateTranscript: sttResult.transcript,
        candidateContext,
        commandHint: command ? command.intent : null,
        requestId: idempotencyKey,
        signal,
      });
      stopLlmTimer({ outcome: agentResult.ok ? 'ok' : 'fallback' });

      if (agentResult.aborted || signal?.aborted) {
        throw new ApiError(409, 'Turn processing was cancelled by the client', 'TURN_CANCELLED');
      }
      classification = agentResult.ok
        ? classifier.planToClassification(agentResult.plan)
        : command || classifier.heuristicFallbackClassify(sttResult.transcript);
    }

    // 3. Deterministic policy validation (the LLM never mutates state directly).
    const stopPolicyTimer = startTimer('interview.turn.policy', { sessionId: session.sessionId });
    const resolved = resolveAdaptiveDecision({
      agentResult,
      session,
      blueprint: internalBlueprint,
      currentStage,
      currentQuestion,
      nextQuestionCandidate,
      nextStageCandidate,
      followUpPolicy,
      timeSnapshot,
      candidateContext,
      classification,
      previousFollowUps,
    });
    stopPolicyTimer({ action: resolved.action, outcome: resolved.fallbackUsed ? 'fallback' : 'ok' });

    if (
      classification?.intent === 'REQUEST_SKIP' &&
      currentQuestion &&
      ADVANCING_ACTIONS.has(resolved.action)
    ) {
      session.skippedQuestionIds = session.skippedQuestionIds || [];
      if (!session.skippedQuestionIds.includes(currentQuestion.questionId)) {
        session.skippedQuestionIds.push(currentQuestion.questionId);
      }
    }
    const candidateEndedEarly =
      classification?.intent === 'REQUEST_END' && resolved.action === 'WRAP_UP_INTERVIEW';

    // Apply deterministic state updates in memory, then persist with optimistic concurrency lock
    accumulateActiveTime(session, now);
    session.lastActivityAt = now;

    const candidateTurnNumber = session.totalTurnCount + 1;
    const aiTurnNumber = session.totalTurnCount + 2;
    const transition = applyAdaptiveAction({
      session,
      action: resolved.action,
      internalBlueprint,
      currentQuestion,
      nextQuestionCandidate,
      spokenResponse: resolved.spokenResponse,
      now,
    });
    resolved.spokenResponse = transition.spokenResponse;
    const {
      aiTurnType,
      nextActiveQuestion,
      nextActiveStageId,
      isFollowUp,
      isNewCoreQuestion,
      stageTransitioned,
      sessionWillComplete,
    } = transition;

    // Synthesize TTS before final DB write so we know TTS outcome without holding DB locks
    const stopTtsTimer = startTimer('interview.turn.tts', { sessionId: session.sessionId });
    const ttsResult = await ttsAdapter.synthesizeSpeech({ text: resolved.spokenResponse });
    stopTtsTimer({ outcome: ttsResult.ok ? 'ok' : 'fallback' });

    session.totalTurnCount = aiTurnNumber;
    session.lastCompletedTurnNumber = aiTurnNumber;
    session.activePrompt = {
      turnNumber: aiTurnNumber,
      stageId: nextActiveStageId,
      questionId: nextActiveQuestion?.questionId || null,
      competencyId: getQuestionCompetencyId(nextActiveQuestion),
      isFollowUp,
      text: resolved.spokenResponse,
      startedAt: now,
    };

    if (sessionWillComplete) {
      session.status = SESSION_STATUSES.COMPLETED;
      session.completedAt = now;
      session.terminationReason = candidateEndedEarly
        ? 'CANDIDATE_ENDED'
        : timeSnapshot.timeMode === 'TIME_EXPIRED'
          ? 'TIME_EXPIRED'
          : 'COMPLETED';
    }

    let transactionResult;
    try {
      transactionResult = await withTransaction(async (dbSession) => {
        const updateFields = progressionUpdateFields(session);

      const lockedSession = await InterviewSession.findOneAndUpdate(
        { _id: session._id, stateVersion: expectedVersion },
        { $set: updateFields, $inc: { stateVersion: 1 } },
        { returnDocument: 'after', session: dbSession || undefined }
      );

      if (!lockedSession) {
        const raceTurn = await InterviewTurn.findOne({
          sessionId: session._id,
          idempotencyKey,
        });
        if (raceTurn) {
          const pairedAiTurn = await InterviewTurn.findOne({
            sessionId: session._id,
            turnNumber: raceTurn.turnNumber + 1,
            speaker: 'AI',
          });
          const latestSession = await InterviewSession.findById(session._id);
          return {
            savedSession: latestSession,
            candTurn: raceTurn,
            aiTurn: pairedAiTurn,
            isIdempotentRace: true,
          };
        }
        throw new ApiError(409, 'Optimistic concurrency conflict: session was modified concurrently');
      }

      const turnsToCreate = [
        {
          sessionId: session._id,
          turnNumber: candidateTurnNumber,
          idempotencyKey,
          speaker: 'CANDIDATE',
          turnType: 'CANDIDATE_ANSWER',
          stageId: currentStage?.stageId || null,
          questionId: currentQuestion?.questionId || null,
          competencyId: getQuestionCompetencyId(currentQuestion),
          spokenText: sttResult.transcript,
          rawTranscript: sttResult.transcript,
          transcriptStatus: sttResult.transcriptStatus,
          processingStatus: 'PROCESSED',
          sttMetadata: {
            ...(sttResult.metadata || {}),
            classification,
          },
          startedAt: now,
          endedAt: now,
        },
        {
          sessionId: session._id,
          turnNumber: aiTurnNumber,
          idempotencyKey: `${idempotencyKey}:ai`,
          speaker: 'AI',
          turnType: aiTurnType,
          stageId: nextActiveStageId,
          questionId: nextActiveQuestion?.questionId || null,
          competencyId: getQuestionCompetencyId(nextActiveQuestion),
          spokenText: resolved.spokenResponse,
          transcriptStatus: 'NONE',
          processingStatus: ttsResult.ok ? 'COMPLETED' : 'TTS_FAILED',
          ttsMetadata: ttsResult.metadata,
          adaptiveDecision: {
            action: resolved.action,
            followUpType: resolved.followUpType,
            reason: resolved.reasoning,
            policyValidated: resolved.policyValidated,
            fallbackUsed: resolved.fallbackUsed,
            validationWarnings: resolved.validationWarnings || [],
            classification,
            intent: resolved.intent || classification?.plannerIntent || null,
            answerUnderstanding: resolved.answerUnderstanding || null,
            referencedClaimIds: resolved.referencedClaimIds || [],
            difficultyAdjustment: resolved.difficultyAdjustment || null,
            allowedActions,
          },
          llmMetadata: agentResult.llmMetadata,
          startedAt: now,
          endedAt: now,
        },
      ];

      const createdTurns = dbSession
        ? await InterviewTurn.create(turnsToCreate, { session: dbSession, ordered: true })
        : await InterviewTurn.create(turnsToCreate);

      await updateSessionMemoryAfterTurn(
        session._id,
        {
          turnNumber: candidateTurnNumber,
          speaker: 'CANDIDATE',
          questionId: currentQuestion?.questionId || null,
          competencyId: getQuestionCompetencyId(currentQuestion),
          spokenText: sttResult.transcript,
          turnKey: `${idempotencyKey}:candidate`,
          stageId: currentStage?.stageId || null,
          extractedClaims: resolved.candidateClaims,
          topicsMentioned: resolved.topicsMentioned,
          observedSignals: resolved.observedSignals,
          intent: resolved.intent || null,
          answerUnderstanding: resolved.answerUnderstanding || null,
          difficultyAdjustment: resolved.difficultyAdjustment || null,
        },
        dbSession
      );

      await updateSessionMemoryAfterTurn(
        session._id,
        {
          turnNumber: aiTurnNumber,
          speaker: 'AI',
          questionId: nextActiveQuestion?.questionId || null,
          competencyId: getQuestionCompetencyId(nextActiveQuestion),
          spokenText: resolved.spokenResponse,
          turnKey: `${idempotencyKey}:ai`,
          stageId: nextActiveStageId,
          isFollowUp,
          followUpType: resolved.followUpType,
          isCoreQuestion: isNewCoreQuestion,
        },
        dbSession
      );

      const eventsToCreate = [
        {
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: session.intakeId,
          eventType: 'TURN_PROCESSED',
          payload: {
            candidateTurnNumber,
            aiTurnNumber,
            action: resolved.action,
            fallbackUsed: resolved.fallbackUsed,
          },
          outboxStatus: 'INTERNAL',
        },
      ];

      if (isFollowUp) {
        eventsToCreate.push({
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: session.intakeId,
          eventType: 'FOLLOW_UP_ASKED',
          payload: {
            questionId: currentQuestion?.questionId,
            followUpType: resolved.followUpType,
            followUpCount: session.currentFollowUpCount,
          },
          outboxStatus: 'INTERNAL',
        });
      }

      if (stageTransitioned) {
        eventsToCreate.push({
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: session.intakeId,
          eventType: 'STAGE_TRANSITIONED',
          payload: { nextStageId: nextActiveStageId },
          outboxStatus: 'INTERNAL',
        });
      }

      if (!ttsResult.ok) {
        eventsToCreate.push({
          eventId: `evt_${crypto.randomUUID()}`,
          sessionId: session._id,
          intakeId: session.intakeId,
          eventType: 'TTS_FAILED',
          payload: { turnNumber: aiTurnNumber, error: ttsResult.error },
          outboxStatus: 'INTERNAL',
        });
      }

      if (dbSession) {
        await InterviewEvent.create(eventsToCreate, { session: dbSession, ordered: true });
      } else {
        await InterviewEvent.create(eventsToCreate);
      }

      if (sessionWillComplete) {
        await emitCompletedOutboxEvent(lockedSession, dbSession);
      }

      return {
        savedSession: lockedSession,
        candTurn: createdTurns[0],
        aiTurn: createdTurns[1],
      };
    });
    } catch (err) {
      if (err.code === 11000 || err.statusCode === 409) {
        const raceTurn = await InterviewTurn.findOne({
          sessionId: session._id,
          idempotencyKey,
        });
        if (raceTurn) {
          const pairedAiTurn = await InterviewTurn.findOne({
            sessionId: session._id,
            turnNumber: raceTurn.turnNumber + 1,
            speaker: 'AI',
          });
          const latestSession = await InterviewSession.findById(session._id);
          return {
            idempotentReplay: true,
            ignored: raceTurn.processingStatus === 'IGNORED',
            session: latestSession,
            candidateTurn: raceTurn,
            aiTurn: pairedAiTurn,
            tts: null,
          };
        }
      }
      throw err;
    }

    if (transactionResult.isIdempotentRace) {
      return {
        idempotentReplay: true,
        ignored: transactionResult.candTurn.processingStatus === 'IGNORED',
        session: transactionResult.savedSession,
        candidateTurn: transactionResult.candTurn,
        aiTurn: transactionResult.aiTurn,
        tts: null,
      };
    }

    return {
      idempotentReplay: false,
      ignored: false,
      session: transactionResult.savedSession,
      candidateTurn: transactionResult.candTurn,
      aiTurn: transactionResult.aiTurn,
      tts: ttsResult,
    };
  };

  const retryTurnTts = async ({ sessionId, turnId }) => {
    const session = await loadAuthorizedSession(sessionId, null, { bypassOwnership: true });
    const turnQuery = mongoose.isValidObjectId(turnId)
      ? { _id: turnId, sessionId: session._id }
      : { sessionId: session._id, turnNumber: Number(turnId) };

    const turn = await InterviewTurn.findOne(turnQuery);
    if (!turn) {
      throw new ApiError(404, 'Interview turn not found');
    }
    if (turn.speaker !== 'AI' || !turn.spokenText) {
      throw new ApiError(400, 'Turn is not an AI turn with spokenText');
    }

    const ttsResult = await ttsAdapter.synthesizeSpeech({ text: turn.spokenText });
    const prevRetries = Number(turn.ttsMetadata?.retryCount || 0);
    turn.ttsMetadata = {
      ...ttsResult.metadata,
      retryCount: prevRetries + 1,
    };
    turn.processingStatus = ttsResult.ok ? 'COMPLETED' : 'TTS_FAILED';
    await turn.save();

    await InterviewEvent.create({
      eventId: `evt_${crypto.randomUUID()}`,
      sessionId: session._id,
      intakeId: session.intakeId,
      eventType: ttsResult.ok ? 'TTS_RETRIED' : 'TTS_FAILED',
      payload: { turnNumber: turn.turnNumber, retryCount: prevRetries + 1, ok: ttsResult.ok },
      outboxStatus: 'INTERNAL',
    });

    return { turn, tts: ttsResult };
  };

  const handleInterruption = async ({ sessionId, turnNumber = null, interruptedAtMs = 0, reason }) => {
    const session = await loadAuthorizedSession(sessionId, null, { bypassOwnership: true });
    return recordTtsInterruption({ session, turnNumber, interruptedAtMs, reason });
  };

  const getSession = async ({ sessionId, userId }) => {
    return loadAuthorizedSession(sessionId, userId);
  };

  const getTranscript = async ({ sessionId, userId }) => {
    const session = await loadAuthorizedSession(sessionId, userId);
    const turns = await InterviewTurn.find({ sessionId: session._id }).sort({ turnNumber: 1 });
    return { session, turns };
  };

  const getProgress = async ({ sessionId, userId }) => {
    const session = await loadAuthorizedSession(sessionId, userId);
    const timeSnapshot = getTimeSnapshot(session, new Date());
    return { session, timeSnapshot };
  };

  const getInternalContext = async ({ sessionId }) => {
    const session = await loadAuthorizedSession(sessionId, null, { bypassOwnership: true });
    const [memory, turns, events] = await Promise.all([
      SessionMemory.findOne({ sessionId: session._id }),
      InterviewTurn.find({ sessionId: session._id }).sort({ turnNumber: 1 }),
      InterviewEvent.find({ sessionId: session._id }).sort({ occurredAt: 1 }),
    ]);
    return { session, memory, turns, events };
  };

  return {
    createSession,
    startSession,
    pauseSession,
    resumeSession,
    endSession,
    processTurn,
    retryTurnTts,
    handleInterruption,
    loadAuthorizedSession,
    getSession,
    getTranscript,
    getProgress,
    getInternalContext,
    sttAdapter,
  };
};

module.exports = {
  createInterviewRuntimeService,
  computeBlueprintChecksum,
};
