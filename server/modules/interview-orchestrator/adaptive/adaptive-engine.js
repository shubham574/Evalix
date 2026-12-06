const { validateAdaptiveProposal, computeAllowedActions } = require('./probe-validator');
const { isOpeningOrGreetingStage } = require('../runtime/stage-manager');

/**
 * Deterministic interview policy engine.
 *
 * - The semantic turn planner (LLM) proposes an action + spoken response.
 * - This engine validates the proposal against session state, blueprint order, follow-up
 *   caps, duplicate questions, time budget and intent policy, and executes nothing itself.
 * - When the planner is unavailable, invalid, or the utterance was an explicit short
 *   command, it produces a meaningful deterministic decision.
 */

const questionText = (q) => (q ? q.prompt || q.questionText || '' : '');

const ACKNOWLEDGEMENTS = [
  'Thanks, that is helpful.',
  'Got it, thank you for walking me through that.',
  'Okay, thanks for explaining.',
  'Thank you, I appreciate the detail.',
];

const pickAcknowledgement = (session) => {
  const index = Math.abs(Number(session?.totalTurnCount || 0)) % ACKNOWLEDGEMENTS.length;
  return ACKNOWLEDGEMENTS[index];
};

/**
 * Ensure the canonical next blueprint question is actually spoken. The planner may lightly
 * personalise the wording; if the response does not recognisably contain the question,
 * the canonical text is appended.
 */
const ensureQuestionSpoken = (spokenResponse, question) => {
  const spoken = String(spokenResponse || '').trim();
  const prompt = questionText(question).trim();
  if (!prompt) return spoken;
  if (!spoken) return prompt;

  const tokens = (text) =>
    new Set(
      String(text)
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4)
    );
  const promptTokens = tokens(prompt);
  if (promptTokens.size === 0) return spoken;
  const spokenTokens = tokens(spoken);
  let overlap = 0;
  for (const w of promptTokens) if (spokenTokens.has(w)) overlap += 1;
  if (overlap / promptTokens.size >= 0.5) return spoken;
  if (spoken.toLowerCase().includes(prompt.toLowerCase().slice(0, 30))) return spoken;
  return `${spoken} ${prompt}`.trim();
};

const buildDeterministicFallbackDecision = ({
  session,
  currentStage,
  currentQuestion,
  nextQuestionCandidate,
  nextStageCandidate,
  timeSnapshot,
  classification = null,
}) => {
  const intent = classification?.intent || null;
  const currentText = questionText(currentQuestion);

  if (timeSnapshot.timeMode === 'TIME_EXPIRED') {
    return {
      action: 'WRAP_UP_INTERVIEW',
      followUpType: 'NONE',
      spokenResponse:
        'Thank you for sharing all of that. We have reached the end of our allocated time today. Thank you for participating in this interview!',
      reasoning: 'Deterministic wrap-up: session time budget expired.',
      fallbackUsed: true,
    };
  }

  if (intent === 'REQUEST_END') {
    return {
      action: 'WRAP_UP_INTERVIEW',
      followUpType: 'NONE',
      spokenResponse:
        'Of course, we can stop here. Thank you for practising with me today — your feedback report will be ready shortly.',
      reasoning: 'Candidate explicitly asked to end the interview.',
      fallbackUsed: true,
    };
  }

  if (intent === 'REQUEST_REPEAT' && currentQuestion) {
    return {
      action: 'CLARIFY_OR_REPEAT',
      followUpType: 'CLARIFICATION',
      spokenResponse: `Certainly! Here is the question again: ${currentText}`,
      reasoning: 'Candidate requested question repetition.',
      fallbackUsed: true,
    };
  }

  if (intent === 'REQUEST_CLARIFICATION' && currentQuestion) {
    return {
      action: 'CLARIFY_OR_REPEAT',
      followUpType: 'CLARIFICATION',
      spokenResponse: `Sure. Let me put it another way — the question is: ${currentText} There is no single right answer; just walk me through how you would think about it.`,
      reasoning: 'Candidate asked for clarification of the question.',
      fallbackUsed: true,
    };
  }

  if (intent === 'REQUEST_HINT' && currentQuestion) {
    return {
      action: 'CLARIFY_OR_REPEAT',
      followUpType: 'CLARIFICATION',
      spokenResponse: `In this practice interview I won't give direct hints, but feel free to think out loud and share whatever approach comes to mind. The question was: ${currentText}`,
      reasoning: 'Candidate requested a hint; hints are not available in this mode.',
      fallbackUsed: true,
    };
  }

  if (intent === 'REQUEST_PAUSE') {
    return {
      action: 'PAUSE_FOR_THINKING',
      followUpType: 'NONE',
      spokenResponse: 'Take all the time you need. Let me know whenever you are ready to continue.',
      reasoning: 'Candidate requested time to think.',
      fallbackUsed: true,
    };
  }

  if (intent === 'REQUEST_SKIP') {
    if (nextQuestionCandidate) {
      return {
        action: 'MOVE_NEXT_QUESTION',
        followUpType: 'NONE',
        spokenResponse: `Understood, let's skip this question and move on: ${questionText(nextQuestionCandidate)}`,
        reasoning: 'Candidate explicitly skipped the question.',
        fallbackUsed: true,
      };
    }
    if (nextStageCandidate) {
      return {
        action: 'ADVANCE_STAGE',
        followUpType: 'NONE',
        spokenResponse: `Understood, let's move into our next section: ${nextStageCandidate.title}.`,
        reasoning: 'Candidate skipped last question in stage.',
        fallbackUsed: true,
      };
    }
    return {
      action: 'WRAP_UP_INTERVIEW',
      followUpType: 'NONE',
      spokenResponse: 'Understood. That concludes all questions for today. Thank you!',
      reasoning: 'Candidate skipped final question in interview.',
      fallbackUsed: true,
    };
  }

  if (classification?.requiresClarification && intent === 'UNCLEAR') {
    return {
      action: 'CLARIFY_OR_REPEAT',
      followUpType: 'CLARIFICATION',
      spokenResponse:
        'No problem at all! Would you prefer to continue, skip this question, or pause the interview for a moment?',
      reasoning: 'Negative or unclear reply requires clarification.',
      fallbackUsed: true,
    };
  }

  if (intent === 'OFF_TOPIC') {
    const target = currentText || 'the question';
    return {
      action: 'CLARIFY_OR_REPEAT',
      followUpType: 'CLARIFICATION',
      spokenResponse: `Could you please clarify how that relates to ${target}, or share your thoughts on that topic?`,
      reasoning: 'Candidate answer was classified as off-topic.',
      fallbackUsed: true,
    };
  }

  if (intent === 'CANDIDATE_QUESTION' && currentQuestion) {
    return {
      action: 'CLARIFY_OR_REPEAT',
      followUpType: 'CLARIFICATION',
      spokenResponse: `Good question — let's keep our focus on the interview for now. Whenever you're ready: ${currentText}`,
      reasoning: 'Candidate asked an unrelated question; steering back to the active question.',
      fallbackUsed: true,
    };
  }

  if (intent === 'ACKNOWLEDGEMENT') {
    if (currentQuestion) {
      return {
        action: 'CLARIFY_OR_REPEAT',
        followUpType: 'CLARIFICATION',
        spokenResponse: `Please go ahead and share your thoughts on: ${currentText}`,
        reasoning: 'Candidate acknowledged without providing an answer.',
        fallbackUsed: true,
      };
    }
    if (nextQuestionCandidate) {
      return {
        action: 'MOVE_NEXT_QUESTION',
        followUpType: 'NONE',
        spokenResponse: `Great! Let's get started: ${questionText(nextQuestionCandidate)}`,
        reasoning: 'Candidate acknowledged section transition; presenting first question.',
        fallbackUsed: true,
      };
    }
    if (nextStageCandidate) {
      return {
        action: 'ADVANCE_STAGE',
        followUpType: 'NONE',
        spokenResponse: `Great, thank you! Let's move into ${nextStageCandidate.title}.`,
        reasoning: 'Stage advance after acknowledgement.',
        fallbackUsed: true,
      };
    }
  }

  if (isOpeningOrGreetingStage(currentStage) && !currentQuestion) {
    if (nextQuestionCandidate) {
      return {
        action: 'MOVE_NEXT_QUESTION',
        followUpType: 'NONE',
        spokenResponse: `Thank you! Let's begin: ${questionText(nextQuestionCandidate)}`,
        reasoning: 'Deterministic progression from opening stage to first question.',
        fallbackUsed: true,
      };
    }
    if (nextStageCandidate) {
      return {
        action: 'ADVANCE_STAGE',
        followUpType: 'NONE',
        spokenResponse: `Great, thank you! Let's move into ${nextStageCandidate.title}.`,
        reasoning: 'Deterministic stage advance from opening stage.',
        fallbackUsed: true,
      };
    }
  }

  const lead =
    intent === 'DONT_KNOW'
      ? "That's completely fine — not knowing something is part of practising."
      : pickAcknowledgement(session);

  if (nextQuestionCandidate && timeSnapshot.timeMode !== 'STAGE_BUDGET_EXCEEDED') {
    return {
      action: 'MOVE_NEXT_QUESTION',
      followUpType: 'NONE',
      spokenResponse: `${lead} Let's move to the next question: ${questionText(nextQuestionCandidate)}`,
      reasoning: 'Deterministic fallback to next blueprint question.',
      fallbackUsed: true,
    };
  }

  if (nextStageCandidate) {
    return {
      action: 'ADVANCE_STAGE',
      followUpType: 'NONE',
      spokenResponse: `${lead} Let's transition to the next section: ${nextStageCandidate.title}.`,
      reasoning: 'Deterministic fallback to next interview stage.',
      fallbackUsed: true,
    };
  }

  return {
    action: 'WRAP_UP_INTERVIEW',
    followUpType: 'NONE',
    spokenResponse:
      'Thank you so much for your thoughtful responses today. That concludes our interview questions. Have a wonderful rest of your day!',
    reasoning: 'Deterministic wrap-up: all stages and questions completed.',
    fallbackUsed: true,
  };
};

const DETERMINISTIC_COMMAND_INTENTS = new Set([
  'REQUEST_REPEAT',
  'REQUEST_PAUSE',
  'REQUEST_SKIP',
  'REQUEST_HINT',
  'REQUEST_CLARIFICATION',
  'REQUEST_END',
  'OFF_TOPIC',
]);

const withMemoryFields = (decision, agentDecision, { keep = true } = {}) => ({
  ...decision,
  candidateClaims: keep ? agentDecision?.candidateClaims || [] : [],
  topicsMentioned: keep ? agentDecision?.topicsMentioned || [] : [],
  observedSignals: keep ? agentDecision?.observedSignals || [] : [],
  answerUnderstanding: keep ? agentDecision?.answerUnderstanding || null : null,
  intent: agentDecision?.intent || null,
  difficultyAdjustment: agentDecision?.difficultyAdjustment || null,
  referencedClaimIds: agentDecision?.referencedClaimIds || [],
});

const resolveAdaptiveDecision = ({
  agentResult,
  session,
  blueprint,
  currentStage,
  currentQuestion,
  nextQuestionCandidate,
  nextStageCandidate,
  followUpPolicy,
  timeSnapshot,
  classification = null,
  previousFollowUps = [],
}) => {
  const fallbackArgs = {
    session,
    currentStage,
    currentQuestion,
    nextQuestionCandidate,
    nextStageCandidate,
    timeSnapshot,
    classification,
  };
  const agentDecision = agentResult?.ok ? agentResult.decision : null;

  // Hard time-budget override: session time expired -> always wrap up cleanly.
  if (timeSnapshot.timeMode === 'TIME_EXPIRED') {
    return {
      ...withMemoryFields(buildDeterministicFallbackDecision(fallbackArgs), agentDecision),
      policyValidated: true,
    };
  }

  // Explicit commands that did NOT come from the semantic planner are executed deterministically.
  const fromPlanner = classification?.source === 'SEMANTIC_PLANNER';
  if (classification && !fromPlanner && DETERMINISTIC_COMMAND_INTENTS.has(classification.intent)) {
    return {
      ...withMemoryFields(buildDeterministicFallbackDecision(fallbackArgs), agentDecision),
      policyValidated: true,
    };
  }

  // Context-free acknowledgements / bare negatives without planner understanding.
  if (
    classification &&
    !fromPlanner &&
    (classification.intent === 'ACKNOWLEDGEMENT' ||
      (classification.requiresClarification && classification.intent === 'UNCLEAR')) &&
    !agentDecision
  ) {
    return {
      ...withMemoryFields(buildDeterministicFallbackDecision(fallbackArgs), agentDecision, { keep: false }),
      policyValidated: true,
    };
  }

  if (agentDecision) {
    const allowedActions = computeAllowedActions({
      session,
      currentQuestion,
      nextQuestionCandidate,
      nextStageCandidate,
      followUpPolicy,
      timeSnapshot,
    });

    const validation = validateAdaptiveProposal({
      proposedDecision: agentDecision,
      session,
      blueprint,
      currentStage,
      currentQuestion,
      nextQuestionCandidate,
      nextStageCandidate,
      followUpPolicy,
      timeSnapshot,
      allowedActions,
      previousFollowUps,
    });

    if (validation.valid) {
      return {
        ...withMemoryFields(
          {
            action: agentDecision.action,
            followUpType: validation.normalizedFollowUpType,
            spokenResponse: agentDecision.spokenResponse,
            reasoning: agentDecision.reasoning,
            fallbackUsed: false,
            validationWarnings: validation.warnings,
          },
          agentDecision
        ),
        policyValidated: true,
      };
    }

    return {
      ...withMemoryFields(buildDeterministicFallbackDecision(fallbackArgs), agentDecision),
      policyValidated: true,
      validationWarnings: [...validation.warnings, `Rejected LLM action: ${validation.reason}`],
    };
  }

  return {
    ...withMemoryFields(buildDeterministicFallbackDecision(fallbackArgs), null, { keep: false }),
    policyValidated: true,
    validationWarnings: agentResult?.error ? [agentResult.error] : [],
  };
};

module.exports = {
  buildDeterministicFallbackDecision,
  resolveAdaptiveDecision,
  ensureQuestionSpoken,
  computeAllowedActions,
};
