const express = require('express');
const multer = require('multer');
const { analyzeResumeMatch, roastResumeAts, fixResumeAts } = require('../controllers/resume.controller');
const { protect } = require('../middleware/auth');
const { aiLimiter } = require('../middleware/rateLimiter');
const ApiError = require('../utils/ApiError');

const router = express.Router();

// Configure multer for memory storage
const storage = multer.memoryStorage();
const upload = multer({ 
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Only PDF files are allowed'), false);
    }
  }
});

router.post('/analyze', protect, aiLimiter, upload.single('resume'), analyzeResumeMatch);

// Roast my resume: PDF or DOCX (or text from an earlier step), then an optional rewrite.
const ROAST_MIME = new Set(['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
const roastUpload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => (ROAST_MIME.has(file.mimetype) ? cb(null, true) : cb(new Error('Only PDF or DOCX files are allowed'), false)),
});
// Upload problems (wrong type, too large) are the user's to fix: answer 400 with a readable message.
const roastFile = (req, res, next) =>
  roastUpload.single('resume')(req, res, (err) => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'That file is over 5 MB. Upload a smaller PDF or DOCX.' : err.message || 'Upload failed';
    return next(new ApiError(400, message));
  });
router.post('/roast', protect, aiLimiter, roastFile, roastResumeAts);
router.post('/fix', protect, aiLimiter, fixResumeAts);

module.exports = router;
