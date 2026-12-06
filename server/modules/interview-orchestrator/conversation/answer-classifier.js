const { detectExplicitCommand } = require('./command-detector');

/**
 * Answer classification for the live interviewer.
 *
 * Since module5.interviewer.v3 the SEMANTIC understanding of candidate answers is done by
 * the single structured turn-planner call (conversation/interviewer.agent.js). This module
 * no longer calls an LLM and no longer interprets substantive answers with regex.
 *
 * It provides:
 * 1. detectCommand(): whole-utterance detection of short explicit commands (see command-detector).
 * 2. planToClassification(): maps the planner's semantic intent onto the classification
 *    shape stored on turns and used by the adaptive policy engine.
 * 3. heuristicFallbackClassify(): a conservative classifier used ONLY when the LLM is
 *    unavailable, so the deterministic fallback can still respond sensibly.
 */

const ANSWER_INTENTS = [
  'SUBSTANTIVE_ANSWER',
  'ACKNOWLEDGEMENT',
  'OFF_TOPIC',
  'UNCLEAR',
  'DONT_KNOW',
  'CANDIDATE_QUESTION',
  'REQUEST_REPEAT',
  'REQUEST_HINT',
  'REQUEST_SKIP',
  'REQUEST_PAUSE',
  'REQUEST_CLARIFICATION',
  'REQUEST_END',
];

const RELEVANCE_LEVELS = ['HIGH', 'MEDIUM', 'LOW', 'OFF_TOPIC'];
const COMPLETENESS_LEVELS = ['COMPLETE', 'PARTIAL', 'MINIMAL', 'EMPTY'];

// Planner intent -> stored classification
const PLAN_INTENT_MAP = {
  ANSWER: { intent: 'SUBSTANTIVE_ANSWER', relevance: 'HIGH', completeness: 'COMPLETE' },
  PARTIAL_ANSWER: { intent: 'SUBSTANTIVE_ANSWER', relevance: 'HIGH', completeness: 'PARTIAL' },
  DONT_KNOW: { intent: 'DONT_KNOW', relevance: 'MEDIUM', completeness: 'MINIMAL' },
  ASK_CLARIFICATION: { intent: 'REQUEST_CLARIFICATION', relevance: 'HIGH', completeness: 'MINIMAL' },
  REQUEST_REPEAT: { intent: 'REQUEST_REPEAT', relevance: 'HIGH', completeness: 'MINIMAL' },
  REQUEST_HINT: { intent: 'REQUEST_HINT', relevance: 'HIGH', completeness: 'MINIMAL' },
  CANDIDATE_QUESTION: { intent: 'CANDIDATE_QUESTION', relevance: 'MEDIUM', completeness: 'MINIMAL' },
  SKIP: { intent: 'REQUEST_SKIP', relevance: 'HIGH', completeness: 'MINIMAL' },
  PAUSE: { intent: 'REQUEST_PAUSE', relevance: 'HIGH', completeness: 'MINIMAL' },
  END: { intent: 'REQUEST_END', relevance: 'HIGH', completeness: 'MINIMAL' },
  OFF_TOPIC: { intent: 'OFF_TOPIC', relevance: 'OFF_TOPIC', completeness: 'MINIMAL' },
  ACKNOWLEDGEMENT: { intent: 'ACKNOWLEDGEMENT', relevance: 'LOW', completeness: 'MINIMAL' },
  UNCLEAR: { intent: 'UNCLEAR', relevance: 'LOW', completeness: 'MINIMAL' },
};

const planToClassification = (plan) => {
  const mapped = PLAN_INTENT_MAP[plan?.intent] || PLAN_INTENT_MAP.UNCLEAR;
  const understanding = plan?.answerUnderstanding || {};
  return {
    intent: mapped.intent,
    relevanceToCurrentQuestion: mapped.relevance,
    answerCompleteness:
      mapped.intent === 'SUBSTANTIVE_ANSWER' && understanding.answerQuality === 'WEAK'
        ? 'PARTIAL'
        : mapped.completeness,
    detectedLanguage: 'en',
    isMultilingual: false,
    confidence: typeof understanding.confidence === 'number' ? understanding.confidence : 0.7,
    shortReason: String(understanding.summary || plan?.decision?.reason || '').slice(0, 300),
    requiresClarification: ['OFF_TOPIC', 'UNCLEAR'].includes(mapped.intent),
    source: 'SEMANTIC_PLANNER',
    plannerIntent: plan?.intent || null,
  };
};

// ---- Fallback-only heuristics (used exclusively when the LLM is unavailable) ----

const HINDI_DEVANAGARI_REGEX = /[ऀ-ॿ]/;
const HINDI_INTRO_REGEX =
  /(mera\s+naam|maine\s+[a-z]+|mujhe\s+software|meri\s+degree|mera\s+experience|मेरा\s*नाम|मैं\s+|मैंने\s+|मुझे\s+|मेरी\s+)/i;
// Romanized off-topic terms are word-bounded and limited to words that are not common in
// technical English ("movie", "film", "party" are left to semantic understanding:
// "movie recommendation engine", "third-party API").
const HINDI_OFF_TOPIC_REGEX =
  /\b(mausam|cricket|khana|samosa|chai|barish|gaana|kya\s+haal|kuch\s+bhi|ghoomne|dost|shadi|papad)\b/i;
// Devanagari has no \w word boundaries in JS regex; substring matching is safe for it.
const DEVANAGARI_OFF_TOPIC_REGEX = /(मौसम|क्रिकेट|खाना|समोसा|चाय|बारिश|फिल्म|गाना|दोस्त|घूमने)/i;
const looksOffTopic = (text) => HINDI_OFF_TOPIC_REGEX.test(text) || DEVANAGARI_OFF_TOPIC_REGEX.test(text);
const DONT_KNOW_REGEX =
  /^(i\s+(really\s+)?(don't|do not|dont)\s+know|no\s+idea|not\s+sure|i'?m\s+not\s+sure|i\s+have\s+no\s+idea|i\s+haven'?t\s+(worked|used|done)|never\s+(worked|used))/i;

const buildFallbackClassification = (intent, relevance, completeness, shortReason, extra = {}) => ({
  intent,
  relevanceToCurrentQuestion: relevance,
  answerCompleteness: completeness,
  detectedLanguage: extra.language || 'en',
  isMultilingual: Boolean(extra.language && extra.language !== 'en'),
  confidence: extra.confidence ?? 0.6,
  shortReason,
  requiresClarification: ['OFF_TOPIC', 'UNCLEAR'].includes(intent),
  source: 'HEURISTIC_FALLBACK',
});

/**
 * Conservative classification used ONLY when the semantic planner is unavailable.
 * It never claims high confidence and errs towards "substantive answer" for real content.
 */
const heuristicFallbackClassify = (text) => {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    return buildFallbackClassification('UNCLEAR', 'OFF_TOPIC', 'EMPTY', 'Empty transcript', { confidence: 1 });
  }

  const command = detectExplicitCommand(trimmed);
  if (command) return command;

  const words = trimmed.split(/\s+/).filter(Boolean);
  const isHindiScript = HINDI_DEVANAGARI_REGEX.test(trimmed);
  const hasIntro = HINDI_INTRO_REGEX.test(trimmed);
  const offTopic = looksOffTopic(trimmed);

  if (offTopic && !hasIntro) {
    return buildFallbackClassification('OFF_TOPIC', 'OFF_TOPIC', 'COMPLETE', 'Likely unrelated to the interview question', {
      language: isHindiScript || /[a-z]/i.test(trimmed) ? 'hi' : 'en',
    });
  }

  if (DONT_KNOW_REGEX.test(trimmed) && words.length <= 8) {
    return buildFallbackClassification('DONT_KNOW', 'MEDIUM', 'MINIMAL', 'Candidate indicated they do not know');
  }

  if (words.length < 3) {
    return buildFallbackClassification('ACKNOWLEDGEMENT', 'LOW', 'MINIMAL', 'Very brief response');
  }

  return buildFallbackClassification(
    'SUBSTANTIVE_ANSWER',
    'MEDIUM',
    words.length >= 12 ? 'COMPLETE' : 'PARTIAL',
    'Substantive response assumed by deterministic fallback',
    { language: isHindiScript ? 'hi' : 'en' }
  );
};

/**
 * Backward-compatible fast path: returns a classification only for explicit short commands,
 * acknowledgements and clearly unrelated Hindi/Hinglish small talk; returns null for anything
 * that needs semantic understanding. (The live turn pipeline uses detectCommand + the planner.)
 */
const fastPathClassify = (text) => {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    return buildFallbackClassification('UNCLEAR', 'OFF_TOPIC', 'EMPTY', 'Empty transcript', { confidence: 1 });
  }
  const command = detectExplicitCommand(trimmed);
  if (command) return command;
  if (looksOffTopic(trimmed) && !HINDI_INTRO_REGEX.test(trimmed)) {
    return buildFallbackClassification('OFF_TOPIC', 'OFF_TOPIC', 'COMPLETE', 'Unrelated small talk', { language: 'hi', confidence: 0.9 });
  }
  return null;
};

const createAnswerClassifier = () => ({
  detectCommand: (text) => detectExplicitCommand(text),
  fastPathClassify,
  heuristicFallbackClassify,
  planToClassification,
  // Legacy async API: command detection, otherwise conservative heuristic (no LLM call).
  classifyAnswer: async ({ transcript }) => heuristicFallbackClassify(transcript),
});

module.exports = {
  ANSWER_INTENTS,
  RELEVANCE_LEVELS,
  COMPLETENESS_LEVELS,
  createAnswerClassifier,
  fastPathClassify,
  heuristicFallbackClassify,
  planToClassification,
};
