const express = require('express');
const multer = require('multer');
const { transcribeAudio, generateSpeech } = require('../controllers/transcription.controller');
const { protect } = require('../middleware/auth');
const { voiceLimiter } = require('../middleware/rateLimiter');

const router = express.Router();

// Store audio in memory (no disk I/O needed — processed directly with Google Gemini)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB max
  fileFilter: (req, file, cb) => {
    // Accept audio MIME types and browser WebM/media containers
    const mtype = (file.mimetype || '').toLowerCase();
    const isAudio =
      mtype.startsWith('audio/') ||
      mtype.startsWith('video/') ||
      mtype.includes('webm') ||
      mtype === 'application/octet-stream' ||
      mtype === 'binary/octet-stream' ||
      /\.(webm|ogg|wav|mp3|m4a|mp4|aac)$/i.test(file.originalname || '');

    if (isAudio) {
      cb(null, true);
    } else {
      console.warn(`Rejected file upload with mimetype: ${file.mimetype}, name: ${file.originalname}`);
      cb(new Error(`Unsupported audio format (${file.mimetype}). Please upload an audio file.`), false);
    }
  },
});

// TTS text is capped: Shristi's replies are a few sentences; anything longer is abuse of the
// paid ElevenLabs / Gemini keys.
const MAX_TTS_CHARS = 2000;
const capTtsText = (req, res, next) => {
  if (typeof req.body?.text === 'string' && req.body.text.length > MAX_TTS_CHARS) {
    return res.status(413).json({ success: false, message: `TTS text exceeds ${MAX_TTS_CHARS} characters` });
  }
  return next();
};

router.post('/', protect, voiceLimiter, upload.single('audio'), transcribeAudio);
// Previously unauthenticated: an open proxy that spent the server's paid TTS keys.
router.post('/tts', protect, voiceLimiter, capTtsText, generateSpeech);

module.exports = router;
