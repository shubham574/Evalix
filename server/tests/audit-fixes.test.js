/**
 * Regression tests for the second round of system-audit fixes (Evalix system audit, Dec 2026):
 * D-5 lease loss stops the job, M5-12 turn-lock renewal, P-6 extraction cache ignores unusable
 * results, P-7 bounded reconciliation, D-2 server-side history pagination, S-7 generic 500s.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const env = require('../config/env');

let replSet;
let app;

test.before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
  env.INTERVIEW_ORCHESTRATOR_TURN_RATE_MAX = 1e6;
  app = require('../app');
});

test.after(async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

const H = (userId) => ({ 'x-test-user-id': userId, 'x-test-email': `${userId}@example.test` });

/* ------------------------------------------------------------------ D-5 */

test('D-5: a job whose lease is lost is aborted, and its LLM calls stop', async () => {
  const { LeasePollingWorker } = require('../modules/common/jobs/polling-worker');
  const { withLeaseSignal, LeaseLostError } = require('../modules/common/jobs/lease-abort');
  let claimed = false;
  let seenSignal = null;
  const done = new Promise((resolve) => {
    const worker = new LeasePollingWorker({
      name: 'test-worker',
      workerId: 'w1',
      concurrency: 1,
      leaseMs: 3000, // heartbeat every 1000 ms
      pollIntervalMs: 50,
      claim: async () => (claimed ? null : ((claimed = true), { _id: 'job1' })),
      renew: async () => null, // the lease is gone
      process: (job, { signal }) =>
        new Promise((_, reject) => {
          seenSignal = signal;
          signal.addEventListener('abort', () => {
            reject(signal.reason);
            resolve(worker);
          });
        }),
    });
    worker.start();
  });
  const worker = await done;
  await worker.stop();
  assert.equal(seenSignal.aborted, true);
  assert.ok(seenSignal.reason instanceof LeaseLostError);

  // The wrapped provider refuses new calls once the lease signal is aborted.
  let calls = 0;
  const provider = withLeaseSignal({ generateStructuredJson: async () => ((calls += 1), { data: {} }) }, seenSignal);
  await assert.rejects(provider.generateStructuredJson({ userPrompt: 'x' }), LeaseLostError);
  assert.equal(calls, 0);
});

test('D-5: an unaborted signal is passed through to the provider', async () => {
  const { withLeaseSignal } = require('../modules/common/jobs/lease-abort');
  const ac = new AbortController();
  let got = null;
  const provider = withLeaseSignal({ generateStructuredJson: async (args) => ((got = args.signal), { data: 1 }) }, ac.signal);
  const res = await provider.generateStructuredJson({ userPrompt: 'x' });
  assert.equal(res.data, 1);
  assert.ok(got);
  ac.abort();
  assert.equal(got.aborted, true, 'the job signal reaches the in-flight call');
});

/* ------------------------------------------------------------------ M5-12 */

test('M5-12: the turn lock is renewed while a slow turn runs', async () => {
  const sim = require('../scripts/benchmarks/strategy-simulation');
  const controller = require('../modules/interview-orchestrator/interview-orchestrator.controller');
  const { createInterviewRuntimeService } = require('../modules/interview-orchestrator/runtime/interview-runtime.service');
  const InterviewSession = require('../modules/interview-orchestrator/session/interviewSession.model');
  const original = env.INTERVIEW_ORCHESTRATOR_TURN_LOCK_MS;
  env.INTERVIEW_ORCHESTRATOR_TURN_LOCK_MS = 3000; // renew every 1000 ms
  try {
    const planner = sim.createProfilePlanner('intermediate', { briefs: 0 });
    controller.setRuntimeService(
      createInterviewRuntimeService({
        llmProvider: {
          generateStructuredJson: async (args) => {
            await new Promise((r) => setTimeout(r, 4200)); // longer than the lock window
            return planner.generateStructuredJson(args);
          },
        },
        ttsProvider: { synthesize: async () => ({ buffer: Buffer.from('x'), mimeType: 'audio/mpeg', provider: 'stub' }) },
      })
    );
    const userId = 'audit_lock';
    const intakeId = await sim.seedSimulationBlueprint(userId);
    const sid = (await request(app).post(`/api/v1/interview-intakes/${intakeId}/interview-sessions`).set(H(userId)).send({})).body.data.sessionId;
    await request(app).post(`/api/v1/interview-sessions/${sid}/start`).set(H(userId)).send({ consentGranted: true });

    const pending = request(app)
      .post(`/api/v1/interview-sessions/${sid}/turns`)
      .set(H(userId))
      .send({ idempotencyKey: `${sid}-1`, transcriptText: 'A slow answer.', transcriptStatus: 'FINAL' });
    const turnPromise = pending.then((r) => r);
    await new Promise((r) => setTimeout(r, 3500));
    const mid = await InterviewSession.findOne({ sessionId: sid }).select('turnLock').lean();
    assert.equal(mid.turnLock.key, `${sid}-1`, 'lock still held by the running turn');
    assert.ok(new Date(mid.turnLock.expiresAt) > new Date(), 'lock was renewed past its original expiry');

    // A different turn during the slow one is still rejected (not let in by an expired lock).
    const other = await request(app)
      .post(`/api/v1/interview-sessions/${sid}/turns`)
      .set(H(userId))
      .send({ idempotencyKey: `${sid}-other`, transcriptText: 'Concurrent.', transcriptStatus: 'FINAL' });
    assert.equal(other.status, 409);

    const res = await turnPromise;
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const after = await InterviewSession.findOne({ sessionId: sid }).select('turnLock').lean();
    assert.equal(after.turnLock.key, null, 'released after the turn');
  } finally {
    env.INTERVIEW_ORCHESTRATOR_TURN_LOCK_MS = original;
  }
});

/* ------------------------------------------------------------------ P-6 */

test('P-6: the extraction cache only returns usable results', async () => {
  const { DocumentExtraction } = require('../modules/document-intelligence/extraction/documentExtraction.model');
  const repo = require('../modules/document-intelligence/extraction/extraction.repository');
  const key = { documentId: 'doc_cache_1', documentChecksum: 'abc', extractorVersion: 'v1', schemaVersion: '1.0' };
  await DocumentExtraction.collection.insertOne({ ...key, extractionStatus: 'OCR_REQUIRED' });
  assert.equal(await repo.findExtractionByIdempotency(key), null, 'OCR_REQUIRED is not a cache hit');
  await DocumentExtraction.collection.updateOne(key, { $set: { extractionStatus: 'COMPLETED_WITH_WARNINGS' } });
  assert.ok(await repo.findExtractionByIdempotency(key), 'a usable result is a hit');
});

/* ------------------------------------------------------------------ P-7 */

test('P-7: reconciliation skips abandoned intakes and intakes that already have a run', async () => {
  const { InterviewIntake } = require('../modules/intake/interviewIntake.model');
  const { IntakeIntelligenceRun } = require('../modules/document-intelligence/extraction/intakeIntelligenceRun.model');
  const { reconcilePendingIntakes } = require('../modules/document-intelligence/extraction/extraction-orchestrator');
  const day = 24 * 60 * 60 * 1000;
  const mk = (ageMs) => ({ _id: new mongoose.Types.ObjectId(), userId: 'audit_reconcile', status: 'READY_FOR_ANALYSIS', submittedAt: new Date(Date.now() - ageMs) });
  const fresh = mk(60 * 1000);
  const freshWithRun = mk(2 * 60 * 1000);
  const abandoned = mk(30 * day);
  await InterviewIntake.collection.insertMany([fresh, freshWithRun, abandoned]);
  await IntakeIntelligenceRun.collection.insertOne({ intakeId: freshWithRun._id, status: 'PENDING' });

  const attempted = [];
  await reconcilePendingIntakes({ maxAgeMs: 3 * day, enqueue: async (id) => (attempted.push(String(id)), { ok: true }) });
  // Other tests' fresh intakes may also be picked up; these three must be handled exactly so.
  assert.ok(attempted.includes(String(fresh._id)), 'recent intake without a run is enqueued');
  assert.ok(!attempted.includes(String(freshWithRun._id)), 'intake that already has a run is skipped');
  assert.ok(!attempted.includes(String(abandoned._id)), 'abandoned intake is skipped');
});

/* ------------------------------------------------------------------ D-2 */

test('D-2: history is paginated on the server across collections, newest first', async () => {
  const JobAnalysis = require('../models/JobAnalysis');
  const MCQ = require('../models/MCQ');
  const userId = 'audit_history';
  const t0 = Date.now();
  const docs = (n, offset) => Array.from({ length: n }, (_, i) => ({ userId, createdAt: new Date(t0 - (offset + i * 2) * 1000) }));
  await JobAnalysis.collection.insertMany(docs(5, 0)); // t0, t0-2s, ...
  await MCQ.collection.insertMany(docs(5, 1)); // t0-1s, t0-3s, ...
  await JobAnalysis.collection.insertOne({ userId: 'someone_else', createdAt: new Date(t0 + 1000) });

  const p1 = await request(app).get('/api/history?page=1&limit=4').set(H(userId));
  const p2 = await request(app).get('/api/history?page=2&limit=4').set(H(userId));
  const p3 = await request(app).get('/api/history?page=3&limit=4').set(H(userId));
  assert.equal(p1.status, 200);
  assert.equal(p1.body.pagination.total, 10);
  assert.equal(p1.body.pagination.pages, 3);
  const all = [...p1.body.data, ...p2.body.data, ...p3.body.data];
  assert.equal(all.length, 10);
  assert.deepEqual(all.map((d) => d.historyType), ['analysis', 'mcq', 'analysis', 'mcq', 'analysis', 'mcq', 'analysis', 'mcq', 'analysis', 'mcq']);
  for (let i = 1; i < all.length; i += 1) assert.ok(new Date(all[i - 1].createdAt) >= new Date(all[i].createdAt));

  const huge = await request(app).get('/api/history?limit=100000&page=-5').set(H(userId));
  assert.equal(huge.status, 200);
  assert.equal(huge.body.pagination.page, 1);
  const bad = await request(app).get('/api/history?type=nope').set(H(userId));
  assert.equal(bad.status, 400);
});

/* ------------------------------------------------------------------ S-7 */

test('S-7: unexpected 500s return a generic message; intentional errors keep theirs', () => {
  const errorHandler = require('../middleware/errorHandler');
  const ApiError = require('../utils/ApiError');
  const run = (err) => {
    let out = null;
    const res = { status: (s) => ({ json: (b) => (out = { status: s, body: b }) }) };
    const orig = console.error;
    console.error = () => {};
    try {
      errorHandler(err, {}, res, () => {});
    } finally {
      console.error = orig;
    }
    return out;
  };
  const internal = run(new Error('ENOENT: /srv/app/storage/private/secret.pdf'));
  assert.equal(internal.status, 500);
  assert.equal(internal.body.message, 'Server Error');
  assert.doesNotMatch(JSON.stringify(internal.body), /ENOENT|secret/);
  const intentional = run(new ApiError(502, 'Failed to transcribe audio. Please try again.'));
  assert.equal(intentional.body.message, 'Failed to transcribe audio. Please try again.');
  const client = run(new ApiError(404, 'Interview session not found'));
  assert.equal(client.body.message, 'Interview session not found');
});
