/**
 * Prompt-safety helpers for embedding untrusted text (candidate speech, uploaded documents)
 * inside LLM prompts.
 *
 * Untrusted text is wrapped in delimiter tags such as <UNTRUSTED_CANDIDATE_TRANSCRIPT>.
 * A malicious or accidental closing tag inside the text could "break out" of the
 * delimiter and be read as instructions. These helpers neutralise any delimiter-like
 * tokens while leaving ordinary prose and code untouched, so evidence quotes that
 * reference normal text still verify.
 */

// Matches tags that look like our trust-boundary delimiters, e.g. </UNTRUSTED_DOCUMENT_CONTENT>,
// <SYSTEM>, </INSTRUCTIONS>, <UNTRUSTED_CANDIDATE_SPEECH attr="x">
const DELIMITER_TAG_REGEX =
  /<\s*\/?\s*(UNTRUSTED[A-Z0-9_]*|SYSTEM[A-Z0-9_]*|INSTRUCTIONS?|TRUSTED[A-Z0-9_]*)\b[^>]*>/gi;

// Matches document block markers used by the M2 chunker: [BLOCK id=...] and [/BLOCK]
const BLOCK_MARKER_REGEX = /\[\s*\/?\s*BLOCK\b[^\]]*\]/gi;

const neutraliseDelimiters = (text) =>
  String(text ?? '')
    .replace(DELIMITER_TAG_REGEX, (match) => match.replace(/</g, '‹').replace(/>/g, '›'))
    .replace(BLOCK_MARKER_REGEX, (match) => match.replace(/\[/g, '(').replace(/\]/g, ')'));

/**
 * Truncate long text keeping both the beginning and the end, so the model still sees
 * the conclusion of a lengthy answer.
 */
const truncateHeadTail = (text, maxChars = 6000) => {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = maxChars - headChars;
  return `${value.slice(0, headChars)}\n[... ${value.length - maxChars} characters omitted ...]\n${value.slice(-tailChars)}`;
};

/**
 * Prepare untrusted text for prompt embedding: neutralise delimiters and bound length.
 */
const sanitiseUntrustedText = (text, { maxChars = 6000 } = {}) =>
  truncateHeadTail(neutraliseDelimiters(text), maxChars);

/**
 * Wrap untrusted text in a named delimiter block after sanitising it.
 */
const wrapUntrusted = (tagName, text, options = {}) =>
  `<${tagName}>\n${sanitiseUntrustedText(text, options)}\n</${tagName}>`;

module.exports = {
  neutraliseDelimiters,
  truncateHeadTail,
  sanitiseUntrustedText,
  wrapUntrusted,
};
