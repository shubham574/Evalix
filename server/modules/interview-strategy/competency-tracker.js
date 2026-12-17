const { LIMITS } = require('./strategy-state.schema');

/**
 * Evidence-based competency progress (pure functions, no I/O, no LLM).
 *
 * Coverage measures HOW MUCH evidence about a competency has been gathered, not how good the
 * candidate is: a "don't know" is still evidence that the area was assessed. Ability-related
 * facts live in the concept lists, kept apart from coverage so a weak area is explored, not
 * silently written off.
 *
 * Rules:
 *  - only finalised candidate answers count (transcriptStatus FINAL / CONFIRMED, or none for
 *    typed text); partial / empty transcripts are ignored;
 *  - resume claims and earlier interviews (priorSignal) never add coverage;
 *  - only concepts the interviewer actually asked about can become "unresolved" (the planner's
 *    missingConcepts are relative to the question asked); unasked concepts are never gaps;
 *  - low-confidence understanding (unclear audio / answer) is recorded at half weight and
 *    never as demonstrated;
 *  - contradictions and corrections are preserved, never overwritten.
 */
const COUNTABLE_INTENTS = new Set(['ANSWER', 'PARTIAL_ANSWER', 'DONT_KNOW']);
const RELIABLE_TRANSCRIPTS = new Set(['FINAL', 'CONFIRMED']);
const COVERAGE_WEIGHT = { STRONG: 1, ADEQUATE: 0.75, WEAK: 0.4, NONE: 0.25 };
const DONT_KNOW_WEIGHT = 0.3;
const UNRATED_WEIGHT = 0.5; // Gemini Live insights: no quality rating
const MIN_CONFIDENCE = 0.4;

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9+#.]+/g, ' ').trim();
const clean = (s, n = 120) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const has = (list, concept) => (list || []).some((c) => norm(c) === norm(concept));
const addBounded = (list, concept, max = LIMITS.concepts) => {
  if (!concept || has(list, concept)) return list;
  const out = [...list, concept];
  return out.length > max ? out.slice(out.length - max) : out;
};
const remove = (list, concept) => (list || []).filter((c) => norm(c) !== norm(concept));

/** Status from evidence (pure). */
const deriveStatus = (o) => {
  if (!o.answerCount) return 'NOT_STARTED';
  const openIncorrect = (o.incorrectConcepts || []).filter((c) => !has(o.correctedConcepts, c));
  if (openIncorrect.length || (o.contradictions || []).length) return 'NEEDS_FOLLOW_UP';
  if (o.coverage >= o.targetCoverage) return 'SUFFICIENT';
  return 'IN_PROGRESS';
};

/**
 * Is this candidate evidence usable? Returns { usable, rated, reason }.
 * rated = it may influence difficulty (a quality rating from the text planner, confident,
 * on a reliable transcript).
 */
const classifyEvidence = ({ intent, answerUnderstanding, transcriptStatus, source }) => {
  if (!COUNTABLE_INTENTS.has(intent)) return { usable: false, rated: false, reason: 'NOT_AN_ANSWER' };
  if (transcriptStatus && !RELIABLE_TRANSCRIPTS.has(transcriptStatus)) return { usable: false, rated: false, reason: 'TRANSCRIPT_NOT_FINAL' };
  if (!answerUnderstanding) return { usable: false, rated: false, reason: 'NO_INSIGHTS' };
  const quality = answerUnderstanding.answerQuality || null;
  const confidence = typeof answerUnderstanding.confidence === 'number' ? answerUnderstanding.confidence : 0.5;
  const confident = confidence >= MIN_CONFIDENCE;
  return {
    usable: true,
    rated: Boolean(quality) && confident && source !== 'LIVE_INSIGHT',
    confident,
    quality,
    reason: !confident ? 'LOW_CONFIDENCE' : quality ? 'RATED' : 'UNRATED',
  };
};

/**
 * Apply one candidate answer to its competency objective (returns a NEW objective + events).
 * @param {object} objective
 * @param {{ turnNumber:number, questionId?:string, intent:string, answerUnderstanding:object,
 *           transcriptStatus?:string, source?:'PLANNER'|'LIVE_INSIGHT' }} ev
 */
const applyAnswerEvidence = (objective, ev) => {
  const cls = classifyEvidence(ev);
  if (!cls.usable) return { objective, events: [], classification: cls };
  const au = ev.answerUnderstanding;
  const o = { ...objective };
  const events = [];
  const before = o.status;

  let weight = ev.intent === 'DONT_KNOW' ? DONT_KNOW_WEIGHT : cls.quality ? COVERAGE_WEIGHT[cls.quality] ?? 0.5 : UNRATED_WEIGHT;
  if (!cls.confident) weight *= 0.5;
  o.coverage = Math.round((o.coverage + weight) * 100) / 100;
  o.answerCount += 1;
  const qKey = cls.quality || (ev.intent === 'DONT_KNOW' ? 'DONT_KNOW' : 'UNRATED');
  o.qualityCounts = { ...o.qualityCounts, [qKey]: (o.qualityCounts?.[qKey] || 0) + 1 };

  const solid = cls.confident && ['STRONG', 'ADEQUATE'].includes(cls.quality);
  for (const raw of au.coveredConcepts || []) {
    const c = clean(raw);
    if (!c) continue;
    if (solid) {
      if (has(o.incorrectConcepts, c) && !has(o.correctedConcepts, c)) {
        // Earlier wrong, now right: keep BOTH (the earlier statement is evidence too).
        o.correctedConcepts = addBounded(o.correctedConcepts, c);
        events.push({ type: 'CANDIDATE_CORRECTION', detail: c });
      }
      o.demonstratedConcepts = addBounded(o.demonstratedConcepts, c);
      o.partiallyDemonstratedConcepts = remove(o.partiallyDemonstratedConcepts, c);
    } else if (!has(o.demonstratedConcepts, c)) {
      o.partiallyDemonstratedConcepts = addBounded(o.partiallyDemonstratedConcepts, c);
    }
    o.unresolvedConcepts = remove(o.unresolvedConcepts, c);
  }
  for (const raw of au.incorrectConcepts || []) {
    const c = clean(raw, 160);
    if (!c) continue;
    if (has(o.demonstratedConcepts, c)) {
      o.contradictions = addBounded(o.contradictions, c);
      events.push({ type: 'CONTRADICTION', detail: c });
    } else {
      events.push({ type: 'INCORRECT_EXPLANATION', detail: c });
    }
    o.incorrectConcepts = addBounded(o.incorrectConcepts, c);
    o.correctedConcepts = remove(o.correctedConcepts, c);
  }
  for (const raw of au.missingConcepts || []) {
    const c = clean(raw);
    if (!c || has(o.demonstratedConcepts, c) || has(o.partiallyDemonstratedConcepts, c)) continue;
    o.unresolvedConcepts = addBounded(o.unresolvedConcepts, c);
  }

  o.evidence = [...(o.evidence || []), { turnNumber: ev.turnNumber, quality: cls.quality || (ev.intent === 'DONT_KNOW' ? 'DONT_KNOW' : null), questionId: ev.questionId || null, source: ev.source || 'PLANNER' }].slice(-LIMITS.evidence);
  o.updatedAtTurn = ev.turnNumber;
  o.status = deriveStatus(o);
  if (o.status === 'SUFFICIENT' && before !== 'SUFFICIENT') events.push({ type: 'COMPETENCY_SUFFICIENT', detail: o.name });
  if (cls.rated && cls.quality === 'STRONG' && o.priority === 'HIGH' && (o.qualityCounts.STRONG || 0) === 1) {
    events.push({ type: 'SIGNIFICANT_SKILL_DEMONSTRATED', detail: o.name });
  }
  return { objective: o, events, classification: cls };
};

/** Compact, explainable view of one competency (for prompts and the API). */
const summarizeObjective = (o) => ({
  competencyId: o.competencyId,
  name: o.name,
  priority: o.priority,
  status: o.status,
  coverage: `${Math.min(o.coverage, o.targetCoverage).toFixed(2)}/${o.targetCoverage}`,
  demonstrated: o.demonstratedConcepts.slice(-6),
  partial: o.partiallyDemonstratedConcepts.slice(-4),
  unresolved: o.unresolvedConcepts.slice(-4),
  incorrect: o.incorrectConcepts.filter((c) => !has(o.correctedConcepts, c)).slice(-3),
  evidenceTurns: o.evidence.map((e) => e.turnNumber).slice(-6),
});

module.exports = { applyAnswerEvidence, classifyEvidence, deriveStatus, summarizeObjective, has, norm, COVERAGE_WEIGHT };
