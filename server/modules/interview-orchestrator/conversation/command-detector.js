/**
 * Explicit whole-utterance command detection for SHORT candidate utterances.
 *
 * Design rules (fixes regex false positives such as "we pass the JWT through middleware"):
 * - A command is recognised only when the ENTIRE normalised utterance matches an anchored
 *   command pattern. Words like "pass", "skip", "wait", "hint" inside a sentence never match.
 * - Utterances longer than MAX_COMMAND_WORDS are never treated as commands; they are
 *   always sent to the semantic turn planner.
 * - This module never interprets substantive answers. Anything that is not an exact
 *   command returns null.
 *
 * Two strengths are reported:
 * - STRONG commands (repeat, hint, skip, pause, clarification, end) are unambiguous control
 *   requests and can be handled deterministically without an LLM call.
 * - WEAK signals (acknowledgement "yes/okay", bare negative "no", filler "hmm") depend on
 *   conversational context (e.g. "no" may answer "Have you used Redis?"), so the runtime
 *   prefers the semantic planner for them when an active question exists.
 */

const MAX_COMMAND_WORDS = 10;

// Leading fillers/politeness stripped before matching. Applied repeatedly.
const LEADING_FILLER_REGEX =
  /^(um+|uh+|erm+|hmm+|ah+|oh+|so|well|okay so|ok so|sorry|actually|shristi|excuse me|hey|hi|please|ma'?am|sir)[\s,]+/;

const TRAILING_POLITENESS_REGEX = /[\s,]+(please|thanks|thank you|shristi|ma'?am|sir)$/;

const normaliseUtterance = (text) => {
  let value = String(text || '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[“”"]/g, '')
    .replace(/[.!?…]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let previous;
  do {
    previous = value;
    value = value.replace(LEADING_FILLER_REGEX, '').trim();
    value = value.replace(TRAILING_POLITENESS_REGEX, '').trim();
  } while (value !== previous);

  return value.replace(/,+$/, '').trim();
};

const countWords = (text) => String(text || '').split(/\s+/).filter(Boolean).length;

// Each entry: [intent, anchored regex]. Order matters (first match wins).
const STRONG_COMMAND_PATTERNS = [
  [
    'REQUEST_END',
    /^(can we |could we |i want to |i'd like to |i would like to |let's |lets )?(end|stop|finish|quit) (the |this )?(interview|session)( now| here)?$/,
  ],
  [
    'REQUEST_REPEAT',
    /^((can|could|would|will) you )?(please )?(repeat|say) (that|the question|it|this)( one more time| again)?$/,
  ],
  ['REQUEST_REPEAT', /^repeat( (that|the question|it))?( again)?$/],
  ['REQUEST_REPEAT', /^(come again|pardon( me)?|say that again|one more time)$/],
  ['REQUEST_REPEAT', /^what (was|is) the question( again)?$/],
  ['REQUEST_REPEAT', /^i (didn't|did not|couldn't|could not) (catch|hear|get) (that|the question|you|it)$/],
  ['REQUEST_HINT', /^((can|could|may) i )?(get|have) (a|some|any) hints?$/],
  ['REQUEST_HINT', /^(give me|i need|can you give me|could you give me) (a|some) hints?$/],
  ['REQUEST_HINT', /^(any )?hints?$/],
  [
    'REQUEST_SKIP',
    /^((can|could|may) we |can i |could i |i want to |i'd like to |i would like to |let's |lets )?(please )?skip( (this|it|that))?( (one|question))?$/,
  ],
  ['REQUEST_SKIP', /^(i )?pass( on (this|that|it))?( one| question)?$/],
  ['REQUEST_SKIP', /^next question$/],
  ['REQUEST_SKIP', /^(can we |could we |let's |lets )?move on( to the next (one|question))?$/],
  [
    'REQUEST_SKIP',
    /^i (don't|do not) know,? (let's |lets |can we )?(skip|move on)( (this|it))?$/,
  ],
  [
    'REQUEST_PAUSE',
    /^((can|could) we )?(please )?pause( (the interview|for a (moment|minute|second|sec|bit)))?$/,
  ],
  ['REQUEST_PAUSE', /^(wait|hold on|hang on)( (a|one) (moment|minute|second|sec|bit))?$/],
  ['REQUEST_PAUSE', /^(give me|i need|let me take) (a|one) (moment|minute|second|sec|bit)( to think)?$/],
  ['REQUEST_PAUSE', /^(one|just a|a) (moment|minute|second|sec)$/],
  ['REQUEST_PAUSE', /^let me think( (about it|for a (moment|minute|second|sec)))?$/],
  ['REQUEST_CLARIFICATION', /^what do you mean( by (that|this|it))?$/],
  [
    'REQUEST_CLARIFICATION',
    /^((can|could) you )?(please )?(clarify|explain|rephrase) (that|the question|what you mean|it)$/,
  ],
  ['REQUEST_CLARIFICATION', /^what does (that|this|it) mean$/],
  ['REQUEST_CLARIFICATION', /^i (don't|do not) (understand|get) (the question|what you mean|it|that)$/],
];

const ACKNOWLEDGEMENT_REGEX =
  /^(yes|yeah|yep|yup|sure|ok|okay|understood|got it|right|alright|all right|correct|fine|haan|ha|thik hai|theek hai|sahi hai|ji haan|ji|sounds good|ready|i'm ready|i am ready|let's go|lets go|let's start|lets start)$/;

const NEGATIVE_REGEX = /^(no|nope|nah|not really|nahi|na|no thanks|nah not really)$/;

const FILLER_ONLY_REGEX = /^(hmm+|um+|uh+|erm+|ah+|oh+|mm+)$/;

const STRONG_DETAILS = {
  REQUEST_END: { shortReason: 'Candidate explicitly asked to end the interview' },
  REQUEST_REPEAT: { shortReason: 'Candidate requested question repetition' },
  REQUEST_HINT: { shortReason: 'Candidate requested a hint' },
  REQUEST_SKIP: { shortReason: 'Candidate explicitly requested to skip the question' },
  REQUEST_PAUSE: { shortReason: 'Candidate requested a pause or time to think' },
  REQUEST_CLARIFICATION: { shortReason: 'Candidate requested clarification on the question' },
};

const buildCommandClassification = ({ intent, strength, shortReason, requiresClarification = false, relevance = 'HIGH', language = 'en' }) => ({
  intent,
  relevanceToCurrentQuestion: relevance,
  answerCompleteness: 'MINIMAL',
  detectedLanguage: language,
  isMultilingual: language !== 'en',
  confidence: strength === 'STRONG' ? 0.97 : 0.9,
  shortReason,
  requiresClarification,
  source: 'COMMAND_DETECTOR',
  commandStrength: strength,
});

/**
 * Detect an explicit short command. Returns a classification object or null.
 */
const detectExplicitCommand = (text) => {
  const raw = String(text || '').trim();
  if (!raw) return null;

  // Long utterances are never commands, even if they contain command words.
  if (countWords(raw) > MAX_COMMAND_WORDS) return null;

  // Original was only filler (e.g. "hmm...") — check before filler stripping removes it.
  const rawNormalisedForFiller = raw.toLowerCase().replace(/[.!?…,\s]+/g, ' ').trim();
  if (FILLER_ONLY_REGEX.test(rawNormalisedForFiller)) {
    return buildCommandClassification({
      intent: 'ACKNOWLEDGEMENT',
      strength: 'WEAK',
      shortReason: 'Filler sound without substantive content',
      relevance: 'LOW',
    });
  }

  const normalised = normaliseUtterance(raw);
  if (!normalised) return null;

  for (const [intent, pattern] of STRONG_COMMAND_PATTERNS) {
    if (pattern.test(normalised)) {
      return buildCommandClassification({
        intent,
        strength: 'STRONG',
        shortReason: STRONG_DETAILS[intent].shortReason,
      });
    }
  }

  if (ACKNOWLEDGEMENT_REGEX.test(normalised)) {
    const hindi = /^(haan|ha|thik hai|theek hai|sahi hai|ji haan|ji)$/.test(normalised);
    return buildCommandClassification({
      intent: 'ACKNOWLEDGEMENT',
      strength: 'WEAK',
      shortReason: 'Conversational acknowledgement without substantive content',
      relevance: 'LOW',
      language: hindi ? 'hi' : 'en',
    });
  }

  if (NEGATIVE_REGEX.test(normalised)) {
    const hindi = /^(nahi|na)$/.test(normalised);
    return buildCommandClassification({
      intent: 'UNCLEAR',
      strength: 'WEAK',
      shortReason: 'Bare negative reply; meaning depends on context',
      requiresClarification: true,
      relevance: 'LOW',
      language: hindi ? 'hi' : 'en',
    });
  }

  return null;
};

module.exports = {
  MAX_COMMAND_WORDS,
  normaliseUtterance,
  detectExplicitCommand,
};
