/**
 * Deterministic guard between the LLM's proposals and long-term memory. Nothing is stored
 * unless it is grounded in the candidate's own finalised words:
 *
 *  - every cited turn must be a CANDIDATE turn in the batch (not an interviewer turn, not a
 *    turn from another session, not an invented number);
 *  - every fact quote must occur in that turn (normalised: case, punctuation, whitespace);
 *  - a SKILL / PROJECT subject must actually be mentioned in the cited turns or the question
 *    they answered (blocks "the candidate knows Kubernetes" when nobody said Kubernetes);
 *  - procedure steps must each cite a candidate turn, and tools must be mentioned;
 *  - contact details are redacted from anything stored.
 * Everything dropped is counted, so extraction quality is measurable.
 */
const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const squash = (s) => norm(s).replace(/\s/g, '');

const STOP = new Set(['the', 'and', 'for', 'with', 'using', 'use', 'based', 'skill', 'skills', 'knowledge', 'experience', 'basic', 'basics', 'of', 'in', 'on', 'to', 'a', 'an']);

/** Is `subject` mentioned in `text`? Whole-phrase (spacing-insensitive) or a significant token. */
const mentions = (text, subject) => {
  const t = norm(text);
  const subj = norm(subject);
  if (!subj) return false;
  if (` ${t} `.includes(` ${subj} `)) return true;
  if (squash(subject).length >= 3 && t.replace(/\s/g, '').includes(squash(subject))) return true;
  const tokens = subj.split(' ').filter((w) => w.length >= 3 && !STOP.has(w));
  if (!tokens.length) return false;
  const words = new Set(t.split(' '));
  // Every significant token must appear ("event management app" needs both "event" and "management").
  return tokens.every((w) => words.has(w) || words.has(`${w}s`) || (w.endsWith('s') && words.has(w.slice(0, -1))));
};

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE = /(?:\+?\d[\s-]?){9,14}\d/g;
const redact = (s) => (typeof s === 'string' ? s.replace(EMAIL, '[redacted]').replace(PHONE, '[redacted]') : s);
const redactList = (arr) => (arr || []).map(redact);

/**
 * @param {object} extraction  output of parseExtraction()
 * @param {{ turns: Array<{turnNumber:number, speaker:string, text:string, turnId:any, answersQuestion?:string}>,
 *           existingEpisodeIds?: string[], competencyNameById?: Map<string,string> }} ctx
 */
const validateExtraction = (extraction, { turns, existingEpisodeIds = [], competencyNameById = new Map() }) => {
  const candidateTurns = new Map(turns.filter((t) => t.speaker === 'CANDIDATE').map((t) => [Number(t.turnNumber), t]));
  const existing = new Set(existingEpisodeIds.map(String));
  const dropped = { episodes: 0, facts: 0, procedures: 0, evidence: 0, steps: 0, tools: 0 };
  const competencyNames = (ids) => [...new Set((ids || []).map((id) => competencyNameById.get(id) || null).filter(Boolean))];
  const contextText = (turnNumbers) =>
    turnNumbers.map((n) => `${candidateTurns.get(n)?.text || ''} ${candidateTurns.get(n)?.answersQuestion || ''}`).join(' ');

  // ---- facts
  const facts = [];
  for (const f of extraction.facts || []) {
    const evidence = [];
    for (const e of f.evidence) {
      const turn = candidateTurns.get(Number(e.turnNumber));
      if (!turn || !norm(turn.text).includes(norm(e.quote)) || norm(e.quote).length < 3) {
        dropped.evidence += 1;
        continue;
      }
      evidence.push({ turnNumber: turn.turnNumber, turnId: turn.turnId, quote: redact(e.quote).slice(0, 300) });
    }
    const grounded =
      evidence.length > 0 &&
      (!['SKILL', 'PROJECT'].includes(f.factType) || mentions(contextText(evidence.map((e) => e.turnNumber)), f.subject));
    if (!grounded) {
      dropped.facts += 1;
      continue;
    }
    if (f.factType === 'SKILL' && !f.status) {
      dropped.facts += 1;
      continue;
    }
    facts.push({
      factType: f.factType,
      subject: redact(f.subject),
      statement: redact(f.statement || ''),
      status: f.factType === 'SKILL' ? f.status : 'OBSERVED',
      competencies: competencyNames(f.competencyIds),
      evidence,
    });
  }

  // ---- episodes
  const episodes = [];
  for (const ep of extraction.episodes || []) {
    const turnNumbers = [...new Set(ep.evidenceTurnNumbers.map(Number))].filter((n) => candidateTurns.has(n));
    if (!turnNumbers.length) {
      dropped.episodes += 1;
      continue;
    }
    const text = contextText(turnNumbers);
    const technologies = (ep.technologies || []).filter((t) => mentions(text, t));
    dropped.tools += (ep.technologies || []).length - technologies.length;
    episodes.push({
      existingEpisodeId: ep.existingEpisodeId && existing.has(String(ep.existingEpisodeId)) ? String(ep.existingEpisodeId) : null,
      episodeType: ep.episodeType,
      title: redact(ep.title),
      summary: redact(ep.summary),
      domain: ep.domain || null,
      competencies: competencyNames(ep.competencyIds),
      projectName: ep.projectName && mentions(text, ep.projectName) ? redact(ep.projectName) : null,
      technologies,
      events: redactList(ep.events),
      demonstratedConcepts: ep.demonstratedConcepts || [],
      unresolvedConcepts: ep.unresolvedConcepts || [],
      outcomes: redactList(ep.outcomes),
      evidenceTurnNumbers: turnNumbers.sort((a, b) => a - b),
      evidenceTurnIds: turnNumbers.map((n) => candidateTurns.get(n).turnId).filter(Boolean),
      importance: ep.importance,
    });
  }

  // ---- procedures
  const procedures = [];
  for (const p of extraction.procedures || []) {
    const steps = [];
    for (const s of [...p.steps].sort((a, b) => a.order - b.order)) {
      if (!candidateTurns.has(Number(s.evidenceTurnNumber))) {
        dropped.steps += 1;
        continue;
      }
      steps.push({
        order: steps.length + 1,
        action: redact(s.action),
        explanation: s.explanation ? redact(s.explanation) : null,
        toolUsed: s.toolUsed && mentions(candidateTurns.get(Number(s.evidenceTurnNumber)).text, s.toolUsed) ? s.toolUsed : null,
        decisionPoint: s.decisionPoint ? redact(s.decisionPoint) : null,
        evidenceTurnNumber: Number(s.evidenceTurnNumber),
      });
    }
    // A procedure is an ordered workflow: fewer than two grounded steps is not one.
    if (steps.length < 2) {
      dropped.procedures += 1;
      continue;
    }
    const turnNumbers = [...new Set(steps.map((s) => s.evidenceTurnNumber))];
    const text = contextText(turnNumbers);
    const tools = (p.toolsAndTechnologies || []).filter((t) => mentions(text, t));
    dropped.tools += (p.toolsAndTechnologies || []).length - tools.length;
    procedures.push({
      procedureName: redact(p.procedureName),
      domain: p.domain,
      task: redact(p.task),
      trigger: redact(p.trigger || ''),
      steps,
      toolsAndTechnologies: tools,
      alternatives: redactList(p.alternatives),
      outcome: p.outcome ? redact(p.outcome) : null,
      limitations: redactList(p.limitations),
      verificationStatus: p.verificationStatus,
      competencies: competencyNames(p.competencyIds),
      evidenceTurnNumbers: turnNumbers,
      evidenceTurnIds: turnNumbers.map((n) => candidateTurns.get(n).turnId).filter(Boolean),
    });
  }

  return { facts, episodes, procedures, dropped };
};

module.exports = { validateExtraction, mentions, norm, redact };
