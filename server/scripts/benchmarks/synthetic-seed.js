/** Synthetic blueprint seeding for benchmarks. No real candidate data. */
const mongoose = require('mongoose');
const { CandidateProfile } = require('../../modules/candidate/candidateProfile.model');
const { TargetJobProfile } = require('../../modules/job-profile/targetJobProfile.model');
const { InterviewIntake } = require('../../modules/intake/interviewIntake.model');
const { CandidateJobAnalysis } = require('../../modules/candidate-intelligence/analysis/candidateJobAnalysis.model');
const { InterviewBlueprint } = require('../../modules/interview-blueprint/models/interviewBlueprint.model');

const seedSyntheticBlueprint = async (userId, questionCount = 6) => {
  let candidate = await CandidateProfile.findOne({ userId });
  if (!candidate) {
    candidate = await CandidateProfile.create({
      userId, fullName: 'Synthetic Candidate', email: `${userId}@example.test`,
      currentJobTitle: 'Backend Engineer', totalExperienceMonths: 24, experienceLevel: 'MID',
    });
  }
  const job = await TargetJobProfile.create({ candidateProfileId: candidate._id, userId, targetRole: 'Backend Engineer', targetCompany: 'Example Co' });
  const intake = await InterviewIntake.create({
    userId, candidateProfileId: candidate._id, targetJobProfileId: job._id, resumeDocumentId: new mongoose.Types.ObjectId(),
    interviewPreferences: { interviewType: 'TECHNICAL', durationMinutes: 30, difficulty: 'ADAPTIVE' },
    status: 'READY_FOR_ANALYSIS', submittedAt: new Date(),
  });
  const analysis = await CandidateJobAnalysis.create({
    intakeId: intake._id, candidateProfileId: candidate._id, userId, targetJobProfileId: job._id,
    resumeExtractionId: new mongoose.Types.ObjectId(), jobDescriptionExtractionId: new mongoose.Types.ObjectId(),
    analysisVersion: 1, analysisStatus: 'READY_FOR_INTERVIEW_PLANNING',
  });
  const questionPlan = Array.from({ length: questionCount }, (_, i) => ({
    questionId: `q_${i + 1}`, stageId: i < questionCount / 2 ? 'stg_1' : 'stg_2', consistencyClass: 'CORE_ASSESSMENT',
    competencyId: i < questionCount / 2 ? 'comp_a' : 'comp_b', questionText: `Synthetic technical question number ${i + 1}?`,
    followUpPolicy: { maxFollowUps: 1, allowedProbeTypes: ['DEEP_DIVE'] }, order: i + 1,
  }));
  await InterviewBlueprint.create({
    intakeId: intake._id, candidateProfileId: candidate._id, candidateAnalysisId: analysis._id, userId,
    blueprintVersion: 1, status: 'READY', isLockedForSession: false, interviewType: 'TECHNICAL',
    targetRole: 'Backend Engineer', seniorityLevel: 'MID', totalDurationSeconds: 1800,
    competencyPlan: [{ competencyId: 'comp_a', name: 'Competency A', weight: 0.5 }, { competencyId: 'comp_b', name: 'Competency B', weight: 0.5 }],
    stages: [
      { stageId: 'stg_1', stageType: 'CORE_TECHNICAL', stageName: 'Stage One', durationSeconds: 900, order: 1 },
      { stageId: 'stg_2', stageType: 'CORE_TECHNICAL', stageName: 'Stage Two', durationSeconds: 900, order: 2 },
    ],
    questionPlan,
  });
  return intake._id;
};

module.exports = { seedSyntheticBlueprint };
