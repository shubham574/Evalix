const { advanceStage } = require('./stage-manager');
const {
  getNextUnaskedQuestion,
  markQuestionAsked,
  markQuestionCompleted,
  incrementFollowUpCount,
} = require('./question-manager');
const { ensureQuestionSpoken } = require('../adaptive/adaptive-engine');

/**
 * Apply an already-VALIDATED adaptive action to an in-memory session document.
 *
 * This is the single implementation of M5 question/stage progression, shared by the
 * legacy turn pipeline (processTurn) and the Gemini Live tool path, so both obey the
 * exact same blueprint rules. Callers must persist the session afterwards (with their
 * optimistic-concurrency guard) and must have validated `action` with the probe validator.
 *
 * @returns {{
 *   aiTurnType: string, nextActiveQuestion: object|null, nextActiveStageId: string|null,
 *   isFollowUp: boolean, isNewCoreQuestion: boolean, stageTransitioned: boolean,
 *   sessionWillComplete: boolean, spokenResponse: string
 * }}
 */
const applyAdaptiveAction = ({
  session,
  action,
  internalBlueprint,
  currentQuestion,
  nextQuestionCandidate,
  spokenResponse = '',
  now = new Date(),
  // Picks the first question of a newly entered stage. Defaults to blueprint order; the
  // Interview Strategy Engine passes its ranked selector (same eligibility, same stage).
  selectQuestionForStage = null,
}) => {
  const result = {
    aiTurnType: 'CORE_QUESTION',
    nextActiveQuestion: currentQuestion,
    nextActiveStageId: session.currentStageId,
    isFollowUp: false,
    isNewCoreQuestion: false,
    stageTransitioned: false,
    sessionWillComplete: false,
    spokenResponse,
  };

  if (action === 'ASK_FOLLOW_UP' && currentQuestion) {
    result.aiTurnType = 'FOLLOW_UP';
    result.isFollowUp = true;
    incrementFollowUpCount(session, currentQuestion.questionId);
  } else if (action === 'CLARIFY_OR_REPEAT' || action === 'PAUSE_FOR_THINKING') {
    result.aiTurnType = 'CLARIFICATION';
  } else if (action === 'MOVE_NEXT_QUESTION' && nextQuestionCandidate) {
    if (currentQuestion) markQuestionCompleted(session, currentQuestion.questionId);
    markQuestionAsked(session, nextQuestionCandidate);
    result.nextActiveQuestion = nextQuestionCandidate;
    result.isNewCoreQuestion = true;
    result.spokenResponse = ensureQuestionSpoken(spokenResponse, nextQuestionCandidate);
  } else if (action === 'ADVANCE_STAGE') {
    if (currentQuestion) markQuestionCompleted(session, currentQuestion.questionId);
    const adv = advanceStage(session, now);
    if (adv.allStagesCompleted) {
      result.aiTurnType = 'CLOSING';
      result.sessionWillComplete = true;
    } else {
      result.stageTransitioned = true;
      result.nextActiveStageId = adv.nextStage.stageId;
      const firstInNext = selectQuestionForStage
        ? selectQuestionForStage(result.nextActiveStageId)
        : getNextUnaskedQuestion(session, internalBlueprint, result.nextActiveStageId);
      if (firstInNext) {
        markQuestionAsked(session, firstInNext);
        result.nextActiveQuestion = firstInNext;
        result.isNewCoreQuestion = true;
        // Ensure the prompt is spoken so the AI never announces a stage silently
        result.spokenResponse = ensureQuestionSpoken(spokenResponse, firstInNext);
      } else {
        result.nextActiveQuestion = null;
        result.aiTurnType = 'TRANSITION';
      }
    }
  } else if (action === 'WRAP_UP_INTERVIEW') {
    if (currentQuestion) markQuestionCompleted(session, currentQuestion.questionId);
    result.aiTurnType = 'CLOSING';
    result.sessionWillComplete = true;
  }

  return result;
};

/** Session fields written after a progression change (shared by both voice paths). */
const progressionUpdateFields = (session) => ({
  status: session.status,
  currentStageId: session.currentStageId,
  currentStageIndex: session.currentStageIndex,
  currentQuestionId: session.currentQuestionId,
  currentQuestionIndex: session.currentQuestionIndex,
  currentFollowUpCount: session.currentFollowUpCount,
  totalTurnCount: session.totalTurnCount,
  lastCompletedTurnNumber: session.lastCompletedTurnNumber,
  stageProgress: session.stageProgress,
  askedQuestionIds: session.askedQuestionIds,
  completedQuestionIds: session.completedQuestionIds,
  skippedQuestionIds: session.skippedQuestionIds || [],
  coveredCompetencyIds: session.coveredCompetencyIds,
  followUpsPerQuestion: session.followUpsPerQuestion,
  activePrompt: session.activePrompt,
  activeDurationSeconds: session.activeDurationSeconds,
  lastActivityAt: session.lastActivityAt,
  completedAt: session.completedAt,
  terminationReason: session.terminationReason,
});

module.exports = {
  applyAdaptiveAction,
  progressionUpdateFields,
};
