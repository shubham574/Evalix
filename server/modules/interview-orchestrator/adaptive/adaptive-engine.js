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

const splitSentences = (text) =>
  String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

// Sentences that ask something without a question mark ("Walk me through ...").
const IMPERATIVE_ASK_REGEX =
  /^(walk me|tell me|talk me|explain|describe|share|give me|let'?s (talk|discuss|dive|look|move|go)|now,? (let'?s|tell|walk|explain)|so,? (tell|walk|explain|how|what|why)|how|what|why|when|where|which|can you|could you|would you|do you|have you)\b/i;

/**
 * Acknowledgement part of a planner response: its leading non-question sentences (max 2),
 * so a rejected/ repaired proposal still reacts to what the candidate actually said.
 */
const extractAcknowledgement = (spokenResponse) => {
  const out = [];
  for (const sentence of splitSentences(spokenResponse)) {
    if (sentence.endsWith('?') || IMPERATIVE_ASK_REGEX.test(sentence)) break;
    out.push(sentence);
    if (out.length === 2) break;
  }
  return out.join(' ');
};

/**
 * The question part of what the interviewer last said (e.g. the active follow-up), for
 * "repeat" / "clarify" requests. "...: <question>" prefixes from earlier repeats are removed.
 */
const lastQuestionFrom = (text) => {
  const sentences = splitSentences(text);
  const qs = [];
  for (let i = sentences.length - 1; i >= 0; i -= 1) {
    if (sentences[i].endsWith('?') || IMPERATIVE_ASK_REGEX.test(sentences[i])) qs.unshift(sentences[i]);
    else if (qs.length) break;
  }
  if (!qs.length) return '';
  const joined = qs.join(' ');
  const colon = joined.lastIndexOf(': ');
  return colon >= 0 && colon < joined.length - 10 ? joined.slice(colon + 2).trim() : joined;
};

/**
 * Text of the question the candidate is actually facing: the active prompt (which may be a
 * follow-up) when it belongs to the current question, otherwise the blueprint question.
 */
const activeQuestionText = (session, currentQuestion) => {
  const prompt = session?.activePrompt;
  if (prompt?.text && currentQuestion && prompt.questionId === currentQuestion.questionId) {
    const asked = lastQuestionFrom(prompt.text);
    if (asked) return asked;
  }
  return questionText(currentQuestion);
};

const tokenSet = (text) =>
  new Set(
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4)
  );

/**
 * Ensure the canonical next blueprint question is actually spoken. The planner may
 * personalise the wording; when the response does not recognisably contain the question,
 * its own question sentences are DROPPED and the canonical question appended — never both,
 * which previously made Shristi ask two versions of the same question back to back.
 */
const ensureQuestionSpoken = (spokenResponse, question) => {
  const spoken = String(spokenResponse || '').trim();
  const prompt = questionText(question).trim();
  if (!prompt) return spoken;
  if (!spoken) return prompt;

  const promptTokens = tokenSet(prompt);
  if (promptTokens.size === 0) return spoken;
  const spokenTokens = tokenSet(spoken);
  let overlap = 0;
  for (const w of promptTokens) if (spokenTokens.has(w)) overlap += 1;
  const ratio = overlap / promptTokens.size;
  if (ratio >= 0.5) return spoken;
  if (spoken.toLowerCase().includes(prompt.toLowerCase().slice(0, 30))) return spoken;
  // A close paraphrase that is itself phrased as the question is accepted as asked.
  if (ratio >= 0.3 && spoken.endsWith('?')) return spoken;
  const ack = extractAcknowledgement(spoken);
  return `${ack} ${prompt}`.trim();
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
  // What the candidate is actually facing (may be a follow-up), not just the core question.
  const currentText = activeQuestionText(session, currentQuestion);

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
      spokenResponse: currentText
        ? `I'm not sure how that relates to what I asked. Let's come back to it: ${target}`
        : 'I am not sure how that relates to our topic. Could you tell me more about how it connects to the interview?',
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
  focusConcept: keep ? agentDecision?.focusConcept || null : null,
  recommendedNextQuestionId: agentDecision?.recommendedNextQuestionId || null,
});

// Planner intents for which the candidate DID respond to the question, so advancing is fine.
const ANSWERED_INTENTS = new Set(['ANSWER', 'PARTIAL_ANSWER', 'DONT_KNOW', 'SKIP']);

// Rejections caused only by the chosen ACTION being illegal right now (not by the content).
const REPAIRABLE_REASONS = new Set([
  'Action not permitted in current state',
  'Follow-up limit reached',
  'Insufficient remaining time for follow-up',
  'Repeated follow-up',
  'No unasked questions remaining in current stage',
  'No remaining stages; must wrap up interview',
  // NOT 'Wrap-up not allowed while questions or stages remain': a premature wrap-up's text is
  // a goodbye, which must not be reused as an acknowledgement before the next question.
]);

/**
 * Turn a rejected-but-understood planner proposal into the nearest legal advancing action,
 * keeping the planner's acknowledgement. Returns null when no safe repair exists (non-answer
 * intents, leakage, terminal sessions...), in which case the deterministic fallback is used.
 */
const repairRejectedProposal = ({
  agentDecision,
  validation,
  allowedActions = [],
  nextQuestionCandidate,
  nextStageCandidate,
  session,
}) => {
  if (!agentDecision || !REPAIRABLE_REASONS.has(validation?.reason)) return null;
  if (agentDecision.action === 'WRAP_UP_INTERVIEW') return null;
  if (!ANSWERED_INTENTS.has(agentDecision.intent)) return null;

  const ack = extractAcknowledgement(agentDecision.spokenResponse) || pickAcknowledgement(session);
  if (/\b(rubric|expected evidence|score)\b/i.test(ack)) return null;

  if (nextQuestionCandidate && allowedActions.includes('MOVE_NEXT_QUESTION')) {
    return {
      action: 'MOVE_NEXT_QUESTION',
      spokenResponse: `${ack} ${questionText(nextQuestionCandidate)}`.trim(),
    };
  }
  if (nextStageCandidate && allowedActions.includes('ADVANCE_STAGE')) {
    const title = nextStageCandidate.title || nextStageCandidate.stageName || 'the next section';
    return { action: 'ADVANCE_STAGE', spokenResponse: `${ack} Let's move on to ${title}.`.trim() };
  }
  if (allowedActions.includes('WRAP_UP_INTERVIEW') && !nextQuestionCandidate && !nextStageCandidate) {
    return {
      action: 'WRAP_UP_INTERVIEW',
      spokenResponse: `${ack} That brings us to the end of the interview. Thank you for practising with me today.`.trim(),
    };
  }
  return null;
};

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

    // Repair before discarding: keep the planner's acknowledgement of the actual answer and
    // substitute a legal action, instead of a canned "Thanks, that is helpful" fallback that
    // ignores what the candidate said.
    const repaired = repairRejectedProposal({
      agentDecision,
      validation,
      allowedActions,
      nextQuestionCandidate,
      nextStageCandidate,
      session,
    });
    if (repaired) {
      const recheck = validateAdaptiveProposal({
        proposedDecision: { ...agentDecision, ...repaired, recommendedNextQuestionId: null, recommendedNextStageId: null },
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
      if (recheck.valid) {
        return {
          ...withMemoryFields(
            {
              ...repaired,
              followUpType: 'NONE',
              reasoning: `${agentDecision.reasoning || ''} [repaired: ${validation.reason}]`.trim(),
              fallbackUsed: false,
              repaired: true,
              validationWarnings: [...validation.warnings, `Repaired LLM action: ${validation.reason}`],
            },
            agentDecision
          ),
          policyValidated: true,
        };
      }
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
  repairRejectedProposal,
  extractAcknowledgement,
  lastQuestionFrom,
  activeQuestionText,
};
