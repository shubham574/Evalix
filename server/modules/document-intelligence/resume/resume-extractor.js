const AppError = require('../../common/errors/AppError');
const env = require('../../../config/env');
const { ResumeExtractionSchema } = require('./resume.schema');
const {
  RESUME_PROMPT_VERSION,
  RESUME_SYSTEM_INSTRUCTION,
  buildResumeExtractionPrompt,
} = require('./resume.prompt');
const {
  chunkParsedBlocks,
  formatBlocksForPrompt,
  mergeResumeExtractions,
} = require('../extraction/chunker');
const { validateExtractionEvidence } = require('../evidence/evidence-validator');

const RESUME_EXTRACTOR_VERSION = '1.0.0';

/**
 * Extract and validate structured Resume Intelligence from a ParsedDocument.
 */
const extractResumeIntelligence = async ({
  parsedDoc,
  llmProvider,
  requestId = 'resume-extract',
  signal = undefined,
}) => {
  if (!parsedDoc || parsedDoc.status !== 'PARSED' || !parsedDoc.blocks?.length) {
    throw new AppError(400, 'Parsed resume blocks are required for extraction', 'INVALID_PARSED_DOCUMENT');
  }

  const chunks = chunkParsedBlocks(parsedDoc.blocks);
  let totalTokens = 0;
  let providerName = null;
  let modelName = null;

  const throwIfAborted = () => {
    if (signal?.aborted) {
      const err = new Error('Extraction aborted due to lease loss');
      err.code = 'LEASE_LOST';
      throw err;
    }
  };

  const extractChunk = async (i) => {
    throwIfAborted();
    const formattedBlocks = formatBlocksForPrompt(chunks[i]);
    const userPrompt = buildResumeExtractionPrompt({
      documentId: parsedDoc.documentId,
      formattedBlocks,
    });

    const llmRes = await llmProvider.generateStructuredJson({
      systemInstruction: RESUME_SYSTEM_INSTRUCTION,
      userPrompt,
      requestId: `${requestId}-chunk-${i + 1}`,
      signal,
    });

    providerName = llmRes.provider;
    modelName = llmRes.model;
    if (llmRes.usage?.totalTokens) {
      totalTokens += llmRes.usage.totalTokens;
    }

    const raw = {
      ...llmRes.data,
      documentId: String(parsedDoc.documentId),
      documentType: 'RESUME',
      schemaVersion: '1.0',
    };

    const zodParsed = ResumeExtractionSchema.safeParse(raw);
    if (!zodParsed.success) {
      const msg = zodParsed.error.issues.map((iss) => `${iss.path.join('.')}: ${iss.message}`).join('; ');
      throw new AppError(422, `Resume extraction failed schema validation: ${msg}`, 'EXTRACTION_SCHEMA_INVALID');
    }
    return zodParsed.data;
  };

  // Chunks are independent LLM calls, and each takes tens of seconds (the output is large), so
  // run them concurrently instead of one after another. Results keep chunk order for the merge.
  const chunkResults = new Array(chunks.length);
  const concurrency = Math.max(1, Math.min(env.DOCUMENT_EXTRACTION_CHUNK_CONCURRENCY, chunks.length));
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < chunks.length) {
        const i = next++;
        chunkResults[i] = await extractChunk(i);
      }
    })
  );
  throwIfAborted();

  const merged = mergeResumeExtractions(chunkResults);
  const { validated, warnings } = validateExtractionEvidence(merged, parsedDoc);

  if (warnings.length > 0 && validated.extractionStatus === 'COMPLETED') {
    validated.extractionStatus = 'COMPLETED_WITH_WARNINGS';
  }

  return {
    extraction: validated,
    metadata: {
      extractorVersion: RESUME_EXTRACTOR_VERSION,
      promptVersion: RESUME_PROMPT_VERSION,
      schemaVersion: '1.0',
      provider: providerName,
      model: modelName,
      chunkCount: chunks.length,
      totalTokens,
    },
  };
};

module.exports = {
  RESUME_EXTRACTOR_VERSION,
  extractResumeIntelligence,
};
