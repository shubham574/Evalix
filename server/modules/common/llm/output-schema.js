/**
 * Describe a Zod output schema to the model.
 *
 * Several prompts said "Return ONLY valid JSON matching the schema" without ever showing the
 * schema, so the model guessed field names and the strict Zod parse failed (e.g. Module 6 question
 * evaluations missing `rating` / `explanation`). Deriving the description from the same Zod schema
 * that validates the reply keeps the prompt and the validation from drifting apart.
 */
const { z } = require('zod');

const cache = new WeakMap();

const describeOutputSchema = (schema) => {
  if (!cache.has(schema)) {
    const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
    delete json.$schema;
    cache.set(schema, JSON.stringify(json));
  }
  return cache.get(schema);
};

/** Append the exact output contract to a system instruction (string or array of lines). */
const withOutputSchema = (systemInstruction, schema) => {
  const base = Array.isArray(systemInstruction) ? systemInstruction.join('\n') : String(systemInstruction || '');
  return [
    base,
    '',
    'OUTPUT FORMAT: respond with ONE JSON object that validates against this JSON Schema.',
    'Use exactly these property names, include every required property, respect enums and length limits, and add no other text:',
    describeOutputSchema(schema),
  ].join('\n');
};

module.exports = { describeOutputSchema, withOutputSchema };
