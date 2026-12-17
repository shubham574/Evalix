const os = require('os');
const { withLeaseSignal } = require('../../common/jobs/lease-abort');
const env = require('../../../config/env');
const analysisJobRepo = require('./analysis-job.repository');
const {
  processAnalysisJob,
  reconcilePendingAnalyses,
  enqueueCandidateAnalysis,
} = require('../analysis/analysis-orchestrator');
const { intakeEventBus, INTAKE_EVENTS } = require('../../common/events/intakeEvents');
const { LeasePollingWorker } = require('../../common/jobs/polling-worker');
const { JOB_QUEUES } = require('../../common/jobs/job-wake');

class AnalysisWorker extends LeasePollingWorker {
  constructor({
    workerId = `ci-worker-${os.hostname()}-${process.pid}`,
    concurrency = env.CANDIDATE_INTELLIGENCE_WORKER_CONCURRENCY,
    leaseMs = env.CANDIDATE_INTELLIGENCE_JOB_LEASE_MS,
    pollIntervalMs = 2000,
    llmProvider = null,
  } = {}) {
    super({
      name: 'Candidate analysis worker',
      workerId,
      concurrency,
      leaseMs,
      pollIntervalMs,
      wakeQueue: JOB_QUEUES.CANDIDATE_ANALYSIS,
      enabled: env.CANDIDATE_INTELLIGENCE_ENABLED,
      claim: (args) => analysisJobRepo.claimNextJob(args),
      process: (job, { signal } = {}) => processAnalysisJob(job, { llmProvider: withLeaseSignal(this.llmProvider, signal) }),
      renew: (job, ms) => analysisJobRepo.renewJobLease(job, ms),
      recover: () => analysisJobRepo.recoverExpiredLeases(),
      onStart: () => reconcilePendingAnalyses(),
    });
    this.llmProvider = llmProvider;
    this._onExtractionCompleted = (event) => {
      // Idempotent: an existing analysis/job for the same extractions is reused.
      enqueueCandidateAnalysis(event.intakeId, { userId: event.userId }).catch((err) => {
        console.warn(`Auto analysis handoff skipped for intake ${event.intakeId}: ${err.message}`);
      });
    };
  }

  async start() {
    if (this.enabled && env.PREPARATION_AUTO_HANDOFF && !this._handoffSubscribed) {
      intakeEventBus.on(INTAKE_EVENTS.INTAKE_EXTRACTION_COMPLETED, this._onExtractionCompleted);
      this._handoffSubscribed = true;
    }
    return super.start();
  }

  async stop() {
    if (this._handoffSubscribed) {
      intakeEventBus.off(INTAKE_EVENTS.INTAKE_EXTRACTION_COMPLETED, this._onExtractionCompleted);
      this._handoffSubscribed = false;
    }
    return super.stop();
  }
}

module.exports = { AnalysisWorker };
