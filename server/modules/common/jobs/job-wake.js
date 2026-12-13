const EventEmitter = require('events');

/**
 * In-process "a job was just enqueued" signal. A LeasePollingWorker subscribed to a queue
 * claims immediately instead of waiting for its next poll (up to pollIntervalMs of idle
 * latency per pipeline stage). It is only an optimisation: in a multi-instance deployment
 * the instance that did not receive the signal still picks the job up by polling, and the
 * job claim itself (atomic lease) stays the only correctness mechanism.
 */
const bus = new EventEmitter();
bus.setMaxListeners(50);

const JOB_QUEUES = Object.freeze({
  CANDIDATE_ANALYSIS: 'CANDIDATE_ANALYSIS',
  INTERVIEW_BLUEPRINT: 'INTERVIEW_BLUEPRINT',
  CANDIDATE_MEMORY: 'CANDIDATE_MEMORY',
});

const wakeQueue = (queue) => {
  bus.emit(queue);
};

const onQueueWake = (queue, listener) => {
  bus.on(queue, listener);
  return () => bus.off(queue, listener);
};

module.exports = { JOB_QUEUES, wakeQueue, onQueueWake };
