/**
 * Complete-interview simulations for the Interview Strategy Engine. SYNTHETIC DATA ONLY.
 * Used by tests/strategy-engine.test.js (assertions) and scripts/benchmarks/strategy-benchmark.js
 * (report). Drives the REAL HTTP turn pipeline (auth, runtime, adaptive engine, probe
 * validator, memory, strategy) with a stub planner that answers like a candidate profile and
 * speaks like Shristi would (follow-ups when the strategy allows them, otherwise move on).
 * Speaking time is simulated by advancing the session's active time after each exchange, so
 * time pressure is real for the engine.
 */
const mongoose = require('mongoose');
const request = require('supertest');

const LEVEL = ['FOUNDATIONAL', 'BASIC', 'INTERMEDIATE', 'ADVANCED', 'EXPERT'];

/** 3 stages, 4 competencies, 12 questions with mixed priority / difficulty / length. */
const BLUEPRINT = {
  totalDurationSeconds: 1800,
  competencies: [
    { competencyId: 'comp_fund', name: 'JavaScript and Node.js fundamentals', priority: 'HIGH', requirementType: 'MUST_HAVE' },
    { competencyId: 'comp_api', name: 'REST API design and authentication', priority: 'HIGH', requirementType: 'MUST_HAVE' },
    { competencyId: 'comp_db', name: 'Database indexing and modelling', priority: 'MEDIUM', requirementType: 'PREFERRED' },
    { competencyId: 'comp_sd', name: 'System design and scalability', priority: 'HIGH', requirementType: 'MUST_HAVE' },
  ],
  stages: [
    { stageId: 'stg_fund', stageType: 'CORE_TECHNICAL', stageName: 'Fundamentals', durationSeconds: 480, order: 1 },
    { stageId: 'stg_prac', stageType: 'CORE_TECHNICAL', stageName: 'Practical experience', durationSeconds: 660, order: 2 },
    { stageId: 'stg_sd', stageType: 'SYSTEM_DESIGN', stageName: 'System design', durationSeconds: 660, order: 3 },
  ],
  questions: [
    ['q_f1', 'stg_fund', 'comp_fund', 'BASIC', 'HIGH', 90, 'Explain the Node.js event loop.'],
    ['q_f2', 'stg_fund', 'comp_fund', 'INTERMEDIATE', 'MEDIUM', 120, 'How do promises and async/await relate?'],
    ['q_f3', 'stg_fund', 'comp_fund', 'ADVANCED', 'MEDIUM', 150, 'How would you find a memory leak in a Node.js service?'],
    ['q_f4', 'stg_fund', 'comp_fund', 'FOUNDATIONAL', 'LOW', 60, 'What is the difference between let, const and var?'],
    ['q_a1', 'stg_prac', 'comp_api', 'INTERMEDIATE', 'HIGH', 150, 'How would you design authentication for a REST API?'],
    ['q_a2', 'stg_prac', 'comp_api', 'ADVANCED', 'HIGH', 180, 'How do you handle token revocation and refresh at scale?'],
    ['q_d1', 'stg_prac', 'comp_db', 'BASIC', 'MEDIUM', 90, 'When would you add an index to a collection?'],
    ['q_d2', 'stg_prac', 'comp_db', 'ADVANCED', 'MEDIUM', 180, 'How would you model a many-to-many relationship for a high-write workload?'],
    ['q_a3', 'stg_prac', 'comp_api', 'BASIC', 'LOW', 60, 'What HTTP status code do you return for a validation error?'],
    ['q_s1', 'stg_sd', 'comp_sd', 'INTERMEDIATE', 'HIGH', 240, 'Design a URL shortener.'],
    ['q_s2', 'stg_sd', 'comp_sd', 'EXPERT', 'HIGH', 300, 'Design a globally distributed rate limiter.'],
    ['q_s3', 'stg_sd', 'comp_sd', 'BASIC', 'LOW', 90, 'What is a load balancer for?'],
  ],
};

/** Quality a profile produces for (competency, question level). */
const PROFILES = {
  beginner: {
    label: 'Beginner: fundamentals, little practical experience',
    quality: (comp, level) => {
      if (comp === 'comp_sd') return level <= 2 ? 'ADEQUATE' : 'WEAK';
      if (comp === 'comp_fund') return level <= 2 ? 'STRONG' : level === 3 ? 'ADEQUATE' : 'WEAK';
      return level <= 2 ? 'ADEQUATE' : 'WEAK';
    },
    seniorityLevel: 'JUNIOR',
  },
  intermediate: {
    label: 'Intermediate: good implementation, gaps in system design',
    quality: (comp, level) => {
      if (comp === 'comp_sd') return level <= 3 ? 'ADEQUATE' : 'WEAK';
      return level <= 3 ? 'STRONG' : level === 4 ? 'ADEQUATE' : 'WEAK';
    },
    seniorityLevel: 'MID',
  },
  advanced: {
    label: 'Advanced: strong architecture and engineering experience',
    quality: (comp, level) => (level <= 4 ? 'STRONG' : 'ADEQUATE'),
    seniorityLevel: 'SENIOR',
  },
};

const seedSimulationBlueprint = async (userId, { seniorityLevel = 'MID', totalDurationSeconds = BLUEPRINT.totalDurationSeconds } = {}) => {
  const { CandidateProfile } = require('../../modules/candidate/candidateProfile.model');
  const { TargetJobProfile } = require('../../modules/job-profile/targetJobProfile.model');
  const { InterviewIntake } = require('../../modules/intake/interviewIntake.model');
  const { CandidateJobAnalysis } = require('../../modules/candidate-intelligence/analysis/candidateJobAnalysis.model');
  const { InterviewBlueprint } = require('../../modules/interview-blueprint/models/interviewBlueprint.model');
  let candidate = await CandidateProfile.findOne({ userId });
  if (!candidate) {
    candidate = await CandidateProfile.create({ userId, fullName: 'Synthetic Candidate', email: `${userId}@example.test`, currentJobTitle: 'Backend Engineer', totalExperienceMonths: 24, experienceLevel: 'MID' });
  }
  const job = await TargetJobProfile.create({ candidateProfileId: candidate._id, userId, targetRole: 'Backend Engineer', targetCompany: 'Example Co' });
  const intake = await InterviewIntake.create({
    userId, candidateProfileId: candidate._id, targetJobProfileId: job._id, resumeDocumentId: new mongoose.Types.ObjectId(),
    interviewPreferences: { interviewType: 'TECHNICAL', durationMinutes: Math.round(totalDurationSeconds / 60), difficulty: 'ADAPTIVE' },
    status: 'READY_FOR_ANALYSIS', submittedAt: new Date(),
  });
  const analysis = await CandidateJobAnalysis.create({
    intakeId: intake._id, candidateProfileId: candidate._id, userId, targetJobProfileId: job._id,
    resumeExtractionId: new mongoose.Types.ObjectId(), jobDescriptionExtractionId: new mongoose.Types.ObjectId(),
    analysisVersion: 1, analysisStatus: 'READY_FOR_INTERVIEW_PLANNING',
  });
  const questionPlan = BLUEPRINT.questions.map(([questionId, stageId, comp, difficulty, priority, secs, text], i) => ({
    questionId, stageId, competencyIds: [comp], difficulty, priority, expectedResponseSeconds: secs, thinkingAllowanceSeconds: 15,
    questionType: stageId === 'stg_sd' ? 'SYSTEM_DESIGN' : 'TECHNICAL_CONCEPT', questionCategory: 'CORE_TECHNICAL', consistencyClass: 'CORE_ASSESSMENT',
    questionText: text, purpose: `Assess ${comp}`, evaluationRubricId: `rub_${questionId}`, expectedEvidence: ['concrete explanation'],
    requirementIds: priority === 'HIGH' ? [`req_${comp}`] : [], order: i + 1,
    followUpPolicy: { enabled: true, maxFollowUps: 2, followUpBudgetSeconds: 90, allowedProbeTypes: ['CLARIFICATION', 'DEEP_DIVE'] },
  }));
  await InterviewBlueprint.create({
    intakeId: intake._id, candidateProfileId: candidate._id, candidateAnalysisId: analysis._id, userId,
    blueprintVersion: 1, status: 'READY', isLockedForSession: false, interviewType: 'TECHNICAL',
    targetRole: 'Backend Engineer', seniorityLevel, totalDurationSeconds,
    competencyPlan: BLUEPRINT.competencies, stages: BLUEPRINT.stages, questionPlan,
  });
  return intake._id;
};

const QUESTION_BY_ID = new Map(BLUEPRINT.questions.map((q) => [q[0], q]));

/**
 * Stub planner: reads the real prompt the runtime built (state, allowed actions, next
 * question, strategy brief) and answers like the profile, as Shristi's single call would.
 */
const createProfilePlanner = (profile, stats) => ({
  generateStructuredJson: async ({ userPrompt }) => {
    const qid = (userPrompt.match(/"questionId": "([^"]+)"/) || [])[1] || null;
    const q = QUESTION_BY_ID.get(qid);
    const allowed = [...userPrompt.matchAll(/"action": "([A-Z_]+)"/g)].map((m) => m[1]);
    const brief = (() => {
      const m = userPrompt.match(/INTERVIEW STRATEGY[\s\S]*?\n(\{.*\})\n/);
      try {
        return m ? JSON.parse(m[1]) : null;
      } catch {
        return null;
      }
    })();
    const followUps = Number((userPrompt.match(/"currentFollowUpCount": (\d+)/) || [])[1] || 0);
    if (brief) stats.briefs += 1;
    const level = q ? LEVEL.indexOf(q[3]) + 1 : 3;
    const quality = q ? PROFILES[profile].quality(q[2], level) : 'ADEQUATE';
    const covered = quality === 'WEAK' ? ['basic idea'] : ['core mechanism', `${q?.[2] || 'x'} detail ${level}`];
    const missing = quality === 'STRONG' ? [] : [`${q?.[2] || 'x'} edge case ${level}`];
    let action = 'MOVE_NEXT_QUESTION';
    // Shristi follows up on weak answers when the strategy still allows it.
    if (quality === 'WEAK' && allowed.includes('ASK_FOLLOW_UP') && followUps < 1 && (brief?.followUpsAllowedHere ?? 1) > 0) action = 'ASK_FOLLOW_UP';
    else if (!allowed.includes('MOVE_NEXT_QUESTION')) action = allowed.includes('ADVANCE_STAGE') ? 'ADVANCE_STAGE' : allowed.includes('WRAP_UP_INTERVIEW') ? 'WRAP_UP_INTERVIEW' : 'CLARIFY_OR_REPEAT';
    return {
      data: {
        intent: 'ANSWER',
        answerUnderstanding: { summary: `${quality} answer`, coveredConcepts: covered, missingConcepts: missing, incorrectConcepts: [], evidenceText: [], confidence: 0.85, answerQuality: quality },
        decision: {
          action,
          followUpType: action === 'ASK_FOLLOW_UP' ? 'CLARIFICATION' : 'NONE',
          reason: 'sim',
          referencedClaimIds: [],
          difficultyAdjustment: quality === 'STRONG' ? 'HARDER' : quality === 'WEAK' ? 'EASIER' : 'SAME',
          focusConcept: action === 'ASK_FOLLOW_UP' ? missing[0] || null : null,
        },
        spokenResponse: action === 'ASK_FOLLOW_UP' ? `Could you say more about ${missing[0] || 'that'}?` : 'Thanks.',
        memoryUpdates: { candidateClaims: [], topicsMentioned: [], observedSignals: [] },
      },
      provider: 'stub',
      model: 'stub',
    };
  },
});

/**
 * Run one complete interview. Returns metrics.
 * @param {{ app:object, profile:'beginner'|'intermediate'|'advanced', userId:string, totalDurationSeconds?:number, maxTurns?:number }} args
 */
const runSimulation = async ({ app, profile, userId, totalDurationSeconds = BLUEPRINT.totalDurationSeconds, maxTurns = 40 }) => {
  const controller = require('../../modules/interview-orchestrator/interview-orchestrator.controller');
  const { createInterviewRuntimeService } = require('../../modules/interview-orchestrator/runtime/interview-runtime.service');
  const InterviewSession = require('../../modules/interview-orchestrator/session/interviewSession.model');
  const InterviewTurn = require('../../modules/interview-orchestrator/turns/interviewTurn.model');
  const SessionMemory = require('../../modules/interview-orchestrator/memory/sessionMemory.model');
  const stats = { briefs: 0 };
  controller.setRuntimeService(
    createInterviewRuntimeService({
      llmProvider: createProfilePlanner(profile, stats),
      ttsProvider: { synthesize: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/mpeg', provider: 'stub' }) },
    })
  );
  const H = { 'x-test-user-id': userId, 'x-test-email': `${userId}@example.test` };
  const intakeId = await seedSimulationBlueprint(userId, { seniorityLevel: PROFILES[profile].seniorityLevel, totalDurationSeconds });
  const c = await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(H).send({});
  if (c.status !== 201) throw new Error(`create failed ${c.status} ${JSON.stringify(c.body)}`);
  const sid = c.body.data.sessionId;
  const st = await request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(H).send({ consentGranted: true });
  if (st.status !== 200) throw new Error(`start failed ${st.status}`);

  const difficultyTrace = [];
  let turns = 0;
  for (; turns < maxTurns; turns += 1) {
    const s = await InterviewSession.findOne({ sessionId: sid }).lean();
    if (s.status !== 'IN_PROGRESS') break;
    // Simulated speaking time for the answer just given (profile-independent: question length).
    const q = QUESTION_BY_ID.get(s.currentQuestionId);
    const secs = Math.round((q ? q[5] : 60) * (s.activePrompt?.isFollowUp ? 0.5 : 1) + 25);
    await InterviewSession.updateOne(
      { _id: s._id },
      { $inc: { activeDurationSeconds: secs, 'stageProgress.$[st].elapsedSeconds': secs } },
      { arrayFilters: [{ 'st.stageId': s.currentStageId }] }
    );
    const r = await request(app).post(`/api/v1/interview-sessions/${sid}/turns`).set(H).send({ idempotencyKey: `${sid}-${turns}`, transcriptText: 'Simulated candidate answer with enough detail.', transcriptStatus: 'FINAL' });
    if (r.status !== 200) throw new Error(`turn ${turns} failed ${r.status} ${JSON.stringify(r.body)}`);
    const mem = await SessionMemory.findOne({ sessionId: s._id }).lean();
    if (mem?.strategy) difficultyTrace.push(mem.strategy.difficulty.currentLevel);
  }

  const session = await InterviewSession.findOne({ sessionId: sid }).lean();
  const memory = await SessionMemory.findOne({ sessionId: session._id }).lean();
  const aiTurns = await InterviewTurn.find({ sessionId: session._id, speaker: 'AI' }).sort({ turnNumber: 1 }).lean();
  const coreAsked = aiTurns.filter((t) => ['CORE_QUESTION', 'OPENING'].includes(t.turnType) || (t.questionId && !['FOLLOW_UP', 'CLARIFICATION', 'CLOSING', 'TRANSITION'].includes(t.turnType))).map((t) => t.questionId).filter(Boolean);
  const asked = session.askedQuestionIds;
  const st8 = memory?.strategy || null;
  const byComp = {};
  for (const o of st8?.objectives || []) byComp[o.competencyId] = { status: o.status, coverage: o.coverage, answers: o.answerCount, level: o.difficultyLevel };
  return {
    profile,
    sessionId: sid,
    status: session.status,
    terminationReason: session.terminationReason,
    turns,
    asked,
    askedDifficulties: asked.map((id) => QUESTION_BY_ID.get(id)?.[3]),
    duplicates: asked.length - new Set(asked).size,
    duplicateCoreQuestionTurns: coreAsked.length - new Set(coreAsked).size,
    notAsked: BLUEPRINT.questions.map((q) => q[0]).filter((id) => !asked.includes(id)),
    followUps: aiTurns.filter((t) => t.turnType === 'FOLLOW_UP').length,
    reorderedDecisions: aiTurns.filter((t) => t.adaptiveDecision?.strategy?.reordered).length,
    timeUsedSeconds: session.activeDurationSeconds,
    totalDurationSeconds,
    competencies: byComp,
    difficultyTrace,
    dynamicFollowUps: (st8?.dynamicQuestions || []).length,
    checkpoints: (st8?.checkpoints || []).map((c) => c.type),
    plannerBriefs: stats.briefs,
    strategy: st8,
  };
};

module.exports = { runSimulation, seedSimulationBlueprint, createProfilePlanner, BLUEPRINT, PROFILES, QUESTION_BY_ID };
