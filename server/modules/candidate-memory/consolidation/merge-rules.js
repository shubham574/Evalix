const crypto = require('crypto');

/**
 * Pure, deterministic memory-update rules. No LLM output decides a status transition or a
 * confidence value: the model proposes an observation, these rules merge it with history.
 */
const normalizeKey = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 100);

const factKeyOf = (factType, subject) => `${factType}:${normalizeKey(subject)}`;
const procedureKeyOf = (domain, task) => `${normalizeKey(domain)}:${normalizeKey(task)}`;
const episodeKeyOf = (userId, sessionObjectId, title) =>
  crypto.createHash('sha256').update(`${userId}|${sessionObjectId}|${normalizeKey(title)}`).digest('hex').slice(0, 32);

// Positive evidence ladder. CONTRADICTED / CONFLICTED are handled separately.
const RANK = {
  RESUME_CLAIMED: 0,
  NOT_ESTABLISHED: 0.5,
  CANDIDATE_CONFIRMED: 1,
  EXPERIENCE_DESCRIBED: 2,
  PARTIALLY_DEMONSTRATED: 3,
  DEMONSTRATED: 4,
};
const isPositiveInterviewStatus = (s) => (RANK[s] ?? -1) >= 1;

/**
 * Merge a newly observed SKILL status into the stored one.
 * - Higher positive evidence wins; it is never downgraded by a weaker later observation
 *   (a later weaker answer does not erase an earlier demonstration — both stay in evidence).
 * - CONTRADICTED after positive INTERVIEW evidence -> CONFLICTED (needs clarification).
 * - CONTRADICTED when only the resume claimed it -> CONTRADICTED (needs clarification).
 * - CONTRADICTED with no earlier claim at all -> NOT_ESTABLISHED (nothing to contradict).
 * - Positive evidence after CONTRADICTED/CONFLICTED -> CONFLICTED: we keep asking, never
 *   silently pick a side.
 * @returns {{ status: string, needsClarification: boolean, changed: boolean }}
 */
const mergeSkillStatus = (current, incoming) => {
  if (!current) {
    // "I have not used X" with nothing earlier to contradict is an honest absence, not a
    // contradiction and not a weakness: record it as NOT_ESTABLISHED, no clarification.
    if (incoming === 'CONTRADICTED') return { status: 'NOT_ESTABLISHED', needsClarification: false, changed: true };
    return { status: incoming, needsClarification: false, changed: true };
  }
  if (incoming === 'CONTRADICTED') {
    if (current === 'CONTRADICTED' || current === 'CONFLICTED') return { status: current, needsClarification: true, changed: false };
    if (isPositiveInterviewStatus(current)) return { status: 'CONFLICTED', needsClarification: true, changed: true };
    if (current === 'NOT_ESTABLISHED') return { status: current, needsClarification: false, changed: false };
    return { status: 'CONTRADICTED', needsClarification: true, changed: true };
  }
  if (current === 'CONTRADICTED' || current === 'CONFLICTED') {
    if (isPositiveInterviewStatus(incoming)) return { status: 'CONFLICTED', needsClarification: true, changed: current !== 'CONFLICTED' };
    return { status: current, needsClarification: true, changed: false };
  }
  const next = (RANK[incoming] ?? 0) > (RANK[current] ?? 0) ? incoming : current;
  return { status: next, needsClarification: false, changed: next !== current };
};

const STATUS_BASE = {
  RESUME_CLAIMED: 0.3,
  NOT_ESTABLISHED: 0.3,
  CANDIDATE_CONFIRMED: 0.45,
  EXPERIENCE_DESCRIBED: 0.55,
  PARTIALLY_DEMONSTRATED: 0.6,
  DEMONSTRATED: 0.75,
  CONTRADICTED: 0.4,
  CONFLICTED: 0.3,
  OBSERVED: 0.5,
};

/**
 * Confidence = how well-supported the STORED statement is, from evidence alone:
 * base by status, + 0.05 per additional independent interview that supports it (max +0.15),
 * + 0.05 when at least one verbatim quote backs it. Never derived from LLM self-confidence,
 * and recency does not raise it.
 */
const computeFactConfidence = ({ status, evidence = [] }) => {
  const interviewEvidence = evidence.filter((e) => e.sourceType !== 'RESUME' && e.sourceType !== 'CANDIDATE_CORRECTION');
  const sessions = new Set(interviewEvidence.map((e) => String(e.sessionObjectId)));
  const extraSessions = Math.max(0, sessions.size - 1);
  const quoted = interviewEvidence.some((e) => e.quote) ? 0.05 : 0;
  const value = (STATUS_BASE[status] ?? 0.4) + Math.min(0.15, 0.05 * extraSessions) + quoted;
  return Math.round(Math.min(0.95, value) * 100) / 100;
};

const computeEpisodeConfidence = ({ evidenceTurnNumbers = [] }) =>
  Math.round(Math.min(0.9, 0.5 + 0.1 * Math.min(4, evidenceTurnNumbers.length - 1)) * 100) / 100;

const computeProcedureConfidence = ({ observations = [], verificationStatus }) => {
  const base = verificationStatus === 'DEMONSTRATED' ? 0.7 : 0.5;
  return Math.round(Math.min(0.9, base + 0.1 * Math.max(0, observations.length - 1)) * 100) / 100;
};

const VERIFICATION_RANK = { UNVERIFIED: 0, DESCRIBED: 1, DEMONSTRATED: 2 };
const maxVerification = (a, b) => ((VERIFICATION_RANK[b] ?? 0) > (VERIFICATION_RANK[a] ?? 0) ? b : a);

const unionBounded = (a = [], b = [], max = 30) => {
  const seen = new Set();
  const out = [];
  for (const v of [...a, ...b]) {
    const k = String(v).toLowerCase().trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out.slice(-max);
};

/** Evidence de-duplicated by (session, turn, source): re-processing the same turn is a no-op. */
const mergeEvidence = (existing = [], incoming = [], max = 12) => {
  const key = (e) => `${e.sourceType || 'INTERVIEW_TURN'}|${String(e.sessionObjectId || '')}|${e.turnNumber ?? ''}`;
  const seen = new Set(existing.map(key));
  const added = [];
  for (const e of incoming) {
    const k = key(e);
    if (seen.has(k)) continue;
    seen.add(k);
    added.push(e);
  }
  const all = [...existing, ...added];
  // Keep the oldest 4 (provenance of the original claim) and the newest; contradictions keep
  // both sides because they come from different turns.
  const kept = all.length <= max ? all : [...all.slice(0, 4), ...all.slice(-(max - 4))];
  return { evidence: kept, added: added.length };
};

module.exports = {
  normalizeKey,
  factKeyOf,
  procedureKeyOf,
  episodeKeyOf,
  mergeSkillStatus,
  computeFactConfidence,
  computeEpisodeConfidence,
  computeProcedureConfidence,
  maxVerification,
  unionBounded,
  mergeEvidence,
  RANK,
};
