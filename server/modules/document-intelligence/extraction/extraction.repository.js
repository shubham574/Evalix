const { DocumentExtraction } = require('./documentExtraction.model');
const { IntakeIntelligenceRun } = require('./intakeIntelligenceRun.model');

const USABLE_EXTRACTION_STATUSES = ['COMPLETED', 'COMPLETED_WITH_WARNINGS'];

const findExtractionByIdempotency = async ({
  documentId,
  documentChecksum,
  extractorVersion,
  schemaVersion,
}) => {
  // Only usable results are cache hits (audit P-6): a cached OCR_REQUIRED / FAILED / PARTIAL
  // result used to count as a hit, mark the job COMPLETED, and fail analysis later with a 409.
  return DocumentExtraction.findOne({
    documentId: String(documentId),
    documentChecksum,
    extractorVersion,
    schemaVersion,
    extractionStatus: { $in: USABLE_EXTRACTION_STATUSES },
  }).exec();
};

const upsertExtraction = async (filter, data, session = null) => {
  return DocumentExtraction.findOneAndUpdate(
    filter,
    { $setOnInsert: data },
    {
      upsert: true,
      returnDocument: 'after',
      ...(session ? { session } : {}),
    }
  ).exec();
};

const findExtractionByIdAndUser = async (extractionId, userId) =>
  DocumentExtraction.findOne({ _id: extractionId, userId }).lean();

const findRunByVersions = async ({
  intakeId,
  resumeDocumentId,
  resumeChecksum,
  jobDescriptionSourceKey,
}) => {
  return IntakeIntelligenceRun.findOne({
    intakeId,
    resumeDocumentId,
    resumeChecksum,
    jobDescriptionSourceKey,
  }).exec();
};

const findLatestRunByIntakeAndUser = async (intakeId, userId) => {
  return IntakeIntelligenceRun.findOne({ intakeId, userId })
    .sort({ createdAt: -1 })
    .populate('resumeExtractionId')
    .populate('jobDescriptionExtractionId')
    .lean();
};

const createRunIdempotent = async (data, session = null) => {
  const {
    intakeId,
    resumeDocumentId,
    resumeChecksum,
    jobDescriptionSourceKey,
  } = data;

  return IntakeIntelligenceRun.findOneAndUpdate(
    { intakeId, resumeDocumentId, resumeChecksum, jobDescriptionSourceKey },
    { $setOnInsert: data },
    {
      upsert: true,
      returnDocument: 'after',
      ...(session ? { session } : {}),
    }
  ).exec();
};

const updateRun = async (runId, updates) => {
  return IntakeIntelligenceRun.findByIdAndUpdate(
    runId,
    { $set: updates },
    { returnDocument: 'after' }
  ).exec();
};

module.exports = {
  findExtractionByIdempotency,
  USABLE_EXTRACTION_STATUSES,
  upsertExtraction,
  findExtractionByIdAndUser,
  findRunByVersions,
  findLatestRunByIntakeAndUser,
  createRunIdempotent,
  updateRun,
};
