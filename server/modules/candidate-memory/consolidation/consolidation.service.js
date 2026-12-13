const env = require('../../../config/env');
const { withTransaction } = require('../../common/db/transaction');
const { startTimer, recordDuration } = require('../../common/observability/metrics');
const InterviewSession = require('../../interview-orchestrator/session/interviewSession.model');
const InterviewTurn = require('../../interview-orchestrator/turns/interviewTurn.model');
const { InterviewBlueprint } = require('../../interview-blueprint/models/interviewBlueprint.model');
const { toInternalOrchestratorBlueprint } = require('../../interview-blueprint/serializers/blueprint.serializer');
const { CandidateJobAnalysis } = require('../../candidate-intelligence/analysis/candidateJobAnalysis.model');
const { buildCandidateContext } = require('../../interview-orchestrator/context/candidate-context-builder');
const { CandidateEpisode } = require('../models/candidateEpisode.model');
const { CandidateFact } = require('../models/candidateFact.model');
const { CandidateProcedure } = require('../models/candidateProcedure.model');
const { CandidateInterviewModel } = require('../models/candidateInterviewModel.model');
const { MemoryConsolidationJob } = require('../models/memoryConsolidationJob.model');
const { createMemoryExtractor } = require('../extraction/memory-extractor');
const rules = require('./merge-rules');

/**
 * Long-term memory consolidation for one session's job.
 *
 * Per batch: load the next finalised turns after the job cursor -> ONE LLM extraction (outside
 * any transaction) -> deterministic validation -> ONE MongoDB transaction that writes every
 * episode / fact / procedure AND advances the cursor, fenced on the job lease. Consequences:
 *   - exactly-once effect per turn (a crashed or duplicate run either committed the cursor with
 *     the writes, or neither);
 *   - a worker whose lease was taken over cannot write (fence mismatch aborts its transaction);
 *   - evidence merges are keyed by (session, turn), so even a non-transactional fallback
 *     (standalone MongoDB) re-run adds no duplicate evidence.
 * Transcripts are never modified; memory holds references and short verified quotes only.
 */
const TERMINAL = new Set(['COMPLETED', 'ABANDONED', 'TERMINATED', 'EXPIRED', 'CANCELLED', 'FAILED']);
const ELIGIBLE_TRANSCRIPT = new Set(['FINAL', 'CONFIRMED']);
const MAX_RELATED = 10;

class LeaseLostError extends Error {
  constructor() {
    super('Consolidation lease lost; batch rolled back');
    this.code = 'LEASE_LOST';
  }
}

const turnText = (t) => String(t.rawTranscript || t.spokenText || '').trim();
const isEligibleCandidateTurn = (t) =>
  t.speaker === 'CANDIDATE' &&
  ELIGIBLE_TRANSCRIPT.has(t.transcriptStatus) &&
  !['IGNORED', 'FAILED'].includes(t.processingStatus) &&
  turnText(t).length > 0;

const loadBlueprintCompetencies = async (session) => {
  const doc = session.blueprintId ? await InterviewBlueprint.findById(session.blueprintId) : null;
  if (!doc) return [];
  const bp = toInternalOrchestratorBlueprint(doc);
  return (bp.competencies || []).map((c) => ({ competencyId: c.competencyId, name: c.name || c.title || c.competencyId }));
};

/** Load the next batch of turns after `cursor`, with the preceding interviewer turn as context. */
const loadBatch = async (session, cursor, maxTurns) => {
  const turns = await InterviewTurn.find({ sessionId: session._id, turnNumber: { $gt: cursor } })
    .sort({ turnNumber: 1 })
    .limit(maxTurns)
    .lean();
  const contextTurn =
    cursor > 0
      ? await InterviewTurn.findOne({ sessionId: session._id, turnNumber: { $lte: cursor }, speaker: 'AI' }).sort({ turnNumber: -1 }).lean()
      : null;
  return { turns, contextTurn };
};

/* ------------------------------------------------------------------ writes */

const writeFacts = async ({ userId, sessionObjectId, facts, now, db }) => {
  let written = 0;
  for (const f of facts) {
    const factKey = rules.factKeyOf(f.factType, f.subject);
    const evidence = f.evidence.map((e) => ({
      sourceType: 'INTERVIEW_TURN',
      sessionObjectId,
      turnNumber: e.turnNumber,
      turnId: e.turnId || null,
      quote: e.quote,
      observedStatus: f.status,
      observedAt: now,
    }));
    const existing = await CandidateFact.findOne({ userId, factKey }).session(db);
    if (!existing) {
      const first = f.factType === 'SKILL' ? rules.mergeSkillStatus(null, f.status) : { status: f.status, needsClarification: false };
      const status = first.status;
      for (const e of evidence) e.observedStatus = f.status; // what was observed, before merging
      await CandidateFact.create(
        [
          {
            userId,
            factKey,
            factType: f.factType,
            subject: f.subject,
            statement: f.statement,
            status,
            competencies: f.competencies,
            needsClarification: first.needsClarification,
            evidence,
            confidence: rules.computeFactConfidence({ status, evidence }),
            statusHistory: [{ status, at: now, sessionObjectId }],
            sessionsObserved: [sessionObjectId],
            firstObservedAt: now,
            lastObservedAt: now,
          },
        ],
        { session: db }
      );
      written += 1;
      continue;
    }
    const { evidence: mergedEvidence, added } = rules.mergeEvidence(existing.evidence.map((e) => e.toObject?.() || e), evidence);
    if (!added) continue; // the same turn was already consolidated: idempotent no-op
    if (f.factType === 'SKILL') {
      const merged = rules.mergeSkillStatus(existing.status, f.status);
      if (merged.changed) {
        existing.statusHistory.push({ status: merged.status, at: now, sessionObjectId });
        if (existing.statusHistory.length > 20) existing.statusHistory.splice(0, existing.statusHistory.length - 20);
      }
      existing.status = merged.status;
      existing.needsClarification = merged.needsClarification || existing.needsClarification;
    } else if (f.factType === 'MISCONCEPTION' || f.factType === 'KNOWLEDGE_GAP') {
      // Observed again: still open (resolution only comes from a later demonstration).
      existing.resolved = false;
    }
    // Keep the newest statement but never drop the older evidence behind the old one.
    if (f.statement) existing.statement = f.statement;
    existing.evidence = mergedEvidence;
    existing.competencies = rules.unionBounded(existing.competencies, f.competencies, 10);
    if (!existing.sessionsObserved.some((s) => String(s) === String(sessionObjectId))) existing.sessionsObserved.push(sessionObjectId);
    existing.lastObservedAt = now;
    existing.confidence = rules.computeFactConfidence({ status: existing.status, evidence: existing.evidence });
    existing.version += 1;
    await existing.save({ session: db });
    written += 1;
  }

  // A demonstrated skill resolves an open misconception / gap about the same subject.
  const demonstrated = facts.filter((f) => f.factType === 'SKILL' && f.status === 'DEMONSTRATED').map((f) => rules.normalizeKey(f.subject));
  if (demonstrated.length) {
    await CandidateFact.updateMany(
      {
        userId,
        factType: { $in: ['MISCONCEPTION', 'KNOWLEDGE_GAP'] },
        factKey: { $in: demonstrated.flatMap((k) => [`MISCONCEPTION:${k}`, `KNOWLEDGE_GAP:${k}`]) },
      },
      { $set: { resolved: true, lastObservedAt: now } },
      { session: db }
    );
  }
  return written;
};

const writeEpisodes = async ({ userId, sessionObjectId, episodes, now, db }) => {
  let written = 0;
  for (const ep of episodes) {
    let doc = null;
    if (ep.existingEpisodeId) {
      doc = await CandidateEpisode.findOne({ _id: ep.existingEpisodeId, userId, sessionObjectId }).session(db);
    }
    const episodeKey = rules.episodeKeyOf(userId, sessionObjectId, ep.title);
    if (!doc) doc = await CandidateEpisode.findOne({ userId, episodeKey }).session(db);

    if (doc) {
      const before = doc.evidenceTurnNumbers.length;
      doc.evidenceTurnNumbers = [...new Set([...doc.evidenceTurnNumbers, ...ep.evidenceTurnNumbers])].sort((a, b) => a - b);
      if (doc.evidenceTurnNumbers.length === before) continue; // nothing new: idempotent
      doc.evidenceTurnIds = rules.unionBounded(doc.evidenceTurnIds.map(String), ep.evidenceTurnIds.map(String), 40);
      doc.summary = ep.summary; // latest consolidated summary; evidence keeps every source turn
      doc.events = rules.unionBounded(doc.events, ep.events, 12);
      doc.demonstratedConcepts = rules.unionBounded(doc.demonstratedConcepts, ep.demonstratedConcepts, 20);
      doc.unresolvedConcepts = rules.unionBounded(doc.unresolvedConcepts, ep.unresolvedConcepts, 20);
      doc.outcomes = rules.unionBounded(doc.outcomes, ep.outcomes, 8);
      doc.context.technologies = rules.unionBounded(doc.context.technologies, ep.technologies, 15);
      doc.context.competencies = rules.unionBounded(doc.context.competencies, ep.competencies, 8);
      doc.context.projectName = doc.context.projectName || ep.projectName;
      doc.importance = Math.max(doc.importance, ep.importance);
      doc.confidence = rules.computeEpisodeConfidence({ evidenceTurnNumbers: doc.evidenceTurnNumbers });
      doc.version += 1;
      await doc.save({ session: db });
    } else {
      [doc] = await CandidateEpisode.create(
        [
          {
            userId,
            sessionObjectId,
            episodeKey,
            episodeType: ep.episodeType,
            title: ep.title,
            summary: ep.summary,
            context: { domain: ep.domain, competencies: ep.competencies, projectName: ep.projectName, technologies: ep.technologies },
            events: ep.events,
            demonstratedConcepts: ep.demonstratedConcepts,
            unresolvedConcepts: ep.unresolvedConcepts,
            outcomes: ep.outcomes,
            evidenceTurnNumbers: ep.evidenceTurnNumbers,
            evidenceTurnIds: ep.evidenceTurnIds,
            importance: ep.importance,
            confidence: rules.computeEpisodeConfidence(ep),
            occurredAt: now,
          },
        ],
        { session: db }
      );
    }
    written += 1;

    // Connect experiences about the same project across interviews (both directions, bounded).
    if (doc.context.projectName) {
      const related = await CandidateEpisode.find({
        userId,
        _id: { $ne: doc._id },
        'context.projectName': new RegExp(`^${doc.context.projectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
      })
        .select('_id')
        .limit(MAX_RELATED)
        .session(db)
        .lean();
      if (related.length) {
        const ids = related.map((r) => r._id);
        await CandidateEpisode.updateOne({ _id: doc._id }, { $addToSet: { relatedEpisodeIds: { $each: ids } } }, { session: db });
        await CandidateEpisode.updateMany({ _id: { $in: ids } }, { $addToSet: { relatedEpisodeIds: doc._id } }, { session: db });
      }
    }
  }
  return written;
};

const writeProcedures = async ({ userId, sessionObjectId, procedures, now, db }) => {
  let written = 0;
  for (const p of procedures) {
    const procedureKey = rules.procedureKeyOf(p.domain, p.task);
    const observation = {
      sessionObjectId,
      steps: p.steps,
      verificationStatus: p.verificationStatus,
      evidenceTurnNumbers: p.evidenceTurnNumbers,
      observedAt: now,
    };
    const evidence = p.evidenceTurnNumbers.map((n, i) => ({ sessionObjectId, turnNumber: n, turnId: p.evidenceTurnIds[i] || null }));
    const existing = await CandidateProcedure.findOne({ userId, procedureKey }).session(db);
    if (!existing) {
      await CandidateProcedure.create(
        [
          {
            userId,
            procedureKey,
            procedureName: p.procedureName,
            domain: p.domain,
            task: p.task,
            trigger: p.trigger,
            steps: p.steps,
            toolsAndTechnologies: p.toolsAndTechnologies,
            alternatives: p.alternatives,
            outcome: p.outcome,
            limitations: p.limitations,
            evidence,
            observations: [observation],
            verificationStatus: p.verificationStatus,
            competencies: p.competencies,
            confidence: rules.computeProcedureConfidence({ observations: [observation], verificationStatus: p.verificationStatus }),
            lastObservedAt: now,
          },
        ],
        { session: db }
      );
      written += 1;
      continue;
    }
    const seen = new Set(existing.evidence.map((e) => `${e.sessionObjectId}|${e.turnNumber}`));
    const fresh = evidence.filter((e) => !seen.has(`${e.sessionObjectId}|${e.turnNumber}`));
    if (!fresh.length) continue; // already consolidated
    // Same session describing more of the workflow -> replace that session's observation;
    // a new interview -> a new observation. Older observations are preserved (bounded).
    const sameSession = existing.observations.findIndex((o) => String(o.sessionObjectId) === String(sessionObjectId));
    if (sameSession >= 0) existing.observations.splice(sameSession, 1, observation);
    else existing.observations.push(observation);
    if (existing.observations.length > 5) existing.observations.splice(0, existing.observations.length - 5);
    existing.steps = p.steps; // the most recent description in the candidate's own steps
    existing.trigger = p.trigger || existing.trigger;
    existing.outcome = p.outcome || existing.outcome;
    existing.toolsAndTechnologies = rules.unionBounded(existing.toolsAndTechnologies, p.toolsAndTechnologies, 15);
    existing.alternatives = rules.unionBounded(existing.alternatives, p.alternatives, 8);
    existing.limitations = rules.unionBounded(existing.limitations, p.limitations, 8);
    existing.competencies = rules.unionBounded(existing.competencies, p.competencies, 8);
    existing.evidence = [...existing.evidence, ...fresh].slice(-30);
    existing.verificationStatus = rules.maxVerification(existing.verificationStatus, p.verificationStatus);
    existing.confidence = rules.computeProcedureConfidence(existing);
    existing.lastObservedAt = now;
    existing.version += 1;
    await existing.save({ session: db });
    written += 1;
  }
  return written;
};

/** Resume skills enter semantic memory as RESUME_CLAIMED only, and never overwrite interview evidence. */
const seedResumeClaims = async ({ userId, session, db, now }) => {
  if (!session.candidateAnalysisId) return 0;
  const analysisDoc = await CandidateJobAnalysis.findById(session.candidateAnalysisId).lean();
  if (!analysisDoc) return 0;
  const cc = buildCandidateContext({ session, internalBlueprint: { competencies: [] }, analysisDoc });
  const skills = (cc.verifiedSkills || []).map((s) => s.name).filter(Boolean).slice(0, 40);
  let seeded = 0;
  for (const name of skills) {
    const res = await CandidateFact.updateOne(
      { userId, factKey: rules.factKeyOf('SKILL', name) },
      {
        $setOnInsert: {
          userId,
          factKey: rules.factKeyOf('SKILL', name),
          factType: 'SKILL',
          subject: name,
          statement: 'Listed on the resume.',
          status: 'RESUME_CLAIMED',
          confidence: rules.computeFactConfidence({ status: 'RESUME_CLAIMED', evidence: [] }),
          evidence: [{ sourceType: 'RESUME', sessionObjectId: session._id, quote: '', observedStatus: 'RESUME_CLAIMED', observedAt: now }],
          statusHistory: [{ status: 'RESUME_CLAIMED', at: now, sessionObjectId: session._id }],
          firstObservedAt: now,
          lastObservedAt: now,
        },
      },
      { upsert: true, session: db }
    );
    seeded += res.upsertedCount || 0;
  }
  return seeded;
};

/* ------------------------------------------------------------------ model rollup */

/** Rebuild the per-candidate Candidate Intelligence Model from its facts (deterministic). */
const rebuildCandidateModel = async (userId, { sessionEntry = null } = {}) => {
  const facts = await CandidateFact.find({ userId }).sort({ lastObservedAt: -1 }).limit(2000).lean();
  const [episodes, procedures] = await Promise.all([
    CandidateEpisode.countDocuments({ userId }),
    CandidateProcedure.countDocuments({ userId }),
  ]);
  const skills = facts.filter((f) => f.factType === 'SKILL');
  const byStatus = {};
  for (const f of skills) byStatus[f.status] = (byStatus[f.status] || 0) + 1;
  const comp = new Map();
  const bump = (name, field, at) => {
    const key = String(name).trim();
    if (!key) return;
    const c = comp.get(key) || { competency: key, demonstrated: 0, partiallyDemonstrated: 0, described: 0, claimedOnly: 0, knowledgeGaps: 0, misconceptions: 0, lastObservedAt: null };
    c[field] += 1;
    if (!c.lastObservedAt || at > c.lastObservedAt) c.lastObservedAt = at;
    comp.set(key, c);
  };
  for (const f of facts) {
    const field =
      f.factType === 'KNOWLEDGE_GAP'
        ? 'knowledgeGaps'
        : f.factType === 'MISCONCEPTION'
          ? 'misconceptions'
          : f.status === 'DEMONSTRATED'
            ? 'demonstrated'
            : f.status === 'PARTIALLY_DEMONSTRATED'
              ? 'partiallyDemonstrated'
              : ['EXPERIENCE_DESCRIBED', 'CANDIDATE_CONFIRMED'].includes(f.status)
                ? 'described'
                : f.status === 'RESUME_CLAIMED'
                  ? 'claimedOnly'
                  : null;
    if (!field || (['KNOWLEDGE_GAP', 'MISCONCEPTION'].includes(f.factType) && f.resolved)) continue;
    for (const c of f.competencies || []) bump(c, field, f.lastObservedAt);
  }
  const names = (pred) => skills.filter(pred).map((f) => f.subject).slice(0, 60);
  const set = {
    'profile.careerInterests': facts.filter((f) => f.factType === 'CAREER_INTEREST').map((f) => f.subject).slice(0, 20),
    'profile.experienceSummary': facts.filter((f) => f.factType === 'EXPERIENCE').map((f) => f.statement || f.subject).slice(0, 20),
    'skills.byStatus': byStatus,
    'skills.demonstrated': names((f) => f.status === 'DEMONSTRATED'),
    'skills.partiallyDemonstrated': names((f) => f.status === 'PARTIALLY_DEMONSTRATED'),
    'skills.unverified': names((f) => ['RESUME_CLAIMED', 'CANDIDATE_CONFIRMED', 'NOT_ESTABLISHED'].includes(f.status)),
    knowledgeGaps: facts.filter((f) => f.factType === 'KNOWLEDGE_GAP' && !f.resolved).map((f) => f.subject).slice(0, 40),
    misconceptions: facts.filter((f) => f.factType === 'MISCONCEPTION' && !f.resolved).map((f) => f.subject).slice(0, 40),
    projects: facts.filter((f) => f.factType === 'PROJECT').map((f) => f.subject).slice(0, 30),
    competencies: [...comp.values()].slice(0, 40),
    openClarificationFactIds: facts.filter((f) => f.needsClarification).map((f) => f._id).slice(0, 30),
    counts: { facts: facts.length, episodes, procedures },
    lastConsolidatedAt: new Date(),
  };
  const update = { $set: set, $inc: { version: 1 }, $setOnInsert: { userId } };
  await CandidateInterviewModel.updateOne({ userId }, update, { upsert: true });
  if (sessionEntry) {
    await CandidateInterviewModel.updateOne({ userId }, { $pull: { sessionsConsolidated: { sessionObjectId: sessionEntry.sessionObjectId } } });
    await CandidateInterviewModel.updateOne(
      { userId },
      {
        $push: { sessionsConsolidated: { $each: [sessionEntry], $slice: -50 } },
        ...(sessionEntry.targetRole ? { $addToSet: { 'profile.targetRoles': sessionEntry.targetRole } } : {}),
      }
    );
  }
  return CandidateInterviewModel.findOne({ userId }).lean();
};

/* ------------------------------------------------------------------ job */

/**
 * Process one claimed job until every currently persisted turn is consolidated.
 * @returns {Promise<{ batches: number, finalized: boolean, totals: object }>}
 */
const processConsolidationJob = async (job, { extractor = null, maxTurns = env.CANDIDATE_MEMORY_MAX_TURNS_PER_EXTRACTION } = {}) => {
  const session = await InterviewSession.findById(job.sessionObjectId).lean();
  if (!session) {
    const err = new Error('Session not found for memory consolidation');
    err.code = 'SESSION_NOT_FOUND';
    err.retryable = false;
    throw err;
  }
  if (session.userId !== job.userId) {
    // Ownership integrity: never write one user's turns into another user's memory.
    const err = new Error('Job user does not own the session');
    err.code = 'OWNERSHIP_MISMATCH';
    err.retryable = false;
    throw err;
  }
  const tombstone = await CandidateInterviewModel.findOne({ userId: job.userId }).select('memoryDeletedAt').lean();
  if (tombstone?.memoryDeletedAt && new Date(session.createdAt) <= new Date(tombstone.memoryDeletedAt)) {
    // The candidate deleted their memory after this session started: never learn from it.
    return { batches: 0, finalized: true, skipped: 'MEMORY_DELETED', totals: {}, consolidatedThroughTurn: job.consolidatedThroughTurn };
  }
  if (job.requestedAt) {
    const delay = Date.now() - new Date(job.requestedAt).getTime();
    recordDuration('memory.consolidation.queue_delay', delay);
  }

  const memExtractor = extractor || createMemoryExtractor();
  const competencies = await loadBlueprintCompetencies(session);
  const competencyNameById = new Map(competencies.map((c) => [c.competencyId, c.name]));
  const userId = job.userId;
  const sessionObjectId = session._id;
  const totals = { episodes: 0, facts: 0, procedures: 0, dropped: 0, turns: 0, extractionMs: 0, resumeSeeded: 0 };
  let cursor = Number(job.consolidatedThroughTurn) || 0;
  let batches = 0;

  for (;;) {
    const { turns, contextTurn } = await loadBatch(session, cursor, maxTurns);
    if (!turns.length) break;
    const end = turns[turns.length - 1].turnNumber;
    const candidateTurns = turns.filter(isEligibleCandidateTurn);
    const now = new Date();

    let validated = { facts: [], episodes: [], procedures: [], dropped: {} };
    let extractionMs = 0;
    if (candidateTurns.length) {
      // Each candidate turn knows the interviewer question it answered (grounding for subjects).
      let lastQuestion = contextTurn ? turnText(contextTurn) : '';
      const promptTurns = [];
      if (contextTurn) promptTurns.push({ turnNumber: contextTurn.turnNumber, speaker: 'AI', text: turnText(contextTurn), contextOnly: true });
      for (const t of turns) {
        if (t.speaker === 'AI') {
          lastQuestion = turnText(t);
          promptTurns.push({ turnNumber: t.turnNumber, speaker: 'AI', text: lastQuestion });
        } else if (isEligibleCandidateTurn(t)) {
          promptTurns.push({
            turnNumber: t.turnNumber,
            speaker: 'CANDIDATE',
            text: turnText(t),
            turnId: t._id,
            competencyName: competencyNameById.get(t.competencyId) || null,
            answersQuestion: lastQuestion,
          });
        }
      }
      const existingEpisodes = (await CandidateEpisode.find({ userId, sessionObjectId }).select('_id title summary').lean()).map((e) => ({
        episodeId: String(e._id),
        title: e.title,
        summary: e.summary.slice(0, 300),
      }));
      const stop = startTimer('memory.extraction.batch');
      validated = await memExtractor.extract({
        requestId: `cim_${sessionObjectId}_${cursor}_${end}`,
        targetRole: session.targetRole,
        competencies,
        existingEpisodes,
        turns: promptTurns,
      });
      extractionMs = stop();
    }

    const cursorBefore = cursor;
    const counts = await withTransaction(async (db) => {
      const seeded = cursorBefore === 0 ? await seedResumeClaims({ userId, session, db, now }) : 0;
      const facts = await writeFacts({ userId, sessionObjectId, facts: validated.facts, now, db });
      const episodes = await writeEpisodes({ userId, sessionObjectId, episodes: validated.episodes, now, db });
      const procedures = await writeProcedures({ userId, sessionObjectId, procedures: validated.procedures, now, db });
      const droppedCount = Object.values(validated.dropped || {}).reduce((a, b) => a + b, 0);
      // Fenced cursor advance: only the current lease holder, only from the cursor it read.
      const moved = await MemoryConsolidationJob.updateOne(
        {
          _id: job._id,
          status: 'PROCESSING',
          lockedBy: job.lockedBy,
          lockedAt: job.lockedAt,
          consolidatedThroughTurn: cursorBefore,
        },
        {
          $set: { consolidatedThroughTurn: end, 'stats.lastExtractionMs': Math.round(extractionMs) },
          $inc: {
            'stats.batches': 1,
            'stats.turnsProcessed': turns.length,
            'stats.episodes': episodes,
            'stats.facts': facts,
            'stats.procedures': procedures,
            'stats.droppedUnverified': droppedCount,
          },
        },
        db ? { session: db } : {}
      );
      if (moved.modifiedCount !== 1) throw new LeaseLostError();
      return { seeded, facts, episodes, procedures, droppedCount };
    });

    cursor = end;
    batches += 1;
    totals.facts += counts.facts;
    totals.episodes += counts.episodes;
    totals.procedures += counts.procedures;
    totals.dropped += counts.droppedCount;
    totals.resumeSeeded += counts.seeded;
    totals.turns += turns.length;
    totals.extractionMs += extractionMs;
  }

  const fresh = await InterviewSession.findById(session._id).select('status totalTurnCount').lean();
  const finalized = Boolean(fresh && TERMINAL.has(fresh.status) && cursor >= (fresh.totalTurnCount || 0));
  if (finalized) {
    await MemoryConsolidationJob.updateOne({ _id: job._id, lockedBy: job.lockedBy, lockedAt: job.lockedAt }, { $set: { finalized: true } });
  }
  if (batches > 0 || finalized) {
    await rebuildCandidateModel(userId, {
      sessionEntry: {
        sessionObjectId,
        targetRole: session.targetRole || null,
        consolidatedThroughTurn: cursor,
        finalized,
        consolidatedAt: new Date(),
      },
    });
  }
  return { batches, finalized, totals, consolidatedThroughTurn: cursor };
};

module.exports = {
  processConsolidationJob,
  rebuildCandidateModel,
  seedResumeClaims,
  writeFacts,
  writeEpisodes,
  writeProcedures,
  isEligibleCandidateTurn,
  LeaseLostError,
};
