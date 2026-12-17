const { LIMITS } = require('./strategy-state.schema');

/**
 * Evidence-based difficulty (1 FOUNDATIONAL .. 5 EXPERT), per competency and overall.
 *
 * Policy (deterministic, explainable):
 *  - only RATED evidence moves difficulty: a quality rating from the text planner, confidence
 *    >= 0.4, on a finalised transcript. Unclear answers, low-confidence transcription and
 *    Gemini Live insights (no rating) never lower difficulty;
 *  - evidence is relative to the question's level (easy wins never raise, failing a far harder
 *    question never lowers);
 *  - a change needs two consistent data points (last two scores both strong: +1, both weak:
 *    -1), or one strong/weak point plus an agreeing planner hint, and at least two answers
 *    since the previous change. One unusually good answer never causes a jump;
 *  - at most one level per answer, within [minimumLevel, maximumLevel] for the mode.
 * The probe recommendation tells Shristi HOW to follow up (deepen / simpler probe / underlying
 * concept / clarify first / transferable understanding); it never asks for a hint in
 * REALISTIC_MOCK.
 */
const SCORE = { STRONG: 1, ADEQUATE: 0, WEAK: -1, NONE: -1 };
const LEVEL_NAMES = ['FOUNDATIONAL', 'BASIC', 'INTERMEDIATE', 'ADVANCED', 'EXPERT'];

const SENIORITY_START = [
  [/intern|entry|junior|graduate|fresher/i, 2],
  [/senior|lead|staff|principal|architect/i, 4],
];

const initialLevelFor = (seniorityLevel) => {
  for (const [re, level] of SENIORITY_START) if (re.test(String(seniorityLevel || ''))) return level;
  return 3;
};

const boundsFor = (mode, startLevel) => {
  if (mode === 'GUIDED_PRACTICE') return { minimumLevel: 1, maximumLevel: Math.min(5, startLevel + 1) };
  return { minimumLevel: 1, maximumLevel: 5 };
};

/**
 * @param {{ level:number, window:number[], answersSinceChange:number }} track
 * @param {{ quality:string, rated:boolean, plannerHint?:'EASIER'|'SAME'|'HARDER' }} ev
 * @param {{ minimumLevel:number, maximumLevel:number }} bounds
 * @returns {{ level:number, window:number[], answersSinceChange:number, change:number, reasonCode:string }}
 */
const adaptLevel = (track, ev, bounds) => {
  if (!ev.rated || !(ev.quality in SCORE)) {
    return { ...track, change: 0, reasonCode: ev.rated ? 'UNKNOWN_QUALITY' : 'EVIDENCE_NOT_RATED' };
  }
  // Evidence is judged relative to the question's own level: a strong answer to a question
  // BELOW the current level says nothing about handling harder ones, and struggling with a
  // question two or more levels ABOVE it says nothing about the current level.
  let score = SCORE[ev.quality];
  const qLevel = Number(ev.questionLevel) || null;
  if (qLevel && score > 0 && qLevel < track.level) score = 0;
  if (qLevel && score < 0 && qLevel > track.level + 1) score = 0;
  const window = [...(track.window || []), score].slice(-LIMITS.difficultyWindow);
  const since = (track.answersSinceChange || 0) + 1;
  const last2 = window.slice(-2);
  const sum2 = last2.length === 2 ? last2[0] + last2[1] : null;
  let change = 0;
  let reasonCode = 'HOLD_SINGLE_DATA_POINT';
  if (sum2 !== null) {
    if (since < 2) reasonCode = 'HOLD_COOLDOWN';
    else if (sum2 >= 2) [change, reasonCode] = [1, 'SUSTAINED_STRONG_EVIDENCE'];
    else if (sum2 <= -2) [change, reasonCode] = [-1, 'SUSTAINED_DIFFICULTY'];
    else if (sum2 === 1 && ev.plannerHint === 'HARDER') [change, reasonCode] = [1, 'STRONG_WITH_PLANNER_AGREEMENT'];
    else if (sum2 === -1 && ev.plannerHint === 'EASIER') [change, reasonCode] = [-1, 'WEAK_WITH_PLANNER_AGREEMENT'];
    else reasonCode = 'HOLD_MIXED_EVIDENCE';
  }
  const level = Math.max(bounds.minimumLevel, Math.min(bounds.maximumLevel, track.level + change));
  if (level === track.level && change !== 0) reasonCode = change > 0 ? 'HOLD_AT_MAXIMUM' : 'HOLD_AT_MINIMUM';
  const moved = level !== track.level;
  return { level, window, answersSinceChange: moved ? 0 : since, change: level - track.level, reasonCode };
};

const trendOf = (window) => {
  if ((window || []).length < 3) return 'UNKNOWN';
  const recent = window.slice(-2).reduce((a, b) => a + b, 0) / 2;
  const earlier = window.slice(0, -2).reduce((a, b) => a + b, 0) / Math.max(1, window.length - 2);
  if (recent - earlier >= 0.75) return 'IMPROVING';
  if (earlier - recent >= 0.75) return 'DECLINING';
  return 'STABLE';
};

/**
 * How to follow up on the latest evidence (guidance for Shristi's wording, not an action).
 * @param {{ intent:string, quality:string|null, confident:boolean, incorrect:boolean, missing:boolean }} last
 */
const probeRecommendation = (last, mode) => {
  if (!last) return null;
  if (!last.confident) return 'CLARIFY_FIRST';
  if (last.incorrect) return 'PROBE_UNDERLYING_CONCEPT';
  if (last.intent === 'DONT_KNOW') return mode === 'REALISTIC_MOCK' ? 'EXPLORE_TRANSFERABLE_UNDERSTANDING' : 'GUIDE_FROM_FUNDAMENTALS';
  if (last.quality === 'STRONG') return 'DEEPEN';
  if (last.quality === 'ADEQUATE') return last.missing ? 'EXPLORE_MISSING_DETAIL' : 'DEEPEN';
  if (last.quality === 'WEAK' || last.quality === 'NONE') return 'SIMPLER_PROBE';
  return 'EXPLORE_MISSING_DETAIL';
};

const PROBE_TEXT = {
  CLARIFY_FIRST: 'The last answer was unclear; clarify what they meant before judging it.',
  PROBE_UNDERLYING_CONCEPT: 'They stated something incorrect; probe the underlying concept neutrally (do not correct or teach in a mock interview).',
  EXPLORE_TRANSFERABLE_UNDERSTANDING: 'They have no direct experience; explore related understanding they could transfer.',
  GUIDE_FROM_FUNDAMENTALS: 'They are unsure; step back to the fundamentals of the concept.',
  DEEPEN: 'Solid answer; go deeper (trade-offs, edge cases, scale) rather than broader.',
  EXPLORE_MISSING_DETAIL: 'Correct but incomplete; ask about the specific missing detail.',
  SIMPLER_PROBE: 'Partial understanding; ask a simpler, more concrete probe.',
};

module.exports = { adaptLevel, initialLevelFor, boundsFor, trendOf, probeRecommendation, PROBE_TEXT, LEVEL_NAMES, SCORE };
