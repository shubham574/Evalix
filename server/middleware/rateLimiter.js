const rateLimit = require('express-rate-limit');

// General rate limiter
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message: 'Too many requests from this IP, please try again after 15 minutes',
  standardHeaders: true,
  legacyHeaders: false,
});

// Auth rate limiter (stricter)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // Limit each IP to 20 auth requests
  message: 'Too many login/register attempts from this IP, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
});

// AI endpoints limiter (expensive operations)
const aiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // Limit each IP to 10 AI requests per minute
  message: 'Too many AI requests from this IP, please try again in a minute',
  standardHeaders: true,
  legacyHeaders: false,
});

// Voice (STT / TTS proxy) limiter. Keyed per authenticated user so users behind one
// proxy/NAT do not share a bucket; must run after `protect`.
const voiceLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => Number(process.env.VOICE_RATE_MAX_PER_MINUTE) || 60,
  keyGenerator: (req) => `voice:${req.auth?.userId || 'anon'}`,
  message: { success: false, message: 'Too many voice requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = {
  apiLimiter,
  authLimiter,
  aiLimiter,
  voiceLimiter,
};
