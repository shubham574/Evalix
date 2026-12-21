const crypto = require('crypto');
const { applyStrategyEvent } = require('../../interview-strategy/strategy.service');
const { parseStrategyState } = require('../../interview-strategy/strategy-state.schema');
const SessionMemory = require('./sessionMemory.model');
const env = require('../../../config/env');

/**
 * Persistent conversational memory for the live interviewer (MongoDB is the source of truth).
 *
 * - Bounded recent-turn window + deterministic rolling summary: the full transcript is
 *   never sent to the LLM.
 * - Tracks candidate claims (with ids the planner can reference), skills discussed,
 *   concepts covered / missing / incorrect per question and competency, follow-ups already
 *   asked, answer insights and a performance trend used for adaptive difficulty.
 * - Updates are idempotent per turn key (appliedTurnKeys ledger) and run inside the same
 *   MongoDB transaction as the turn writes, so memory never diverges from the turn ledger.
 */

const MAX_RECENT_WINDOW = 8;
const MAX_SUMMARY_CHARS = 1500;
const MAX_KEY_CLAIMS = 25;
const MAX_CONCEPTS_COVERED = 60;
const MAX_CONCEPTS_MISSING = 40;
const MAX_CONCEPTS_INCORRECT = 20;
const MAX_FOLLOW_UPS = 30;
const MAX_INSIGHTS = 20;
const MAX_SKILLS = 40;
const MAX_APPLIED_KEYS = 200;
const CANDIDATE_SNIPPET_CHARS = 500;
const AI_SNIPPET_CHARS = 300;

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const normKey = (value) => clean(value, 200).toLowerCase();

const pushBounded = (array, item, max) => {
  array.push(item);
  if (array.length > max) array.splice(0, array.length - max);
};

/**
 * Build a compact, non-sensitive candidate background from verified context.
 * Never includes names, emails, phone numbers or document text.
 */
const buildCandidateSummary = ({ session, blueprint, candidateContext = null }) => {
  const role = blueprint?.targetRole || session?.targetRole || 'Software Engineer';
  const seniority = blueprint?.seniorityLevel || session?.seniorityLevel || '';
  const parts = [`Practising for ${role}${seniority ? ` (${seniority})` : ''}.`];
  if (candidateContext) {
    const skills = (candidateContext.verifiedSkills || []).slice(0, 10).map((s) => s.name).filter(Boolean);
    if (skills.length) parts.push(`Verified skills: ${skills.join(', ')}.`);
    const projects = (candidateContext.verifiedProjects || []).slice(0, 3).map((p) => {
      const tech = (p.technologies || []).slice(0, 4).join(', ');
      return tech ? `${p.name} (${tech})` : p.name;
    });
    if (projects.length) parts.push(`Projects: ${projects.join('; ')}.`);
    const exp = (candidateContext.relevantExperience || []).slice(0, 2).map((e) => e.title).filter(Boolean);
    if (exp.length) parts.push(`Experience: ${exp.join('; ')}.`);
  }
  return clean(parts.join(' '), 800);
};

const initializeSessionMemory = async (session, blueprint, dbSession = null, { candidateContext = null, longTermContext = null, strategy = null } = {}) => {
  const competencies = Array.isArray(blueprint.competencies) ? blueprint.competencies : [];
  const competencyCoverage = competencies.map((c) => ({
    competencyId: c.competencyId,
    competencyName: c.name || c.title || c.competencyId,
    questionsAsked: 0,
    followUpsAsked: 0,
    signalsObserved: [],
  }));

  const doc = {
    sessionId: session._id,
    snapshotVersion: 1,
    lastTurnNumber: 0,
    rollingSummary: `Interview started for ${blueprint.targetRole || session.targetRole} (${blueprint.seniorityLevel || session.seniorityLevel}).`,
    candidateSummary: buildCandidateSummary({ session, blueprint, candidateContext }),
    longTermContext: longTermContext || null,
    strategy: strategy || null,
    currentStageId: session.currentStageId || null,
    keyClaims: [],
    candidateTopicsMentioned: [],
    competencyCoverage,
    openFollowUpThreads: [],
    recentTurnWindow: [],
  };

  if (dbSession) {
    const created = await SessionMemory.create([doc], { session: dbSession });
    return created[0];
  }
  return SessionMemory.create(doc);
};

const getSessionMemory = async (sessionObjectId) => {
  return SessionMemory.findOne({ sessionId: sessionObjectId }).lean();
};

const competencyNameOf = (memory, competencyId) =>
  (memory.competencyCoverage || []).find((c) => c.competencyId === competencyId)?.competencyName ||
  competencyId ||
  'general';

/**
 * Deterministic rolling summary: per-competency digest of covered concepts and gaps,
 * plus the most recent answer insights. No LLM call required.
 */
const buildRollingSummary = (memory) => {
  const byCompetency = new Map();
  const ensure = (id) => {
    const key = id || 'general';
    if (!byCompetency.has(key)) byCompetency.set(key, { covered: [], missing: [] });
    return byCompetency.get(key);
  };
  for (const c of memory.conceptsCovered || []) {
    const entry = ensure(c.competencyId);
    if (!entry.covered.includes(c.concept)) entry.covered.push(c.concept);
  }
  for (const c of memory.conceptsMissing || []) {
    const entry = ensure(c.competencyId);
    if (!entry.missing.includes(c.concept) && !entry.covered.includes(c.concept)) entry.missing.push(c.concept);
  }

  const competencyLines = [];
  for (const [id, entry] of byCompetency.entries()) {
    const bits = [];
    if (entry.covered.length) bits.push(`covered ${entry.covered.slice(-6).join(', ')}`);
    if (entry.missing.length) bits.push(`gaps ${entry.missing.slice(-4).join(', ')}`);
    if (bits.length) competencyLines.push(`${competencyNameOf(memory, id)}: ${bits.join('; ')}.`);
  }

  const recentInsights = (memory.answerInsights || [])
    .slice(-3)
    .map((i) => i.summary)
    .filter(Boolean);
  const claims = (memory.keyClaims || []).slice(-4).map((c) => c.summary);
  const topics = (memory.candidateTopicsMentioned || []).slice(-8);

  const parts = [
    competencyLines.join(' '),
    recentInsights.length ? `Recent answers: ${recentInsights.join(' | ')}.` : '',
    claims.length ? `Candidate points: ${claims.join('; ')}.` : '',
    topics.length ? `Topics discussed: ${topics.join(', ')}.` : '',
  ].filter(Boolean);

  return clean(parts.join(' '), MAX_SUMMARY_CHARS);
};

/**
 * Apply one turn to a loaded SessionMemory document in place (no I/O).
 * Returns false when the turn key was already applied (idempotent no-op).
 *
 * @param {import('mongoose').Document} memory
 * @param {object} entry
 */
const applyTurnToMemory = (
  memory,
  {
    turnNumber,
    speaker,
    turnKey = null,
    questionId = null,
    competencyId = null,
    stageId = null,
    spokenText = '',
    isFollowUp = false,
    isCoreQuestion = false,
    followUpType = 'NONE',
    extractedClaims = [],
    topicsMentioned = [],
    observedSignals = [],
    intent = null,
    answerUnderstanding = null,
    difficultyAdjustment = null,
    strategyEvent = null,
  }
) => {
  const key = turnKey || `${speaker}:${turnNumber}`;
  if ((memory.appliedTurnKeys || []).includes(key)) {
    return false; // already applied — idempotent no-op
  }

  const snippet = clean(spokenText, speaker === 'CANDIDATE' ? CANDIDATE_SNIPPET_CHARS : AI_SNIPPET_CHARS);
  if (snippet) {
    pushBounded(memory.recentTurnWindow, { turnNumber, speaker, questionId, textSnippet: snippet }, MAX_RECENT_WINDOW);
  }

  if (stageId) memory.currentStageId = stageId;

  // Candidate claims (planner-extracted), each with a referencable id
  for (const claim of extractedClaims || []) {
    const summary = clean(claim?.summary || claim, 240);
    if (!summary) continue;
    const duplicate = (memory.keyClaims || []).some((c) => normKey(c.summary) === normKey(summary));
    if (duplicate) continue;
    const technologies = Array.isArray(claim?.technologies)
      ? claim.technologies.slice(0, 8).map((t) => clean(t, 50)).filter(Boolean)
      : [];
    pushBounded(
      memory.keyClaims,
      {
        claimId: `clm_${crypto.randomBytes(4).toString('hex')}`,
        turnNumber,
        questionId,
        competencyId,
        summary,
        technologies,
        verifiedByFollowUp: Boolean(isFollowUp),
      },
      MAX_KEY_CLAIMS
    );
    if (technologies.length) {
      const skills = new Set(memory.skillsDiscussed || []);
      technologies.forEach((t) => skills.add(t));
      memory.skillsDiscussed = Array.from(skills).slice(-MAX_SKILLS);
    }
  }

  const existingTopics = new Set(memory.candidateTopicsMentioned || []);
  for (const topic of topicsMentioned || []) {
    const t = clean(topic, 60);
    if (t) existingTopics.add(t);
  }
  memory.candidateTopicsMentioned = Array.from(existingTopics).slice(-40);

  // Semantic answer understanding from the planner
  if (speaker === 'CANDIDATE' && answerUnderstanding) {
    const covered = answerUnderstanding.coveredConcepts || [];
    const missing = answerUnderstanding.missingConcepts || [];
    const incorrect = answerUnderstanding.incorrectConcepts || [];
    const has = (list, concept) =>
      list.some((c) => c.questionId === questionId && normKey(c.concept) === normKey(concept));

    for (const concept of covered) {
      const value = clean(concept, 120);
      if (!value || has(memory.conceptsCovered, value)) continue;
      pushBounded(memory.conceptsCovered, { questionId, competencyId, concept: value, turnNumber }, MAX_CONCEPTS_COVERED);
      // A concept covered later resolves an earlier gap for the same question.
      memory.conceptsMissing = (memory.conceptsMissing || []).filter(
        (c) => !(c.questionId === questionId && normKey(c.concept) === normKey(value))
      );
    }
    for (const concept of missing) {
      const value = clean(concept, 120);
      if (!value || has(memory.conceptsMissing, value) || has(memory.conceptsCovered, value)) continue;
      pushBounded(memory.conceptsMissing, { questionId, competencyId, concept: value, turnNumber }, MAX_CONCEPTS_MISSING);
    }
    for (const concept of incorrect) {
      const value = clean(concept, 160);
      if (!value || has(memory.conceptsIncorrect, value)) continue;
      pushBounded(memory.conceptsIncorrect, { questionId, competencyId, concept: value, turnNumber }, MAX_CONCEPTS_INCORRECT);
    }

    if (answerUnderstanding.summary || intent) {
      pushBounded(
        memory.answerInsights,
        {
          turnNumber,
          questionId,
          competencyId,
          intent,
          summary: clean(answerUnderstanding.summary, 240),
          answerQuality: answerUnderstanding.answerQuality || null,
          confidence: typeof answerUnderstanding.confidence === 'number' ? answerUnderstanding.confidence : null,
        },
        MAX_INSIGHTS
      );
    }

    const trend = memory.performanceTrend || {};
    if (['ANSWER', 'PARTIAL_ANSWER', 'DONT_KNOW'].includes(intent)) {
      if (answerUnderstanding.answerQuality === 'STRONG') trend.strongAnswers = (trend.strongAnswers || 0) + 1;
      else if (answerUnderstanding.answerQuality === 'ADEQUATE') trend.adequateAnswers = (trend.adequateAnswers || 0) + 1;
      else if (['WEAK', 'NONE'].includes(answerUnderstanding.answerQuality)) trend.weakAnswers = (trend.weakAnswers || 0) + 1;
    }
    if (difficultyAdjustment && ['EASIER', 'SAME', 'HARDER'].includes(difficultyAdjustment)) {
      trend.currentDifficulty = difficultyAdjustment;
    }
    memory.performanceTrend = trend;
    memory.markModified('performanceTrend');
  }

  if (speaker === 'AI' && isFollowUp && snippet) {
    pushBounded(memory.askedFollowUps, { questionId, turnNumber, followUpType: followUpType || 'NONE', text: snippet }, MAX_FOLLOW_UPS);
  }

  if (competencyId) {
    let comp = memory.competencyCoverage.find((c) => c.competencyId === competencyId);
    if (!comp) {
      memory.competencyCoverage.push({
        competencyId,
        competencyName: competencyId,
        questionsAsked: 0,
        followUpsAsked: 0,
        signalsObserved: [],
      });
      comp = memory.competencyCoverage[memory.competencyCoverage.length - 1];
    }
    if (isCoreQuestion) comp.questionsAsked += 1;
    if (isFollowUp) comp.followUpsAsked += 1;
    if (Array.isArray(observedSignals) && observedSignals.length > 0) {
      const sigSet = new Set(comp.signalsObserved || []);
      for (const s of observedSignals) {
        const sig = clean(s, 100);
        if (sig) sigSet.add(sig);
      }
      comp.signalsObserved = Array.from(sigSet).slice(-15);
    }
  }

  memory.lastTurnNumber = Math.max(memory.lastTurnNumber || 0, turnNumber);
  const snapshotInterval = Math.max(1, env.INTERVIEW_ORCHESTRATOR_MEMORY_SNAPSHOT_INTERVAL);
  if (turnNumber % snapshotInterval === 0 || speaker === 'CANDIDATE') {
    const nextSummary = buildRollingSummary(memory);
    if (nextSummary) memory.rollingSummary = nextSummary;
    memory.snapshotVersion = (memory.snapshotVersion || 1) + 1;
  }

  // Interview strategy: applied under the same idempotency guard and in the same save.
  if (strategyEvent && memory.strategy) {
    const before = memory.strategy;
    const after = applyStrategyEvent(before, { ...strategyEvent, turnNumber: strategyEvent.turnNumber ?? turnNumber });
    if (after !== before) {
      memory.strategy = after;
      memory.markModified('strategy');
    }
  }

  pushBounded(memory.appliedTurnKeys, key, MAX_APPLIED_KEYS);
  return true;
};

/**
 * Apply several turns (e.g. the candidate answer and the AI reply of one exchange) with ONE
 * read and ONE save. Each entry stays individually idempotent via its turn key.
 * @param {import('mongoose').Types.ObjectId} sessionObjectId
 * @param {object[]} entries  see applyTurnToMemory
 * @param {import('mongoose').ClientSession|null} dbSession
 */
const updateSessionMemoryAfterTurns = async (sessionObjectId, entries, dbSession = null, { strategyInit = null } = {}) => {
  const memory = await SessionMemory.findOne({ sessionId: sessionObjectId }).session(dbSession || null);
  if (!memory) return null;
  let changed = false;
  // A recovered/initialised strategy (session predating the engine) is persisted with the turn.
  if (strategyInit && !parseStrategyState(memory.strategy)) {
    memory.strategy = strategyInit;
    memory.markModified('strategy');
    changed = true;
  }
  for (const entry of entries || []) {
    if (applyTurnToMemory(memory, entry)) changed = true;
  }
  if (changed) await memory.save(dbSession ? { session: dbSession } : undefined);
  return memory.toObject();
};

/** Apply one turn to memory. Idempotent per `turnKey` (defaults to `${speaker}:${turnNumber}`). */
const updateSessionMemoryAfterTurn = (sessionObjectId, entry, dbSession = null, opts = {}) =>
  updateSessionMemoryAfterTurns(sessionObjectId, [entry], dbSession, opts);

/**
 * Compact, bounded memory view for the turn-planner prompt.
 * @param {object} memory
 * @param {{ currentQuestionId?: string, currentCompetencyId?: string }} [focus]
 */
const formatMemoryForPrompt = (memory, { currentQuestionId = null, currentCompetencyId = null } = {}) => {
  if (!memory) return { rollingSummary: '', keyClaims: [], recentTurns: [] };
  const forQuestion = (list) => (list || []).filter((c) => currentQuestionId && c.questionId === currentQuestionId);
  const forCompetency = (list) =>
    (list || []).filter((c) => currentCompetencyId && c.competencyId === currentCompetencyId);

  return {
    candidateSummary: memory.candidateSummary || '',
    rollingSummary: memory.rollingSummary || '',
    keyClaims: (memory.keyClaims || []).slice(-8).map((c) => ({
      claimId: c.claimId,
      turnNumber: c.turnNumber,
      questionId: c.questionId,
      summary: c.summary,
      technologies: c.technologies,
    })),
    skillsDiscussed: (memory.skillsDiscussed || []).slice(-15),
    topicsMentioned: (memory.candidateTopicsMentioned || []).slice(-12),
    currentQuestion: {
      conceptsAlreadyCovered: forQuestion(memory.conceptsCovered).map((c) => c.concept).slice(-10),
      conceptsStillMissing: forQuestion(memory.conceptsMissing).map((c) => c.concept).slice(-8),
      incorrectStatements: forQuestion(memory.conceptsIncorrect).map((c) => c.concept).slice(-5),
      followUpsAlreadyAsked: forQuestion(memory.askedFollowUps).map((f) => f.text).slice(-4),
    },
    currentCompetency: {
      conceptsCoveredEarlier: forCompetency(memory.conceptsCovered)
        .filter((c) => c.questionId !== currentQuestionId)
        .map((c) => c.concept)
        .slice(-8),
    },
    performanceTrend: {
      strongAnswers: memory.performanceTrend?.strongAnswers || 0,
      adequateAnswers: memory.performanceTrend?.adequateAnswers || 0,
      weakAnswers: memory.performanceTrend?.weakAnswers || 0,
      currentDifficulty: memory.performanceTrend?.currentDifficulty || 'SAME',
    },
    recentTurns: (memory.recentTurnWindow || []).slice(-MAX_RECENT_WINDOW).map((t) => ({
      turnNumber: t.turnNumber,
      speaker: t.speaker,
      questionId: t.questionId,
      text: t.textSnippet,
    })),
  };
};

module.exports = {
  MAX_RECENT_WINDOW,
  buildCandidateSummary,
  buildRollingSummary,
  initializeSessionMemory,
  getSessionMemory,
  updateSessionMemoryAfterTurn,
  updateSessionMemoryAfterTurns,
  formatMemoryForPrompt,
};
