const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { extractPdf: pdfParse } = require('../modules/document-intelligence/parsers/pdf-text');
const { analyzeResume } = require('../services/resumeAnalysis.service');

// @desc    Analyze resume against JD
// @route   POST /api/resume/analyze
// @access  Private
exports.analyzeResumeMatch = asyncHandler(async (req, res, next) => {
  const { jobDescription } = req.body;
  const file = req.file;

  if (!file) {
    return next(new ApiError(400, 'Please upload a resume PDF file'));
  }

  if (!jobDescription) {
    return next(new ApiError(400, 'Please provide a job description'));
  }

  try {
    // Parse PDF text from memory buffer
    const pdfData = await pdfParse(file.buffer);
    const resumeText = pdfData.text;

    if (!resumeText || resumeText.trim() === '') {
      return next(new ApiError(400, 'Could not extract text from the PDF file'));
    }

    // Call AI Service
    const customApiKey = req.headers['x-gemini-api-key'];
    const aiResult = await analyzeResume(resumeText, jobDescription, customApiKey);

    res.status(200).json({
      success: true,
      data: aiResult,
    });
  } catch (error) {
    console.error('PDF Parse Error:', error);
    return next(new ApiError(500, 'Error parsing PDF or generating analysis'));
  }
});

// ─── Roast my resume ────────────────────────────────────────────────────────
const crypto = require('crypto');
const { parseDocument } = require('../modules/document-intelligence/parsers/parser.factory');
const { roastResume, fixResume, MAX_RESUME_CHARS, SEVERITIES, CATEGORIES } = require('../services/resumeRoast.service');

const MIN_RESUME_CHARS = 200;
const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

const extractResumeText = async (file) => {
  const parsed = await parseDocument({
    documentId: `roast_${crypto.randomUUID()}`,
    documentType: 'RESUME',
    mimeType: file.mimetype,
    buffer: file.buffer,
    maxCharacters: MAX_RESUME_CHARS * 2,
  });
  if (parsed.status === 'OCR_REQUIRED') {
    throw new ApiError(422, 'This file looks like a scanned image, so its text cannot be read. Export it as a text-based PDF or DOCX.');
  }
  return (parsed.blocks || []).map((b) => b.text).filter(Boolean).join('\n');
};

// @desc    ATS roast of a resume (file upload, or text from a previous step)
// @route   POST /api/resume/roast
// @access  Private
exports.roastResumeAts = asyncHandler(async (req, res, next) => {
  const jobDescription = cleanText(req.body.jobDescription, 12000);
  const targetRole = cleanText(req.body.targetRole, 120);

  let resumeText = cleanText(req.body.resumeText, MAX_RESUME_CHARS * 2);
  if (req.file) {
    try {
      resumeText = await extractResumeText(req.file);
    } catch (err) {
      if (err instanceof ApiError) return next(err);
      return next(new ApiError(400, 'Could not read that file. Upload a text-based PDF or DOCX resume.'));
    }
  }
  if (!resumeText || resumeText.length < MIN_RESUME_CHARS) {
    return next(new ApiError(400, 'Upload a resume (PDF or DOCX) with enough readable text to review.'));
  }

  try {
    const roast = await roastResume({ resumeText, jobDescription, targetRole, customApiKey: req.headers['x-gemini-api-key'] });
    res.status(200).json({ success: true, data: { ...roast, resumeText, tailored: Boolean(jobDescription) } });
  } catch (error) {
    console.error('[resume-roast] roast failed:', error.message);
    return next(new ApiError(502, 'The resume review could not be generated right now. Please try again.'));
  }
});

// @desc    Rewrite a resume applying the selected roast fixes
// @route   POST /api/resume/fix
// @access  Private
exports.fixResumeAts = asyncHandler(async (req, res, next) => {
  const resumeText = cleanText(req.body.resumeText, MAX_RESUME_CHARS * 2);
  const jobDescription = cleanText(req.body.jobDescription, 12000);
  const targetRole = cleanText(req.body.targetRole, 120);
  const issues = (Array.isArray(req.body.issues) ? req.body.issues : [])
    .slice(0, 20)
    .map((i) => ({
      category: CATEGORIES.includes(i?.category) ? i.category : 'structure',
      severity: SEVERITIES.includes(i?.severity) ? i.severity : 'minor',
      title: cleanText(i?.title, 120),
      fix: cleanText(i?.fix, 500),
    }))
    .filter((i) => i.title && i.fix);

  if (!resumeText || resumeText.length < MIN_RESUME_CHARS) return next(new ApiError(400, 'Resume text is missing; run the review first.'));
  if (issues.length === 0) return next(new ApiError(400, 'Pick at least one fix to apply.'));

  try {
    const fixed = await fixResume({ resumeText, issues, jobDescription, targetRole, customApiKey: req.headers['x-gemini-api-key'] });
    res.status(200).json({ success: true, data: fixed });
  } catch (error) {
    console.error('[resume-roast] fix failed:', error.message);
    return next(new ApiError(502, 'The rewrite could not be generated right now. Please try again.'));
  }
});
