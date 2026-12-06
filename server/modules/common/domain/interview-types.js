const { z } = require('zod');

/**
 * Canonical interview type system shared by Module 1 (intake), Module 4 (blueprint),
 * Module 5 (sessions) and downstream reporting.
 *
 * This is the ONLY place interview types are defined. Do not redeclare enums elsewhere.
 *
 * Note: this is the *interview type* (what kind of interview the student asked to
 * practise). It is a different domain from the *requirement/competency category*
 * produced by Module 3 (TECHNICAL / BEHAVIOURAL / DOMAIN ...) and from blueprint
 * *stage types* (e.g. BEHAVIOURAL_ASSESSMENT); those are intentionally not changed here.
 */
const INTERVIEW_TYPES = Object.freeze({
  TECHNICAL: 'TECHNICAL',
  BEHAVIORAL: 'BEHAVIORAL',
  SYSTEM_DESIGN: 'SYSTEM_DESIGN',
  MIXED: 'MIXED',
  ROLE_SPECIFIC: 'ROLE_SPECIFIC',
});

const INTERVIEW_TYPE_VALUES = Object.freeze(Object.values(INTERVIEW_TYPES));

const DEFAULT_INTERVIEW_TYPE = INTERVIEW_TYPES.MIXED;

/**
 * Legacy spellings that may exist in persisted documents or older API clients.
 * Only these explicit aliases are normalised; anything else is rejected.
 */
const INTERVIEW_TYPE_ALIASES = Object.freeze({
  BEHAVIOURAL: INTERVIEW_TYPES.BEHAVIORAL,
});

const LEGACY_INTERVIEW_TYPE_VALUES = Object.freeze(Object.keys(INTERVIEW_TYPE_ALIASES));

/**
 * Values Mongoose may encounter when READING existing documents. New writes are
 * normalised to canonical values by the schema setter, so legacy values are only
 * ever present on documents written before the canonicalisation migration.
 */
const PERSISTED_INTERVIEW_TYPE_VALUES = Object.freeze([
  ...INTERVIEW_TYPE_VALUES,
  ...LEGACY_INTERVIEW_TYPE_VALUES,
]);

/**
 * Map an explicit legacy alias to its canonical value. Unknown values are returned
 * unchanged so validation can reject them — this never silently converts invalid input.
 */
const normalizeInterviewType = (value) => {
  if (value === undefined || value === null || value === '') return value;
  if (typeof value !== 'string') return value;
  return INTERVIEW_TYPE_ALIASES[value] || value;
};

const isCanonicalInterviewType = (value) => INTERVIEW_TYPE_VALUES.includes(value);

/**
 * Normalise and require a canonical value. Throws a 400 AppError for anything else.
 */
const requireCanonicalInterviewType = (value) => {
  const normalized = normalizeInterviewType(value);
  if (!isCanonicalInterviewType(normalized)) {
    // Lazy require avoids a circular dependency for callers loaded very early.
    const AppError = require('../errors/AppError');
    throw new AppError(
      400,
      `Unsupported interview type '${value}'. Supported: ${INTERVIEW_TYPE_VALUES.join(', ')}`,
      'INVALID_INTERVIEW_TYPE'
    );
  }
  return normalized;
};

/** All persisted spellings that denote the given canonical type (for read queries). */
const interviewTypeQueryValues = (canonicalValue) => [
  canonicalValue,
  ...LEGACY_INTERVIEW_TYPE_VALUES.filter((alias) => INTERVIEW_TYPE_ALIASES[alias] === canonicalValue),
];

/** Zod schema: accepts canonical values and explicit aliases, outputs canonical values. */
const interviewTypeSchema = z.preprocess(normalizeInterviewType, z.enum(INTERVIEW_TYPE_VALUES));

/** Mongoose path definition shared by every model that stores an interview type. */
const interviewTypeMongooseField = ({ required = false, defaultValue = DEFAULT_INTERVIEW_TYPE } = {}) => ({
  type: String,
  required,
  enum: PERSISTED_INTERVIEW_TYPE_VALUES,
  set: normalizeInterviewType,
  ...(defaultValue !== undefined ? { default: defaultValue } : {}),
});

module.exports = {
  INTERVIEW_TYPES,
  INTERVIEW_TYPE_VALUES,
  DEFAULT_INTERVIEW_TYPE,
  INTERVIEW_TYPE_ALIASES,
  LEGACY_INTERVIEW_TYPE_VALUES,
  PERSISTED_INTERVIEW_TYPE_VALUES,
  normalizeInterviewType,
  isCanonicalInterviewType,
  requireCanonicalInterviewType,
  interviewTypeQueryValues,
  interviewTypeSchema,
  interviewTypeMongooseField,
};
