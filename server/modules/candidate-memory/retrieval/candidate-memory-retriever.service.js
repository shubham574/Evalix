const env = require('../../../config/env');
const { startTimer } = require('../../common/observability/metrics');
const { buildCandidateContext } = require('../../interview-orchestrator/context/candidate-context-builder');
const { CandidateFact } = require('../models/candidateFact.model');
const { CandidateEpisode } = require('../models/candidateEpisode.model');
const { CandidateProcedure } = require('../models/candidateProcedure.model');
const { CandidateInterviewModel } = require('../models/candidateInterviewModel.model');

/**
 * Bounded, relevance-ranked retrieval of long-term memory for a NEW interview.
 *
 * Structured MongoDB queries (all on { userId, ... } indexes) + deterministic scoring:
 *   score = 0.6 * relevance (term overlap with role, blueprint competencies, job requirements,
 *           candidate skills) + 0.25 * evidence strength (confidence / importance)
 *           + 0.15 * recency (half-life ~4 months)
 * Items with ZERO relevance are never sent, however recent or confident. No vector database:
 * at today's volume (tens to hundreds of items per candidate) exact term overlap is cheaper,
 * explainable and testable; see docs for when Atlas Vector Search would be worth it.
 * Only the requesting user's documents are ever queried.
 */
const WORD = /[\p{L}\p{N}][\p{L}\p{N}.+#-]*/gu;
const STOP = new Set(['and', 'the', 'for', 'with', 'from', 'into', 'about', 'using', 'experience', 'knowledge', 'skills', 'skill', 'engineer', 'engineering', 'developer', 'development', 'software', 'senior', 'junior', 'mid', 'level', 'role', 'basic', 'basics', 'interview', 'candidate', 'question', 'questions', 'general', 'design']);

const tokens = (text) => {
  const out = new Set();
  for (const m of String(text || '').toLowerCase().matchAll(WORD)) {
    const w = m[0].replace(/[.-]+$/, '');
    if (w.length >= 2 && !STOP.has(w)) out.add(w);
  }
  return out;
};

const overlap = (itemTokens, terms) => {
  let hits = 0;
  for (const t of itemTokens) if (terms.has(t)) hits += 1;
  return hits;
};

const recency = (date, now) => {
  const days = Math.max(0, (now - new Date(date || now).getTime()) / 86400000);
  return Math.exp(-days / 120);
};

const month = (d) => (d ? new Date(d).toISOString().slice(0, 7) : null);
const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The vocabulary of the upcoming interview. */
const buildTerms = ({ blueprint, analysisDoc, targetRole }) => {
  const parts = [targetRole || blueprint?.targetRole || ''];
  for (const c of blueprint?.competencies || []) parts.push(c.name || c.title || '', c.description || '');
  if (analysisDoc) {
    try {
      const cc = buildCandidateContext({ session: { targetRole }, internalBlueprint: { competencies: blueprint?.competencies || [] }, analysisDoc });
      for (const r of cc.jobRequirements || []) parts.push(r.name || '');
      for (const s of cc.verifiedSkills || []) parts.push(s.name || '');
    } catch {
      /* analysis shape unknown: role + competencies are enough */
    }
  }
  return tokens(parts.join(' '));
};

const TAKE_FACT_STATUSES = new Set(['DEMONSTRATED', 'PARTIALLY_DEMONSTRATED', 'EXPERIENCE_DESCRIBED', 'CANDIDATE_CONFIRMED', 'CONTRADICTED', 'CONFLICTED', 'OBSERVED']);

const rank = (items, scoreOf) =>
  items
    .map((item) => ({ item, ...scoreOf(item) }))
    .filter((x) => x.relevance > 0)
    .sort((a, b) => b.score - a.score);

/**
 * @param {{ userId: string, blueprint?: object, analysisDoc?: object, targetRole?: string, now?: Date,
 *           limits?: { facts?: number, episodes?: number, procedures?: number, maxChars?: number } }} args
 * @returns {Promise<{ context: object|null, stats: object }>}
 */
const retrieveCandidateMemory = async ({ userId, blueprint = null, analysisDoc = null, targetRole = null, now = new Date(), limits = {} }) => {
  if (!userId) throw new Error('retrieveCandidateMemory requires userId');
  const L = {
    facts: limits.facts ?? env.CANDIDATE_MEMORY_RETRIEVAL_MAX_FACTS,
    episodes: limits.episodes ?? env.CANDIDATE_MEMORY_RETRIEVAL_MAX_EPISODES,
    procedures: limits.procedures ?? env.CANDIDATE_MEMORY_RETRIEVAL_MAX_PROCEDURES,
    maxChars: limits.maxChars ?? env.CANDIDATE_MEMORY_RETRIEVAL_MAX_CHARS,
  };
  const stop = startTimer('memory.retrieval');
  const terms = buildTerms({ blueprint, analysisDoc, targetRole });
  const t = now.getTime();

  const [facts, episodes, procedures, model] = await Promise.all([
    CandidateFact.find({ userId, status: { $ne: 'RESUME_CLAIMED' } }).sort({ lastObservedAt: -1 }).limit(400).lean(),
    CandidateEpisode.find({ userId }).sort({ occurredAt: -1 }).limit(200).lean(),
    CandidateProcedure.find({ userId }).sort({ lastObservedAt: -1 }).limit(100).lean(),
    CandidateInterviewModel.findOne({ userId }).select('sessionsConsolidated').lean(),
  ]);

  const rankedFacts = rank(
    facts.filter((f) => TAKE_FACT_STATUSES.has(f.status) && !(['MISCONCEPTION', 'KNOWLEDGE_GAP'].includes(f.factType) && f.resolved)),
    (f) => {
      const rel = overlap(tokens(`${f.subject} ${(f.competencies || []).join(' ')}`), terms);
      return { relevance: rel, score: 0.6 * Math.min(1, rel / 2) + 0.25 * (f.confidence || 0) + 0.15 * recency(f.lastObservedAt, t) };
    }
  );
  const rankedEpisodes = rank(episodes, (e) => {
    const rel = overlap(tokens(`${e.title} ${(e.context?.technologies || []).join(' ')} ${(e.context?.competencies || []).join(' ')} ${e.context?.domain || ''} ${(e.demonstratedConcepts || []).join(' ')}`), terms);
    return { relevance: rel, score: 0.6 * Math.min(1, rel / 3) + 0.25 * ((e.importance || 3) / 5) + 0.15 * recency(e.occurredAt, t) };
  });
  const rankedProcedures = rank(procedures, (p) => {
    const rel = overlap(tokens(`${p.procedureName} ${p.domain} ${p.task} ${(p.toolsAndTechnologies || []).join(' ')} ${(p.competencies || []).join(' ')}`), terms);
    return { relevance: rel, score: 0.6 * Math.min(1, rel / 2) + 0.25 * (p.confidence || 0) + 0.15 * recency(p.lastObservedAt, t) };
  });

  const clarifications = rankedFacts.filter((x) => x.item.needsClarification).slice(0, 3);
  const knowledge = rankedFacts.filter((x) => !x.item.needsClarification).slice(0, L.facts);
  const noteOf = (f) => (f.candidateCorrection?.text ? `Candidate's own correction: ${clip(f.candidateCorrection.text, 160)}` : clip(f.statement, 140));

  const context = {
    retrievedAt: now.toISOString(),
    previousInterviews: (model?.sessionsConsolidated || []).length,
    knowledge: knowledge.map(({ item: f }) => ({
      type: f.factType,
      subject: f.subject,
      status: f.status,
      note: noteOf(f),
      lastSeen: month(f.lastObservedAt),
      factId: String(f._id),
    })),
    openClarifications: clarifications.map(({ item: f }) => ({
      subject: f.subject,
      status: f.status,
      note: noteOf(f) || 'Earlier statements disagree.',
      factId: String(f._id),
    })),
    episodes: rankedEpisodes.slice(0, L.episodes).map(({ item: e }) => ({
      title: e.title,
      type: e.episodeType,
      summary: e.candidateCorrection?.text ? `Candidate's own correction: ${clip(e.candidateCorrection.text, 200)}` : clip(e.summary, 240),
      technologies: (e.context?.technologies || []).slice(0, 5),
      unresolved: (e.unresolvedConcepts || []).slice(0, 3),
      when: month(e.occurredAt),
      episodeId: String(e._id),
    })),
    procedures: rankedProcedures.slice(0, L.procedures).map(({ item: p }) => ({
      name: p.procedureName,
      task: clip(p.task, 120),
      steps: (p.steps || []).slice(0, 6).map((s) => `${s.order}. ${clip(s.action, 90)}`),
      status: p.verificationStatus,
      procedureId: String(p._id),
    })),
  };

  // Hard character budget for the LLM context. Trim in stages so no single kind of memory
  // crowds out the others: facts first down to 6, then episodes to 2, procedures to 1, then
  // facts to 3, episodes to 1, and only then anything (lowest-ranked item of each list first).
  const size = () => JSON.stringify(context).length;
  const floors = [['knowledge', 6], ['episodes', 2], ['procedures', 1], ['knowledge', 3], ['episodes', 1], ['openClarifications', 1], ['procedures', 0], ['knowledge', 0], ['episodes', 0], ['openClarifications', 0]];
  for (const [key, floor] of floors) {
    while (size() > L.maxChars && context[key].length > floor) context[key].pop();
  }

  const empty = !context.knowledge.length && !context.episodes.length && !context.procedures.length && !context.openClarifications.length;
  const ms = stop({ empty });
  return {
    context: empty ? null : context,
    stats: {
      ms,
      chars: empty ? 0 : size(),
      considered: { facts: facts.length, episodes: episodes.length, procedures: procedures.length },
      relevant: { facts: rankedFacts.length, episodes: rankedEpisodes.length, procedures: rankedProcedures.length },
      selected: {
        facts: context.knowledge.length,
        clarifications: context.openClarifications.length,
        episodes: context.episodes.length,
        procedures: context.procedures.length,
      },
      terms: terms.size,
    },
  };
};

module.exports = { retrieveCandidateMemory, buildTerms, tokens };
