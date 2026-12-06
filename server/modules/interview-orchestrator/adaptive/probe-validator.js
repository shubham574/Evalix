const { isTerminalStatus } = require('../session/session-state-machine');

/**
 * Deterministic policy validation of an LLM-proposed interviewer action.
 * The LLM only PROPOSES; nothing here trusts model output.
 */

const ADVANCING_ACTIONS = new Set(['MOVE_NEXT_QUESTION', 'ADVANCE_STAGE', 'WRAP_UP_INTERVIEW']);

// Semantic intents that mean "the candidate has not answered yet" — advancing is not allowed.
const NON_ANSWER_INTENTS = new Set([
  'OFF_TOPIC',
  'UNCLEAR',
  'ACKNOWLEDGEMENT',
  'ASK_CLARIFICATION',
  'REQUEST_REPEAT',
  'REQUEST_HINT',
  'CANDIDATE_QUESTION',
  'PAUSE',
]);

// Phrases that would leak hidden evaluation internals to the candidate.
const LEAKAGE_REGEX =
  /\b(rubric|expected evidence|expectedevidence|evaluation criteria|hidden criteria|scoring guide|your score|you scored|rated you|rating of \d|privateanchor|evaluationrubricid)\b/i;

const tokenise = (text) =>
  new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4)
  );

const jaccard = (a, b) => {
  const setA = tokenise(a);
  const setB = tokenise(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const w of setA) if (setB.has(w)) inter += 1;
  return inter / (setA.size + setB.size - inter);
};

/**
 * Compute which actions are permitted in the current state. Used both to instruct the
 * LLM (prompt) and to validate its proposal.
 */
const computeAllowedActions = ({
  session,
  currentQuestion,
  nextQuestionCandidate,
  nextStageCandidate,
  followUpPolicy,
  timeSnapshot,
}) => {
  const timeMode = timeSnapshot?.timeMode || 'NORMAL';
  if (timeMode === 'TIME_EXPIRED') return ['WRAP_UP_INTERVIEW'];

  const allowed = ['CLARIFY_OR_REPEAT', 'PAUSE_FOR_THINKING'];
  const followUps = Number(session?.currentFollowUpCount || 0);
  const maxFollowUps = Number(followUpPolicy?.maxFollowUps ?? 0);

  if (currentQuestion && followUps < maxFollowUps && timeMode !== 'CLOSING_SOON') {
    allowed.push('ASK_FOLLOW_UP');
  }
  if (nextQuestionCandidate) {
    allowed.push('MOVE_NEXT_QUESTION');
  }
  // Blueprint order: only leave a stage early when its budget is exhausted or time is short.
  if (nextStageCandidate && (!nextQuestionCandidate || ['STAGE_BUDGET_EXCEEDED', 'CLOSING_SOON'].includes(timeMode))) {
    allowed.push('ADVANCE_STAGE');
  }
  if ((!nextQuestionCandidate && !nextStageCandidate) || timeMode === 'CLOSING_SOON') {
    allowed.push('WRAP_UP_INTERVIEW');
  }
  return allowed;
};

const validateAdaptiveProposal = ({
  proposedDecision,
  session,
  blueprint, // eslint-disable-line no-unused-vars
  currentStage, // eslint-disable-line no-unused-vars
  currentQuestion,
  nextQuestionCandidate,
  nextStageCandidate,
  followUpPolicy,
  timeSnapshot,
  allowedActions = null,
  previousFollowUps = [],
}) => {
  const warnings = [];
  const askedSet = new Set(session.askedQuestionIds || []);
  const stageIds = new Set((session.stageProgress || []).map((s) => s.stageId));

  if (!proposedDecision) {
    return { valid: false, reason: 'Missing proposed decision', warnings };
  }

  if (isTerminalStatus(session.status)) {
    return { valid: false, reason: 'Session is already terminal', warnings };
  }

  const action = proposedDecision.action;
  const intent = proposedDecision.intent || null;

  // Guard 0: Action must be one of the actions permitted in the current state.
  // WRAP_UP is additionally permitted when the candidate explicitly asked to end.
  if (Array.isArray(allowedActions)) {
    const endRequested = intent === 'END' && action === 'WRAP_UP_INTERVIEW';
    if (!allowedActions.includes(action) && !endRequested) {
      warnings.push(`Action '${action}' not permitted; allowed: ${allowedActions.join(', ')}`);
      return { valid: false, reason: 'Action not permitted in current state', warnings };
    }
  }

  // Guard 1: Never allow jumping to an unknown stage or skipping backward
  if (proposedDecision.recommendedNextStageId) {
    if (!stageIds.has(proposedDecision.recommendedNextStageId)) {
      warnings.push(`Rejected unknown recommendedNextStageId '${proposedDecision.recommendedNextStageId}'`);
      return { valid: false, reason: 'Invalid recommendedNextStageId', warnings };
    }
    const currentIdx = (session.stageProgress || []).findIndex((s) => s.stageId === session.currentStageId);
    const targetIdx = (session.stageProgress || []).findIndex(
      (s) => s.stageId === proposedDecision.recommendedNextStageId
    );
    if (targetIdx < currentIdx) {
      warnings.push('Rejected backward stage jump');
      return { valid: false, reason: 'Backward stage transition not allowed', warnings };
    }
  }

  // Guard 2: Never repeat an already asked core question
  if (
    action === 'MOVE_NEXT_QUESTION' &&
    proposedDecision.recommendedNextQuestionId &&
    askedSet.has(proposedDecision.recommendedNextQuestionId)
  ) {
    warnings.push(`Rejected duplicate question '${proposedDecision.recommendedNextQuestionId}'`);
    return { valid: false, reason: 'Duplicate question proposed', warnings };
  }
  if (
    action === 'MOVE_NEXT_QUESTION' &&
    proposedDecision.recommendedNextQuestionId &&
    nextQuestionCandidate &&
    proposedDecision.recommendedNextQuestionId !== nextQuestionCandidate.questionId
  ) {
    // Blueprint order is authoritative; the backend always asks the next planned question.
    warnings.push(
      `Ignored out-of-order targetQuestionId '${proposedDecision.recommendedNextQuestionId}'; using blueprint order`
    );
  }

  // Guard 3: Enforce follow-up cap, time budget, and non-repetition
  if (action === 'ASK_FOLLOW_UP') {
    if (!currentQuestion) {
      return { valid: false, reason: 'No active question for follow-up', warnings };
    }
    const currentFollowUps = Number(session.currentFollowUpCount || 0);
    if (currentFollowUps >= followUpPolicy.maxFollowUps) {
      warnings.push(`Follow-up cap reached (${currentFollowUps}/${followUpPolicy.maxFollowUps})`);
      return { valid: false, reason: 'Follow-up limit reached', warnings };
    }
    if (timeSnapshot.timeMode === 'TIME_EXPIRED' || timeSnapshot.timeMode === 'CLOSING_SOON') {
      warnings.push(`Time mode '${timeSnapshot.timeMode}' disallows follow-up`);
      return { valid: false, reason: 'Insufficient remaining time for follow-up', warnings };
    }
    const repeated = (previousFollowUps || []).some((prev) => jaccard(prev, proposedDecision.spokenResponse) >= 0.8);
    if (repeated) {
      warnings.push('Proposed follow-up repeats one already asked for this question');
      return { valid: false, reason: 'Repeated follow-up', warnings };
    }
    if (
      proposedDecision.followUpType &&
      proposedDecision.followUpType !== 'NONE' &&
      !followUpPolicy.allowedProbeTypes.includes(proposedDecision.followUpType)
    ) {
      warnings.push(
        `Probe type '${proposedDecision.followUpType}' normalized to '${followUpPolicy.allowedProbeTypes[0]}'`
      );
    }
  }

  // Guard 4: Cannot move to next question if none remain in stage
  if (action === 'MOVE_NEXT_QUESTION' && !nextQuestionCandidate) {
    return { valid: false, reason: 'No unasked questions remaining in current stage', warnings };
  }

  // Guard 5: Cannot advance stage if no next stage exists (must wrap up)
  if (action === 'ADVANCE_STAGE' && !nextStageCandidate) {
    return { valid: false, reason: 'No remaining stages; must wrap up interview', warnings };
  }

  // Guard 6: Never advance past an active question the candidate has not actually answered.
  if (currentQuestion && intent && NON_ANSWER_INTENTS.has(intent) && ADVANCING_ACTIONS.has(action)) {
    warnings.push(`Intent '${intent}' cannot advance past the active question`);
    return { valid: false, reason: 'Candidate has not answered the active question', warnings };
  }

  // Guard 7: Spoken response must not leak hidden evaluation internals.
  if (LEAKAGE_REGEX.test(String(proposedDecision.spokenResponse || ''))) {
    warnings.push('Spoken response referenced hidden evaluation internals');
    return { valid: false, reason: 'Spoken response leaks evaluation internals', warnings };
  }

  // Guard 8: The LLM may only end the interview when the plan is exhausted or time is up,
  // unless the candidate explicitly asked to end it (planner intent END).
  // Otherwise the deterministic fallback picks the normal next action.
  if (
    action === 'WRAP_UP_INTERVIEW' &&
    intent !== 'END' &&
    (nextQuestionCandidate || nextStageCandidate) &&
    !['TIME_EXPIRED', 'CLOSING_SOON'].includes(timeSnapshot?.timeMode)
  ) {
    warnings.push('Rejected premature wrap-up: unasked questions or stages remain');
    return {
      valid: false,
      reason: 'Wrap-up not allowed while questions or stages remain',
      warnings,
    };
  }

  if (isTerminalStatus(session.status)) {
    return { valid: false, reason: 'Session is already terminal', warnings };
  }

  return {
    valid: true,
    reason: null,
    warnings,
    normalizedFollowUpType:
      action === 'ASK_FOLLOW_UP'
        ? followUpPolicy.allowedProbeTypes.includes(proposedDecision.followUpType)
          ? proposedDecision.followUpType
          : followUpPolicy.allowedProbeTypes[0]
        : 'NONE',
  };
};

module.exports = {
  computeAllowedActions,
  validateAdaptiveProposal,
  jaccard,
};
