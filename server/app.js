require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const { clerkMiddleware } = require('@clerk/express');
const { isDBConnected } = require('./config/db');
const errorHandler = require('./middleware/errorHandler');

const app = express();

// Behind Render's (or any) reverse proxy, req.ip is the proxy's address unless we trust one
// hop; IP-keyed rate limiters would otherwise put every user in one shared bucket.
// Enabled on Render automatically (RENDER is set there) or via TRUST_PROXY=<hops>.
if (process.env.TRUST_PROXY || process.env.RENDER) {
  app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
}

// Middleware
app.use(cors({
  origin: [
    'http://localhost:30001',
    'http://localhost:5173',
    process.env.CLIENT_URL,
    'https://interview-ai-ten-psi.vercel.app',
  ].filter(Boolean),
  credentials: true,
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(helmet({
  crossOriginResourcePolicy: false,
}));
if (process.env.LOAD_TEST !== 'true' && process.env.NODE_ENV !== 'test') {
  app.use(morgan('dev'));
}
// Clerk rejects a token whose issued-at time is ahead of this machine's clock, allowing only 5s
// by default. A machine a few seconds slow then fails every freshly issued token ("please sign
// in" while signed in), so allow a modest skew. Tokens still expire after their ~60s lifetime.
app.use(clerkMiddleware({ clockSkewInMs: Number(process.env.CLERK_CLOCK_SKEW_MS) || 30000 }));

// Existing Routes
const jobAnalysisRoutes = require('./routes/jobAnalysis.routes');
const mcqRoutes = require('./routes/mcq.routes');
const assessmentRoutes = require('./routes/assessment.routes');
const interviewRoutes = require('./routes/interview.routes');
const mockInterviewRoutes = require('./routes/mockInterview.routes');
const resumeRoutes = require('./routes/resume.routes');
const dashboardRoutes = require('./routes/dashboard.routes');
const historyRoutes = require('./routes/history.routes');
const studyRoutes = require('./routes/study.routes');
const transcriptionRoutes = require('./routes/transcription.routes');
const liveInterviewRoutes = require('./routes/liveInterview.routes');

app.use('/api/job-analysis', jobAnalysisRoutes);
app.use('/api/mcqs', mcqRoutes);
app.use('/api/assessments', assessmentRoutes);
app.use('/api/interview', interviewRoutes);
app.use('/api/mock-interview', mockInterviewRoutes);
app.use('/api/resume', resumeRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/study', studyRoutes);
app.use('/api/transcribe', transcriptionRoutes);
app.use('/api/live-interview', liveInterviewRoutes);

// Module 1 & 2 (v1): Candidate Intake, Documents & Document Intelligence Routes
const candidateRoutes = require('./modules/candidate/candidate.routes');
const intakeRoutes = require('./modules/intake/intake.routes');
const documentRoutes = require('./modules/documents/document.routes');
const documentIntelligenceRoutes = require('./modules/document-intelligence/document-intelligence.routes');
const candidateIntelligenceRoutes = require('./modules/candidate-intelligence/candidate-intelligence.routes');
const interviewBlueprintRoutes = require('./modules/interview-blueprint/interview-blueprint.routes');
const {
  intakeSessionRouter,
  candidateSessionRouter,
  internalSessionRouter,
} = require('./modules/interview-orchestrator/interview-orchestrator.routes');
const {
  sessionEvaluationRouter,
  reviewEvaluationRouter,
} = require('./modules/interview-evaluation/interview-evaluation.routes');
const {
  sessionDecisionRouter,
  candidateProgressRouter,
  developmentPlanRouter,
  internalQualityRouter,
} = require('./modules/decision-intelligence/decision-intelligence.routes');

app.use('/api/v1/candidates', candidateRoutes);
app.use('/api/v1/candidates', candidateProgressRouter);
app.use('/api/v1/interview-intakes', intakeRoutes);
app.use('/api/v1/interview-intakes', documentIntelligenceRoutes);
app.use('/api/v1/interview-intakes', candidateIntelligenceRoutes);
app.use('/api/v1/interview-intakes', interviewBlueprintRoutes);
app.use('/api/v1/interview-intakes', intakeSessionRouter);
app.use('/api/v1/interview-sessions', candidateSessionRouter);
app.use('/api/v1/interview-sessions', sessionEvaluationRouter);
app.use('/api/v1/interview-sessions', sessionDecisionRouter);
app.use('/api/v1/interview-evaluations', reviewEvaluationRouter);
app.use('/api/v1/development-plans', developmentPlanRouter);
app.use('/api/v1/internal/interview-intakes', interviewBlueprintRoutes.internalRouter);
app.use('/api/v1/internal/interview-sessions', internalSessionRouter);
app.use('/api/v1/internal', internalQualityRouter);
app.use('/api/v1/documents', documentRoutes);
app.use('/api/v1/candidate-memory', require('./modules/candidate-memory/http/candidate-memory.routes'));

const { getRedisManager } = require('./modules/candidate-memory/redis/redis-manager');

app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'success',
    message: 'Server is running',
    database: isDBConnected() ? 'connected' : 'disconnected',
    // Optional working-memory cache: 'disabled' | 'ready' | 'unavailable' (interviews keep
    // working on MongoDB when it is unavailable, so this never fails the health check).
    redis: getRedisManager().status(),
  });
});

// Root: plain status so browsers and platform probes hitting `/` don't get a 404.
app.get('/', (req, res) => {
  res.status(200).json({ status: 'success', message: 'Evalix API', health: '/api/health' });
});

// Error Handler Middleware
app.use(errorHandler);

module.exports = app;
