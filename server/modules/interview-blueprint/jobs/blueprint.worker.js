const os = require('os');
const { withLeaseSignal } = require('../../common/jobs/lease-abort');
const env = require('../../../config/env');
const blueprintJobRepo = require('./blueprint-job.repository');
const { processBlueprintJob, reconcilePendingBlueprints } = require('../planner/blueprint-orchestrator');
const { LeasePollingWorker } = require('../../common/jobs/polling-worker');
const { JOB_QUEUES } = require('../../common/jobs/job-wake');

class BlueprintWorker extends LeasePollingWorker {
  constructor({
    workerId = `bp-worker-${os.hostname()}-${process.pid}`,
    concurrency = env.INTERVIEW_BLUEPRINT_WORKER_CONCURRENCY,
    leaseMs = env.INTERVIEW_BLUEPRINT_JOB_LEASE_MS,
    pollIntervalMs = 2000,
    llmProvider = null,
  } = {}) {
    super({
      name: 'Interview blueprint worker',
      workerId,
      concurrency,
      leaseMs,
      pollIntervalMs,
      wakeQueue: JOB_QUEUES.INTERVIEW_BLUEPRINT,
      enabled: env.INTERVIEW_BLUEPRINT_ENABLED,
      claim: (args) => blueprintJobRepo.claimNextJob(args),
      process: (job, { signal } = {}) => processBlueprintJob(job, { llmProvider: withLeaseSignal(this.llmProvider, signal) }),
      renew: (job, ms) => blueprintJobRepo.renewJobLease(job, ms),
      recover: () => blueprintJobRepo.recoverExpiredLeases(),
      onStart: () => reconcilePendingBlueprints(),
    });
    this.llmProvider = llmProvider;
  }
}

module.exports = { BlueprintWorker };
