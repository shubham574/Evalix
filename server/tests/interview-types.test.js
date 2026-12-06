const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';

const app = require('../app');
const {
  INTERVIEW_TYPES,
  INTERVIEW_TYPE_VALUES,
  normalizeInterviewType,
  interviewTypeSchema,
  requireCanonicalInterviewType,
} = require('../modules/common/domain/interview-types');
const { CandidateProfile } = require('../modules/candidate/candidateProfile.model');
const { InterviewIntake } = require('../modules/intake/interviewIntake.model');
const { DocumentExtraction } = require('../modules/document-intelligence/extraction/documentExtraction.model');
const { IntakeIntelligenceRun } = require('../modules/document-intelligence/extraction/intakeIntelligenceRun.model');
const { CandidateJobAnalysis } = require('../modules/candidate-intelligence/analysis/candidateJobAnalysis.model');
const { CandidateRequirementAssessment } = require('../modules/candidate-intelligence/analysis/candidateRequirementAssessment.model');
const { InterviewBlueprint } = require('../modules/interview-blueprint/models/interviewBlueprint.model');
const InterviewSession = require('../modules/interview-orchestrator/session/interviewSession.model');
const blueprintJobRepo = require('../modules/interview-blueprint/jobs/blueprint-job.repository');
const { processBlueprintJob } = require('../modules/interview-blueprint/planner/blueprint-orchestrator');
const { buildCompetencyPlan } = require('../modules/interview-blueprint/planner/competency-planner');
const { planStages } = require('../modules/interview-blueprint/planner/stage-planner');
const { generateQuestionsForBlueprint } = require('../modules/interview-blueprint/question-engine/question-generator');
const { generateRubricsForQuestions } = require('../modules/interview-blueprint/assessment/rubric-generator');
const { validateBlueprint } = require('../modules/interview-blueprint/validation/blueprint.validator');
const { toInternalOrchestratorBlueprint } = require('../modules/interview-blueprint/serializers/blueprint.serializer');
const { getRelevantContextForQuestion } = require('../modules/interview-orchestrator/context/candidate-context-builder');
const {
  createInterviewRuntimeService,
  computeBlueprintChecksum,
} = require('../modules/interview-orchestrator/runtime/interview-runtime.service');
const { setRuntimeService } = require('../modules/interview-orchestrator/interview-orchestrator.controller');
const { migrateInterviewTypes } = require('../database/migrations/008_canonical_interview_types');

const USER = { 'x-test-user-id': 'user_types_a', 'x-test-email': 'types@evalix.dev' };

const OFFLINE_LLM = {
  generateStructuredJson: async () => {
    throw Object.assign(new Error('offline'), { category: 'TRANSIENT' });
  },
  generateText: async () => {
    throw Object.assign(new Error('offline'), { category: 'TRANSIENT' });
  },
};

// Question-wording LLM stub: returns no proposals, so deterministic fallback wording is used.
const NO_PROPOSAL_LLM = {
  generateStructuredJson: async () => ({
    provider: 'fake',
    model: 'fake',
    usage: { totalTokens: 1 },
    data: { schemaVersion: '1.0', questions: [] },
  }),
};

const REQUIREMENTS = [
  { requirementId: 'REQ_NODE', normalizedName: 'Node.js', category: 'TECHNICAL', requirementType: 'MUST_HAVE' },
  { requirementId: 'REQ_PG', normalizedName: 'PostgreSQL', category: 'TECHNICAL', requirementType: 'MUST_HAVE' },
  { requirementId: 'REQ_DIST', normalizedName: 'Distributed Systems', category: 'TECHNICAL', requirementType: 'PREFERRED' },
  { requirementId: 'REQ_OWN', normalizedName: 'Ownership', category: 'BEHAVIOURAL', requirementType: 'MUST_HAVE' },
];

const planDeterministically = async ({ interviewType, durationMinutes = 45, targetRole = 'Backend Engineer' }) => {
  const cp = buildCompetencyPlan({ requirements: REQUIREMENTS, assessments: [], durationMinutes, interviewType });
  const sp = planStages({ targetRole, interviewType, durationMinutes, competencies: cp.competencies });
  const q = await generateQuestionsForBlueprint({
    competencies: cp.competencies,
    stages: sp.stages,
    reviewedFacts: [],
    targetRole,
    interviewType,
    requirementNames: REQUIREMENTS.map((r) => r.normalizedName),
    llmProvider: NO_PROPOSAL_LLM,
  });
  const rubrics = generateRubricsForQuestions({ questions: q.questions, competencies: cp.competencies });
  const validation = validateBlueprint({
    totalDurationSeconds: sp.totalDurationSeconds,
    stages: sp.stages,
    competencyPlan: cp.competencies,
    excludedRequirements: cp.excludedRequirements,
    questions: q.questions,
    evaluationRubrics: rubrics,
    reviewedFacts: [],
    jobRequirements: REQUIREMENTS,
  });
  return { cp, sp, q, rubrics, validation };
};

describe('Canonical interview types: unit', () => {
  const TABLE = [
    ['TECHNICAL', 'TECHNICAL'],
    ['BEHAVIORAL', 'BEHAVIORAL'],
    ['BEHAVIOURAL', 'BEHAVIORAL'],
    ['SYSTEM_DESIGN', 'SYSTEM_DESIGN'],
    ['MIXED', 'MIXED'],
    ['ROLE_SPECIFIC', 'ROLE_SPECIFIC'],
  ];

  it('normalises explicit aliases and accepts every canonical value', () => {
    for (const [input, expected] of TABLE) {
      assert.strictEqual(interviewTypeSchema.parse(input), expected, input);
      assert.strictEqual(requireCanonicalInterviewType(input), expected, input);
    }
    assert.deepStrictEqual([...INTERVIEW_TYPE_VALUES].sort(), Object.values(INTERVIEW_TYPES).sort());
  });

  it('rejects unknown values without silently converting them', () => {
    for (const bad of ['INVALID_TYPE', 'technical', 'Behavioral', 'SYSTEMDESIGN', '']) {
      assert.strictEqual(interviewTypeSchema.safeParse(bad).success, false, `schema accepted '${bad}'`);
    }
    assert.strictEqual(normalizeInterviewType('INVALID_TYPE'), 'INVALID_TYPE');
    assert.throws(() => requireCanonicalInterviewType('INVALID_TYPE'), (err) => err.code === 'INVALID_INTERVIEW_TYPE' && err.statusCode === 400);
  });

  it('Mongoose models normalise legacy writes and reject unknown types', async () => {
    const bp = new InterviewBlueprint({ interviewType: 'BEHAVIOURAL' });
    assert.strictEqual(bp.interviewType, 'BEHAVIORAL');
    const badBp = new InterviewBlueprint({ interviewType: 'INVALID_TYPE' });
    const err = badBp.validateSync();
    assert.ok(err?.errors?.interviewType, 'invalid blueprint interviewType must fail validation');

    const intake = new InterviewIntake({ interviewPreferences: { interviewType: 'BEHAVIOURAL' } });
    assert.strictEqual(intake.interviewPreferences.interviewType, 'BEHAVIORAL');
    const badIntake = new InterviewIntake({ interviewPreferences: { interviewType: 'NOPE' } });
    assert.ok(badIntake.validateSync()?.errors?.['interviewPreferences.interviewType']);

    const session = new InterviewSession({ interviewType: 'BEHAVIOURAL' });
    assert.strictEqual(session.interviewType, 'BEHAVIORAL');
  });

  it('every interview type yields a valid deterministic plan at every supported duration', async () => {
    for (const interviewType of INTERVIEW_TYPE_VALUES) {
      for (const durationMinutes of [15, 30, 45, 60, 120]) {
        const { validation, q } = await planDeterministically({ interviewType, durationMinutes });
        assert.ok(validation.isValid, `${interviewType}/${durationMinutes}m invalid: ${validation.errors.join(' | ')}`);
        assert.ok(q.questions.length > 0, `${interviewType}/${durationMinutes}m produced no questions`);
      }
    }
  });

  it('SYSTEM_DESIGN uses the dedicated design template, not ordinary technical questions', async () => {
    const { cp, sp, q, rubrics } = await planDeterministically({ interviewType: 'SYSTEM_DESIGN', durationMinutes: 45 });

    const stageTypes = sp.stages.map((s) => s.stageType);
    for (const t of ['SYSTEM_DESIGN_REQUIREMENTS', 'SYSTEM_DESIGN_ARCHITECTURE', 'SYSTEM_DESIGN_SCALING']) {
      assert.ok(stageTypes.includes(t), `missing stage ${t}`);
    }
    assert.ok(!stageTypes.includes('TECHNICAL_ASSESSMENT'));
    assert.ok(!stageTypes.includes('BEHAVIOURAL_ASSESSMENT'));
    assert.match(sp.templateId, /^SYSTEM_DESIGN_V/);

    const design = q.questions.filter((x) => x.questionType === 'SYSTEM_DESIGN');
    const areas = design.map((x) => x.designArea);
    assert.deepStrictEqual(areas, [
      'REQUIREMENTS_GATHERING',
      'CAPACITY_ESTIMATION',
      'HIGH_LEVEL_ARCHITECTURE',
      'API_DESIGN',
      'DATA_MODEL',
      'SCALABILITY',
      'RELIABILITY',
      'BOTTLENECK_ANALYSIS',
      'TRADE_OFFS',
    ]);
    assert.ok(!q.questions.some((x) => ['TECHNICAL_CONCEPT', 'BEHAVIOURAL', 'PRACTICAL_TASK'].includes(x.questionType)));
    // One coherent design problem across all phases
    assert.strictEqual(new Set(design.map((x) => x.designProblemId)).size, 1);
    // Every design question sits in a design stage and maps to a design competency
    const designCompIds = new Set(cp.competencies.filter((c) => c.category === 'SYSTEM_DESIGN').map((c) => c.competencyId));
    for (const dq of design) {
      assert.match(dq.stageId, /^STAGE_SYSTEM_DESIGN_/);
      assert.ok(designCompIds.has(dq.competencyIds[0]));
    }
    // Rubrics carry design-area language and misconceptions
    const capacityQ = design.find((x) => x.designArea === 'CAPACITY_ESTIMATION');
    const capacityRubric = rubrics.find((r) => r.questionId === capacityQ.questionId);
    assert.match(capacityRubric.ratingDescriptors[2].descriptor, /capacity estimation/i);
    assert.ok(capacityRubric.criticalMisconceptions.some((m) => /orders of magnitude/i.test(m)));
    assert.match(capacityRubric.evaluationNotes, /no single correct architecture/i);
    // Behavioural requirement is honestly reported as excluded, not silently dropped
    assert.ok(cp.excludedRequirements.some((e) => e.sourceRequirementIds.includes('REQ_OWN')));
  });

  it('SYSTEM_DESIGN wording is template-locked and never sent to the wording LLM', async () => {
    const prompts = [];
    const capturing = {
      generateStructuredJson: async ({ userPrompt }) => {
        prompts.push(userPrompt);
        return { data: { schemaVersion: '1.0', questions: [{ questionKey: 'Q_002', questionText: 'Explain closures in JavaScript in detail please.', purpose: 'hijack attempt' }] } };
      },
    };
    const cp = buildCompetencyPlan({ requirements: REQUIREMENTS, durationMinutes: 45, interviewType: 'SYSTEM_DESIGN' });
    const sp = planStages({ targetRole: 'Backend Engineer', interviewType: 'SYSTEM_DESIGN', durationMinutes: 45, competencies: cp.competencies });
    const q = await generateQuestionsForBlueprint({ competencies: cp.competencies, stages: sp.stages, interviewType: 'SYSTEM_DESIGN', llmProvider: capturing });
    assert.strictEqual(prompts.length, 1, 'only the project walkthrough slot should reach the wording LLM');
    for (const p of prompts) {
      assert.ok(!p.includes('"questionType":"SYSTEM_DESIGN"'), 'design slots must not be sent for rewording');
      assert.ok(p.includes('"questionType":"PROJECT_DEEP_DIVE"'));
    }
    for (const dq of q.questions.filter((x) => x.questionType === 'SYSTEM_DESIGN')) {
      assert.ok(!/closures/i.test(dq.questionText));
    }
  });

  it('short SYSTEM_DESIGN interviews fold lower-priority areas instead of dropping them', async () => {
    const { q } = await planDeterministically({ interviewType: 'SYSTEM_DESIGN', durationMinutes: 15 });
    const design = q.questions.filter((x) => x.questionType === 'SYSTEM_DESIGN');
    const covered = new Set(design.flatMap((x) => [x.designArea, ...(x.foldedDesignAreas || [])]));
    assert.strictEqual(covered.size, 9, `covered only ${[...covered].join(', ')}`);
  });

  it('BEHAVIORAL and TECHNICAL interview types filter requirement categories correctly', async () => {
    const behavioral = buildCompetencyPlan({ requirements: REQUIREMENTS, interviewType: 'BEHAVIORAL' });
    assert.ok(behavioral.competencies.every((c) => c.category !== 'TECHNICAL'));
    const technical = buildCompetencyPlan({ requirements: REQUIREMENTS, interviewType: 'TECHNICAL' });
    assert.ok(technical.competencies.every((c) => c.category !== 'BEHAVIOURAL'));
    const bStages = planStages({ targetRole: 'Backend Engineer', interviewType: 'BEHAVIORAL', competencies: behavioral.competencies });
    assert.ok(bStages.stages.some((s) => s.stageType === 'BEHAVIOURAL_ASSESSMENT'));
  });

  it('M5 interviewer context treats system design stages as design, not behavioural', () => {
    const ctx = getRelevantContextForQuestion(
      { targetRole: 'Backend Engineer', verifiedSkills: [{ name: 'Node.js' }], jobRequirements: [], relevantExperience: [], verifiedProjects: [] },
      { questionType: 'SYSTEM_DESIGN', designArea: 'API_DESIGN' },
      { stageType: 'SYSTEM_DESIGN_ARCHITECTURE' }
    );
    assert.strictEqual(ctx.contextType, 'SYSTEM_DESIGN');
    assert.strictEqual(ctx.designArea, 'API_DESIGN');
  });
});

describe('Canonical interview types: API, persistence and end-to-end workflow', () => {
  let replSet;

  before(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
    setRuntimeService(createInterviewRuntimeService({ llmProvider: OFFLINE_LLM }));
  });

  after(async () => {
    setRuntimeService(null);
    await mongoose.disconnect();
    if (replSet) await replSet.stop();
  });

  beforeEach(async () => {
    await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
    await request(app).post('/api/v1/candidates/profile').set(USER).send({
      fullName: 'Types Student',
      email: 'types@evalix.dev',
      totalExperienceMonths: 18,
      experienceLevel: 'JUNIOR',
    });
  });

  const createIntake = (interviewType) =>
    request(app)
      .post('/api/v1/interview-intakes')
      .set(USER)
      .send({
        targetJob: { role: 'Backend Engineer', jobDescription: 'Build scalable Node.js services on PostgreSQL.' },
        interviewPreferences: { interviewType, durationMinutes: 45 },
      });

  /**
   * Stand in for M2 extraction + M3 analysis outputs (neither module reads interviewType),
   * then run the real M3 review completion, M4 generation/worker and M5 session APIs.
   */
  const seedModule2And3 = async (intakeId) => {
    const intake = await InterviewIntake.findById(intakeId);
    intake.status = 'READY_FOR_ANALYSIS';
    intake.resumeDocumentId = intake.resumeDocumentId || new mongoose.Types.ObjectId();
    await intake.save();
    const common = { candidateProfileId: intake.candidateProfileId, userId: intake.userId, extractionStatus: 'COMPLETED' };
    const resumeExt = await DocumentExtraction.create({ ...common, documentId: String(intake.resumeDocumentId), documentChecksum: `r_${intakeId}`, documentType: 'RESUME' });
    const jdExt = await DocumentExtraction.create({ ...common, documentId: `JD_${intakeId}`, documentChecksum: `j_${intakeId}`, documentType: 'JOB_DESCRIPTION' });
    await IntakeIntelligenceRun.create({
      intakeId: intake._id,
      candidateProfileId: intake.candidateProfileId,
      userId: intake.userId,
      resumeDocumentId: intake.resumeDocumentId,
      resumeChecksum: `r_${intakeId}`,
      jobDescriptionSourceKey: `JD_${intakeId}`,
      resumeExtractionId: resumeExt._id,
      jobDescriptionExtractionId: jdExt._id,
      status: 'COMPLETED',
    });
    const facts = [{ factId: 'FACT_PROJ', factType: 'PROJECT', value: 'Order Service', sourceType: 'RESUME_EXTRACTED', evidenceIds: ['EVD_1'] }];
    const analysis = await CandidateJobAnalysis.create({
      intakeId: intake._id,
      candidateProfileId: intake.candidateProfileId,
      userId: intake.userId,
      targetJobProfileId: intake.targetJobProfileId,
      resumeExtractionId: resumeExt._id,
      jobDescriptionExtractionId: jdExt._id,
      analysisVersion: 1,
      analysisStatus: 'AWAITING_CANDIDATE_REVIEW',
      candidateProfileSnapshot: { facts },
      jobRequirementSnapshot: { jobTitle: 'Backend Engineer', seniorityLevel: 'MID', requirements: REQUIREMENTS },
    });
    await CandidateRequirementAssessment.create(
      REQUIREMENTS.map((r) => ({
        analysisId: analysis._id,
        intakeId: intake._id,
        userId: intake.userId,
        requirementId: r.requirementId,
        requirementName: r.normalizedName,
        requirementCategory: r.category,
        requirementType: r.requirementType,
        assessment: 'SUPPORTED_DIRECTLY',
        explanation: 'Seeded.',
      }))
    );
  };

  const runBlueprintWorkerOnce = async () => {
    const job = await blueprintJobRepo.claimNextJob({ workerId: 'test-worker', leaseMs: 30000 });
    assert.ok(job, 'expected a queued blueprint job');
    const result = await processBlueprintJob(job, { llmProvider: NO_PROPOSAL_LLM });
    assert.strictEqual(result.status, 'COMPLETED', JSON.stringify(result));
    return result;
  };

  it('intake API: accepts canonical types, normalises BEHAVIOURAL and rejects INVALID_TYPE with 400', async () => {
    for (const type of INTERVIEW_TYPE_VALUES) {
      const res = await createIntake(type);
      assert.strictEqual(res.status, 201, `${type}: ${JSON.stringify(res.body)}`);
      const stored = await InterviewIntake.findById(res.body.data.intakeId).lean();
      assert.strictEqual(stored.interviewPreferences.interviewType, type);
    }
    const legacy = await createIntake('BEHAVIOURAL');
    assert.strictEqual(legacy.status, 201);
    const storedLegacy = await InterviewIntake.findById(legacy.body.data.intakeId).lean();
    assert.strictEqual(storedLegacy.interviewPreferences.interviewType, 'BEHAVIORAL');

    const invalid = await createIntake('INVALID_TYPE');
    assert.strictEqual(invalid.status, 400);

    // Intake update path validates and normalises too
    const draft = await createIntake('MIXED');
    const patchOk = await request(app)
      .patch(`/api/v1/interview-intakes/${draft.body.data.intakeId}`)
      .set(USER)
      .send({ interviewPreferences: { interviewType: 'BEHAVIOURAL' } });
    assert.strictEqual(patchOk.status, 200, JSON.stringify(patchOk.body));
    const patched = await InterviewIntake.findById(draft.body.data.intakeId).lean();
    assert.strictEqual(patched.interviewPreferences.interviewType, 'BEHAVIORAL');
    const patchBad = await request(app)
      .patch(`/api/v1/interview-intakes/${draft.body.data.intakeId}`)
      .set(USER)
      .send({ interviewPreferences: { interviewType: 'INVALID_TYPE' } });
    assert.strictEqual(patchBad.status, 400);
  });

  it('blueprint API rejects INVALID_TYPE overrides with 400', async () => {
    const res = await createIntake('MIXED');
    const r = await request(app)
      .post(`/api/v1/interview-intakes/${res.body.data.intakeId}/interview-blueprints/generate`)
      .set(USER)
      .send({ interviewType: 'INVALID_TYPE' });
    assert.strictEqual(r.status, 400);
  });

  for (const interviewType of INTERVIEW_TYPE_VALUES) {
    it(`end-to-end ${interviewType}: intake -> review -> blueprint -> session -> start keeps the type consistent`, async () => {
      const created = await createIntake(interviewType);
      assert.strictEqual(created.status, 201);
      const intakeId = created.body.data.intakeId;
      await seedModule2And3(intakeId);

      const review = await request(app)
        .post(`/api/v1/interview-intakes/${intakeId}/candidate-intelligence/complete-review`)
        .set(USER);
      assert.strictEqual(review.status, 200, JSON.stringify(review.body));

      const gen = await request(app)
        .post(`/api/v1/interview-intakes/${intakeId}/interview-blueprints/generate`)
        .set(USER)
        .send({});
      assert.ok([200, 202].includes(gen.status), JSON.stringify(gen.body));
      await runBlueprintWorkerOnce();

      const bp = await InterviewBlueprint.findOne({ intakeId }).lean();
      assert.strictEqual(bp.status, 'READY', `blueprint warnings: ${bp.generationWarnings.join(' | ')}`);
      assert.strictEqual(bp.interviewType, interviewType);
      if (interviewType === 'SYSTEM_DESIGN') {
        assert.ok(bp.questionPlan.some((q) => q.questionType === 'SYSTEM_DESIGN'));
        assert.ok(bp.stages.some((s) => s.stageType === 'SYSTEM_DESIGN_ARCHITECTURE'));
      } else {
        assert.ok(!bp.questionPlan.some((q) => q.questionType === 'SYSTEM_DESIGN'));
      }

      const current = await request(app).get(`/api/v1/interview-intakes/${intakeId}/interview-blueprints/current`).set(USER);
      assert.strictEqual(current.status, 200);
      assert.strictEqual(current.body.data.interviewType, interviewType);

      const sess = await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(USER).send({});
      assert.strictEqual(sess.status, 201, JSON.stringify(sess.body));
      const sessionId = sess.body.data.sessionId;
      const sessionDoc = await InterviewSession.findOne({ sessionId }).lean();
      assert.strictEqual(sessionDoc.interviewType, interviewType);

      const start = await request(app).post(`/api/v1/interview-sessions/${sessionId}/start`).set(USER).send({ consentGranted: true });
      assert.strictEqual(start.status, 200, JSON.stringify(start.body));
      assert.strictEqual(start.body.data.session.status, 'IN_PROGRESS');
    });
  }

  it('regeneration with a type override persists the new canonical type', async () => {
    const created = await createIntake('TECHNICAL');
    const intakeId = created.body.data.intakeId;
    await seedModule2And3(intakeId);
    await request(app).post(`/api/v1/interview-intakes/${intakeId}/candidate-intelligence/complete-review`).set(USER);
    await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-blueprints/generate`).set(USER).send({});
    await runBlueprintWorkerOnce();

    const regen = await request(app)
      .post(`/api/v1/interview-intakes/${intakeId}/interview-blueprints/regenerate`)
      .set(USER)
      .send({ interviewType: 'BEHAVIOURAL', reason: 'Practise behavioural answers' });
    assert.ok([200, 202].includes(regen.status), JSON.stringify(regen.body));
    await runBlueprintWorkerOnce();

    const latest = await InterviewBlueprint.findOne({ intakeId }).sort({ blueprintVersion: -1 }).lean();
    assert.strictEqual(latest.blueprintVersion, 2);
    assert.strictEqual(latest.interviewType, 'BEHAVIORAL');
  });

  it('legacy BEHAVIOURAL blueprints stay readable, start canonical sessions, and migrate idempotently', async () => {
    const created = await createIntake('BEHAVIORAL');
    const intakeId = created.body.data.intakeId;
    await seedModule2And3(intakeId);
    await request(app).post(`/api/v1/interview-intakes/${intakeId}/candidate-intelligence/complete-review`).set(USER);
    await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-blueprints/generate`).set(USER).send({});
    await runBlueprintWorkerOnce();

    // Simulate a pre-canonicalisation record written with the legacy spelling.
    const bpColl = mongoose.connection.db.collection('interview_blueprints');
    await bpColl.updateOne({ intakeId: new mongoose.Types.ObjectId(intakeId) }, { $set: { interviewType: 'BEHAVIOURAL' } });
    await mongoose.connection.db
      .collection('interview_intakes')
      .updateOne({ _id: new mongoose.Types.ObjectId(intakeId) }, { $set: { 'interviewPreferences.interviewType': 'BEHAVIOURAL' } });

    // Readable through the API and through Mongoose hydration + save
    const current = await request(app).get(`/api/v1/interview-intakes/${intakeId}/interview-blueprints/current`).set(USER);
    assert.strictEqual(current.status, 200);
    const hydrated = await InterviewBlueprint.findOne({ intakeId });
    await hydrated.save();

    // Reusable for a canonical BEHAVIORAL request (no duplicate generation)
    const again = await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-blueprints/generate`).set(USER).send({});
    assert.ok([200, 202].includes(again.status));
    assert.strictEqual(await InterviewBlueprint.countDocuments({ intakeId }), 1);

    // Session created from the legacy record is canonical
    const sess = await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(USER).send({});
    assert.strictEqual(sess.status, 201, JSON.stringify(sess.body));
    const sessionDoc = await InterviewSession.findOne({ sessionId: sess.body.data.sessionId }).lean();
    assert.strictEqual(sessionDoc.interviewType, 'BEHAVIORAL');

    // Migration: dry run changes nothing, real run converts, second run is a no-op
    const legacyBp = await bpColl.findOne({ intakeId: new mongoose.Types.ObjectId(intakeId) });
    const checksumBefore = computeBlueprintChecksum(toInternalOrchestratorBlueprint(legacyBp));
    const silent = { warn: () => {} };

    const dry = await migrateInterviewTypes({ dryRun: true, logger: silent });
    assert.ok(dry.report.some((r) => r.collection === 'interview_blueprints' && r.matched === 1 && r.modified === 0));
    assert.strictEqual((await bpColl.findOne({ _id: legacyBp._id })).interviewType, 'BEHAVIOURAL');

    const first = await migrateInterviewTypes({ logger: silent });
    const modified = (c) => first.report.find((r) => r.collection === c && r.from).modified;
    assert.strictEqual(modified('interview_blueprints'), 1);
    assert.strictEqual(modified('interview_intakes'), 1);

    const migratedBp = await bpColl.findOne({ _id: legacyBp._id });
    assert.strictEqual(migratedBp.interviewType, 'BEHAVIORAL');
    // Unrelated fields and historical integrity are preserved
    assert.strictEqual(migratedBp.blueprintVersion, legacyBp.blueprintVersion);
    assert.deepStrictEqual(migratedBp.questionPlan, legacyBp.questionPlan);
    assert.strictEqual(computeBlueprintChecksum(toInternalOrchestratorBlueprint(migratedBp)), checksumBefore);

    const second = await migrateInterviewTypes({ logger: silent });
    assert.ok(second.report.filter((r) => r.from).every((r) => r.matched === 0 && r.modified === 0));
  });

  it('migration reports but never modifies unrecognised values', async () => {
    await mongoose.connection.db.collection('interview_sessions').insertOne({ sessionId: 'weird', interviewType: 'PAIR_PROGRAMMING' });
    const warnings = [];
    const result = await migrateInterviewTypes({ logger: { warn: (m) => warnings.push(m) } });
    assert.ok(result.report.some((r) => r.collection === 'interview_sessions' && r.unknownValues?.includes('PAIR_PROGRAMMING')));
    assert.strictEqual(warnings.length, 1);
    const doc = await mongoose.connection.db.collection('interview_sessions').findOne({ sessionId: 'weird' });
    assert.strictEqual(doc.interviewType, 'PAIR_PROGRAMMING');
  });
});
