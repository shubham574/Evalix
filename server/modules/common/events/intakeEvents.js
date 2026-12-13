const EventEmitter = require('events');

/**
 * In-process integration event bus for Module 1 -> Module 2 handoff.
 * Future queue/worker adapters (BullMQ, SQS, etc.) can subscribe here
 * without modifying Module 1 controllers or services.
 */
class IntakeEventBus extends EventEmitter {}

const intakeEventBus = new IntakeEventBus();

const INTAKE_EVENTS = Object.freeze({
  INTERVIEW_INTAKE_SUBMITTED: 'INTERVIEW_INTAKE_SUBMITTED',
  INTAKE_EXTRACTION_COMPLETED: 'INTAKE_EXTRACTION_COMPLETED',
});

/**
 * Build and emit the canonical Module 1 -> Module 2 integration payload.
 * @param {object} payload
 * @returns {object}
 */
const emitIntakeSubmitted = ({
  intakeId,
  candidateProfileId,
  resumeDocumentId,
  targetJobProfileId,
  jobDescriptionDocumentId = null,
  submittedAt,
}) => {
  const eventPayload = {
    event: INTAKE_EVENTS.INTERVIEW_INTAKE_SUBMITTED,
    intakeId: String(intakeId),
    candidateProfileId: String(candidateProfileId),
    resumeDocumentId: String(resumeDocumentId),
    targetJobProfileId: String(targetJobProfileId),
    jobDescriptionDocumentId: jobDescriptionDocumentId ? String(jobDescriptionDocumentId) : null,
    submittedAt: submittedAt instanceof Date ? submittedAt.toISOString() : submittedAt,
  };

  intakeEventBus.emit(INTAKE_EVENTS.INTERVIEW_INTAKE_SUBMITTED, eventPayload);
  return eventPayload;
};

/**
 * Module 2 -> Module 3 handoff: resume + JD extraction finished successfully. Listeners
 * must be idempotent (refreshRunStatus can run more than once for the same run).
 */
const emitExtractionCompleted = ({ intakeId, userId, runId }) => {
  const payload = {
    event: INTAKE_EVENTS.INTAKE_EXTRACTION_COMPLETED,
    intakeId: String(intakeId),
    userId: userId ? String(userId) : null,
    runId: runId ? String(runId) : null,
  };
  intakeEventBus.emit(INTAKE_EVENTS.INTAKE_EXTRACTION_COMPLETED, payload);
  return payload;
};

module.exports = {
  intakeEventBus,
  INTAKE_EVENTS,
  emitIntakeSubmitted,
  emitExtractionCompleted,
};
