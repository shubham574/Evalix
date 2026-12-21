const { InterviewBlueprint } = require('../../../interview-blueprint/models/interviewBlueprint.model');
const { toInternalOrchestratorBlueprint } = require('../../../interview-blueprint/serializers/blueprint.serializer');
const { CandidateJobAnalysis } = require('../../../candidate-intelligence/analysis/candidateJobAnalysis.model');
const { getEffectiveBlueprintForSession } = require('../../practice/focused-practice.service');
const { getCurrentStage, getNextStage } = require('../../runtime/stage-manager');
const {
  findQuestionById,
  getFollowUpPolicy,
  getQuestionCompetencyId,
} = require('../../runtime/question-manager');
const { getTimeSnapshot } = require('../../runtime/time-manager');
const candidateMemory = require('../../../candidate-memory');
const { buildCandidateContext } = require('../../context/candidate-context-builder');
const { computeAllowedActions } = require('../../adaptive/adaptive-engine');
const strategyEngine = require('../../../interview-strategy/strategy.service');
const InterviewTurn = require('../../turns/interviewTurn.model');
const env = require('../../../../config/env');

const competencyName = (blueprint, competencyId) => {
  const comp = (blueprint.competencies || []).find((c) => c.competencyId === competencyId);
  return comp?.name || competencyId || null;
};

const questionText = (q) => (q ? q.prompt || q.questionText || '' : '');

/**
 * Load everything M5 needs to reason about the current state of a session. Shared by the
 * Live token (context seeding) and Live tools (authoritative state for each action).
 */
const loadLiveState = async (session, now = new Date()) => {
  const blueprintDoc = await InterviewBlueprint.findById(session.blueprintId);
  if (!blueprintDoc) {
    const err = new Error('Interview blueprint not found');
    err.statusCode = 404;
    throw err;
  }
  const internalBlueprint = getEffectiveBlueprintForSession(session, toInternalOrchestratorBlueprint(blueprintDoc));
  const currentStage = getCurrentStage(session);
  const currentQuestion = findQuestionById(internalBlueprint, session.currentQuestionId);
  const nextStageCandidate = getNextStage(session)?.stage || null;
  const timeSnapshot = getTimeSnapshot(session, now);
  // Same Interview Strategy Engine as the text path: state from working memory (Redis when
  // current, Mongo otherwise), recovered from turns for sessions that predate it.
  const { memory } = await candidateMemory.getWorkingMemory(session);
  const strategyLoad = await strategyEngine.loadStrategyState({
    session,
    blueprint: internalBlueprint,
    memory,
    loadTurns: () => InterviewTurn.find({ sessionId: session._id }).sort({ turnNumber: 1 }).lean(),
  });
  const strategyTurn = strategyEngine.planTurn({
    session,
    blueprint: internalBlueprint,
    state: strategyLoad.state,
    timeSnapshot,
    currentQuestion,
    followUpPolicy: getFollowUpPolicy(internalBlueprint, currentQuestion?.questionId),
  });
  const nextQuestionCandidate = currentStage ? strategyTurn.nextQuestion : null;
  const followUpPolicy = strategyTurn.followUpPolicy;
  const allowedActions = computeAllowedActions({
    session,
    currentQuestion,
    nextQuestionCandidate,
    nextStageCandidate,
    followUpPolicy,
    timeSnapshot,
  });
  return {
    internalBlueprint,
    currentStage,
    currentQuestion,
    nextQuestionCandidate,
    nextStageCandidate,
    followUpPolicy,
    timeSnapshot,
    allowedActions,
    memory,
    strategyLoad,
    strategyTurn,
  };
};

/**
 * Candidate-safe description of a question. This is relayed to Gemini THROUGH the browser
 * (tool responses), so it must never include rubrics, expected evidence or misconceptions.
 */
const publicQuestionView = (blueprint, question, session) => {
  if (!question) return null;
  const stage = (session.stageProgress || []).find((s) => s.stageId === question.stageId);
  return {
    questionId: question.questionId,
    questionText: questionText(question),
    competency: competencyName(blueprint, getQuestionCompetencyId(question)),
    stage: stage?.title || question.stageId || null,
    questionType: question.questionType || null,
  };
};

/**
 * Minimal, bounded, PII-light context for the Live system instruction. It is locked into the
 * ephemeral token server-side and never sent to the browser.
 */
/**
 * Is the opening warm-up (introduction + small talk) still running? It ends when Shristi calls
 * begin_interview, and is force-ended once the candidate has answered a question, the plan has
 * moved past the first question, or the warm-up has used its turn budget (guardrail).
 */
const getWarmUpStatus = async (session) => {
  if (session.liveVoice?.warmUpCompletedAt) return { active: false, turns: 0 };
  if (session.practiceMode === 'GUIDED_PRACTICE' || Number(session.currentQuestionIndex || 0) > 0) {
    return { active: false, turns: 0 };
  }
  const [answered, turns] = await Promise.all([
    InterviewTurn.exists({ sessionId: session._id, speaker: 'CANDIDATE', questionId: { $ne: null } }),
    InterviewTurn.countDocuments({ sessionId: session._id, speaker: 'CANDIDATE', questionId: null }),
  ]);
  return { active: !answered && turns < env.GEMINI_LIVE_WARMUP_MAX_TURNS, turns };
};

const buildLiveContext = async (session, now = new Date()) => {
  const state = await loadLiveState(session, now);
  const warmUp = await getWarmUpStatus(session);
  const { internalBlueprint, currentStage, currentQuestion, followUpPolicy, timeSnapshot } = state;

  let analysisDoc = null;
  if (session.candidateAnalysisId) {
    analysisDoc = await CandidateJobAnalysis.findById(session.candidateAnalysisId).lean();
  }
  const cc = buildCandidateContext({ session, internalBlueprint, analysisDoc });
  // Shared working memory (Redis when current, MongoDB otherwise), loaded by loadLiveState.
  // On a reconnect this is how the restored Live session gets the same context as text.
  const { memory } = state;

  const rubric = currentQuestion
    ? (internalBlueprint.evaluationRubrics || []).find(
        (r) => r.rubricId === currentQuestion.evaluationRubricId || r.questionId === currentQuestion.questionId
      )
    : null;
  const expected = currentQuestion?.expectedEvidence?.length ? currentQuestion.expectedEvidence : rubric?.expectedEvidence || [];

  return {
    state,
    context: {
      sessionId: session.sessionId,
      candidate: {
        // Job titles, skills and project names only: no names, contact details or employers.
        relevantExperience: (cc.relevantExperience || []).slice(0, 3).map((e) => e.title).filter(Boolean),
        relevantSkills: (cc.verifiedSkills || []).slice(0, 12).map((s) => s.name),
        relevantProjects: (cc.verifiedProjects || []).slice(0, 3).map((p) => ({
          name: p.name,
          technologies: (p.technologies || []).slice(0, 6),
        })),
      },
      interview: {
        interviewType: session.interviewType,
        mode: session.practiceMode || 'REALISTIC_MOCK',
        targetRole: session.targetRole,
        seniorityLevel: session.seniorityLevel,
        warmUpPending: warmUp.active,
        totalDurationSeconds: timeSnapshot.totalDurationSeconds,
        remainingSeconds: timeSnapshot.remainingSessionSeconds,
        currentStage: currentStage ? { stageId: currentStage.stageId, title: currentStage.title || currentStage.stageName } : null,
        followUpsUsed: Number(session.currentFollowUpCount || 0),
        maxFollowUps: Number(followUpPolicy?.maxFollowUps ?? 0),
        currentQuestion: currentQuestion
          ? {
              questionId: currentQuestion.questionId,
              text: JSON.stringify({
                text: questionText(currentQuestion),
                competency: competencyName(internalBlueprint, getQuestionCompetencyId(currentQuestion)),
                // Server-side only (token constraints): helps targeted follow-ups.
                expectedConcepts: (expected || []).slice(0, 5),
              }),
            }
          : null,
      },
      memory: {
        conversationSummary: memory?.rollingSummary || '',
        recentlyDiscussedConcepts: (memory?.conceptsCovered || []).slice(-8).map((c) => c.concept),
        recentTurns: (memory?.recentTurnWindow || []).slice(-8).map((t) => ({
          speaker: t.speaker,
          text: t.textSnippet,
        })),
        // Bounded, evidence-backed summary from EARLIER interviews (CIM); null when disabled.
        candidateHistory: memory?.longTermContext || null,
        // Interview Strategy Engine brief (names and statuses only; no scores or weights).
        strategyBrief: state.strategyTurn?.brief || null,
      },
    },
  };
};

module.exports = {
  loadLiveState,
  buildLiveContext,
  getWarmUpStatus,
  publicQuestionView,
  questionText,
};
