# Evalix (InterviewAce) — Full Project Audit

> **Purpose of this document:** a single, self-contained reference that lets any engineer or AI agent understand this codebase end to end: what it does, its technology, its architecture, how data flows between modules, how to run and test it, and the problems that are known today.
>
> - **Audit date:** 2026-12-06
> - **Commit audited:** `dfedc4c` (branch `main`), 77 commits, 368 tracked files
> - **Method:** every server module, the older feature code, the client, tests, CI and config were read. The full server test suite was run: **119/119 passing** (≈65 s).
> - **Paths** are relative to the repo root. `file:line` references point at the audited commit.

---

## Table of contents

1. [What the product is](#1-what-the-product-is)
2. [Repository layout](#2-repository-layout)
3. [Technology stack](#3-technology-stack)
4. [System architecture](#4-system-architecture)
5. [Backend: core wiring](#5-backend-core-wiring)
6. [Backend: the V1 pipeline (Modules 1–8)](#6-backend-the-v1-pipeline-modules-18)
7. [Backend: legacy feature layer](#7-backend-legacy-feature-layer)
8. [Frontend (client)](#8-frontend-client)
9. [AI / LLM and voice integration](#9-ai--llm-and-voice-integration)
10. [Security model](#10-security-model)
11. [Data model reference](#11-data-model-reference)
12. [API reference](#12-api-reference)
13. [Configuration and environment](#13-configuration-and-environment)
14. [Testing, CI and load testing](#14-testing-ci-and-load-testing)
15. [Deployment and operations](#15-deployment-and-operations)
16. [Findings: bugs, risks and debt](#16-findings-bugs-risks-and-debt)
17. [Recommended roadmap](#17-recommended-roadmap)
18. [Quick orientation for agents](#18-quick-orientation-for-agents)

---

## 1. What the product is

**Evalix** (repo name *InterviewAce*) is an AI-powered interview preparation platform. A candidate uploads a resume and a target job description, and the system:

1. extracts structured facts from both documents with evidence citations (Gemini);
2. matches candidate facts against job requirements;
3. lets the candidate review and correct the extracted claims;
4. generates a personalised interview blueprint (competencies, stages, questions, rubrics);
5. runs a live, adaptive, voice-capable AI interview (interviewer persona "Shristi");
6. evaluates each answer against the rubric, using only quotes it can verify;
7. produces coaching insights, a development plan and progress tracking;
8. offers **Guided Practice** (hints, retries) and **Focused Skill Practice** (one competency).

There is also an older set of **standalone tools** that are still in use: resume analyzer, JD analysis with study roadmap, MCQ generator and timed assessment, interview question bank, a simple mock interview, a legacy live interview, a dashboard and history.

- **Live demo:** `https://interview-ai-ten-psi.vercel.app` (client on Vercel)
- **Backend (hard-coded fallback):** `https://interviewai-backend-2n3q.onrender.com/api` (Render)

---

## 2. Repository layout

```
InterviewAce/
├── client/                    React 19 + Vite SPA (≈14k LOC in src/)
│   ├── src/
│   │   ├── api/               axios instance, endpoint map, V1 typed wrapper (evalixV1.js)
│   │   ├── components/        common/ (ProtectedRoute, SEOHead, ErrorBoundary), layout/, ui/
│   │   ├── hooks/             useApi (react-query + Clerk token), useTheme
│   │   ├── pages/             17 pages (LiveInterview.jsx = V1 pipeline client)
│   │   └── utils/
│   ├── public/                icons, og-image, robots.txt, sitemap.xml, manifest
│   ├── vercel.json            SPA rewrite
│   └── vite.config.js         dev port 30001, /api proxy -> :5000
├── server/                    Express 5 + Mongoose 9 API (CommonJS)
│   ├── app.js                 middleware + route mounting
│   ├── server.js              DB connect, starts 5 background workers, graceful shutdown
│   ├── config/                env.js (all config + defaults), db.js (Mongo connect/retry)
│   ├── middleware/            auth (Clerk + roles), errorHandler, rateLimiter, validate
│   ├── controllers/ routes/ services/ models/   ← LEGACY feature layer (≈3.1k LOC)
│   ├── modules/               ← V1 MODULAR PIPELINE (≈24k LOC)
│   │   ├── common/            transaction helper, AppError, in-process event bus, zod validate
│   │   ├── candidate/         M1 candidate profile, experience, skills, projects
│   │   ├── documents/         M1 secure upload, malware scan, private storage
│   │   ├── intake/            M1 interview intake (resume + JD + preferences)
│   │   ├── job-profile/       M1 target job profile
│   │   ├── document-intelligence/   M2 parsing + LLM extraction + evidence validation
│   │   ├── candidate-intelligence/  M3 requirement matching + claim review
│   │   ├── interview-blueprint/     M4 competency/stage/question/rubric planner
│   │   ├── interview-orchestrator/  M5 live interview runtime (+ M8 practice/)
│   │   ├── interview-evaluation/    M6 rubric scoring + reports
│   │   └── decision-intelligence/   M7 coaching, development plans, quality, calibration
│   ├── database/migrations/   001–007 index sync scripts (one per module)
│   ├── docs/                  MODULE_1..7 design docs (partly out of date, see §16)
│   ├── tests/                 node:test suites per module (≈7.5k LOC)
│   ├── test.js                legacy transcription tests (what `npm test` runs)
│   └── ecosystem.config.js    PM2 cluster config
├── k6-tests/                  k6 load tests (10 scripts)
├── docs/                      architecture.md, case_study.md (high level, partly stale), this audit
├── .github/workflows/ci.yml   GitHub Actions CI
└── .agent/skills/             two prompt docs (dashboard-design, seo); not code
```

**Code size (lines):**

| Area | Lines |
|---|---|
| interview-orchestrator (M5+M8) | 6,006 |
| document-intelligence (M2) | 3,854 |
| decision-intelligence (M7) | 3,242 |
| candidate-intelligence (M3) | 2,972 |
| interview-evaluation (M6) | 2,847 |
| interview-blueprint (M4) | 2,402 |
| documents + intake + candidate + job-profile (M1) | 2,907 |
| legacy server layer | 3,089 |
| server tests | 7,451 |
| client/src | 14,095 |

---

## 3. Technology stack

### Backend (`server/package.json`)
| Concern | Technology |
|---|---|
| Runtime | Node.js (CI uses 20.x; local 22+ works), CommonJS |
| Framework | **Express 5** (`^5.2.1`), native async error propagation |
| Database | **MongoDB** via **Mongoose 9** (`^9.7.1`); transactions used when a replica set is available |
| Auth | **Clerk** (`@clerk/express`) bearer JWT verification + org roles |
| Validation | **Zod 4** (V1 modules), **express-validator** (legacy routes) |
| LLM | **Google Gemini** via `@google/genai` (default model `gemini-3.5-flash`; legacy fallback `gemini-3.5-flash-lite`; STT/study use `gemini-2.5-flash`) |
| Voice | **ElevenLabs** (STT `scribe_v1`, TTS `eleven_flash_v2_5`), Gemini as fallback, browser speech as last resort |
| Files | **multer** (disk/memory), **pdf-parse**, **jszip** (DOCX), custom malware scanner, optional **ClamAV** |
| Security | helmet, cors, express-rate-limit |
| Logging | morgan (dev), console |
| Process manager | **PM2** cluster mode |
| Tests | `node:test`, **mongodb-memory-server** (Mongo 8.2.6), supertest |
| Unused dependency | `@deepgram/sdk` |

### Frontend (`client/package.json`)
| Concern | Technology |
|---|---|
| UI | **React 19**, **Vite 8**, JSX (no TypeScript files despite tsconfig) |
| Routing | **react-router-dom 7** (`BrowserRouter`, lazy pages) |
| Server state | **@tanstack/react-query 5** (retry 1, staleTime 5 min) |
| Auth | **@clerk/clerk-react** (`<SignIn>`, `<SignUp>`, `<UserProfile>`, `getToken()`) |
| HTTP | axios (interceptors add Clerk token and the optional user Gemini key) |
| Styling | **Tailwind CSS v4** via `@tailwindcss/vite`, `.dark` class theming |
| Animation | `motion` (Framer Motion), **GSAP** + ScrollTrigger, lottie-react |
| Charts | recharts (Dashboard only) |
| Misc | react-markdown, html2pdf.js (PDF export), react-hot-toast, react-icons |
| Tests | Vitest 4 + Testing Library + jsdom (2 smoke tests) |
| Unused dependencies | `lenis`, `react-dropzone`, TypeScript tooling |

### Infrastructure
- **Client hosting:** Vercel (SPA rewrite only).
- **API hosting:** Render (inferred from the hard-coded URL); PM2 config for self-hosting.
- **Database:** MongoDB Atlas (per `.env.example`). Falls back to local `mongodb://127.0.0.1:27017/evalix`.
- **CI:** GitHub Actions.
- **Load testing:** k6.

---

## 4. System architecture

### 4.1 High-level

```mermaid
graph TD
    U[Browser - React SPA on Vercel] -->|Clerk sign-in| CL[Clerk]
    U -->|REST JSON / multipart, Bearer Clerk JWT, optional x-gemini-api-key| API[Express 5 API]
    API -->|verify JWT| CL
    API --> DB[(MongoDB)]
    API -->|JSON-mode prompts| GEM[Google Gemini]
    API -->|STT / TTS| EL[ElevenLabs]
    API --> FS[(Local private file storage)]
    API -.optional.-> AV[ClamAV clamd]
    subgraph API process - each PM2 instance
      HTTP[HTTP routes] 
      W2[ExtractionWorker M2]
      W3[AnalysisWorker M3]
      W4[BlueprintWorker M4]
      W6[EvaluationWorker M6]
      W7[DecisionIntelligenceWorker M7]
    end
```

### 4.2 Two coexisting backends in one process

| | Legacy layer | V1 modular pipeline |
|---|---|---|
| Location | `server/{controllers,routes,services,models}` | `server/modules/*` |
| Mount | `/api/*` | `/api/v1/*` |
| Style | Controller → service → Gemini, synchronous request/response | Domain modules, repositories, DB-backed async jobs, state machines, evidence-grounded LLM output |
| Validation | express-validator | Zod |
| LLM output | JSON parse, no schema | Zod-validated, evidence-verified |
| Client pages | Dashboard, JobAnalysis, MCQ, Assessment, InterviewQuestions, MockInterview, ResumeAnalyzer, History | **LiveInterview.jsx** only |

The V1 pipeline replaces the legacy live-interview, mock-evaluation and resume/JD analysis features, but the old versions are still mounted and still used by several pages. The Dashboard and History pages **only read legacy collections**, so V1 sessions never appear there.

### 4.3 Architectural patterns used by V1

- **Modular monolith:** each module has routes → controller → service → repository → model, plus domain subfolders (planner, scoring, evidence…).
- **DB-backed job queue (no Redis/BullMQ):** each async module has a `*Job` collection. Workers poll with `setTimeout`, claim jobs atomically with `findOneAndUpdate` (setting `lockedBy` and `leaseExpiresAt`), retry with backoff, and reclaim expired leases. Only **M2** has heartbeats and lease-token fencing; M3, M4, M6 and M7 do not.
- **Idempotency keys:** SHA hashes of the inputs (intake, extraction IDs, schema version, config) are stored with unique indexes, so the same work is never enqueued twice.
- **Optimistic concurrency:** `version` / `stateVersion` fields checked inside `findOneAndUpdate` filters.
- **Transactions:** `modules/common/db/transaction.js` uses Mongo transactions on a replica set. On standalone Mongo it silently runs without one.
- **Explicit state machines:** generic FSM in `utils/stateMachine.js` and `utils/jobStateMachine.js` (used by M2). M5 has its own hand-written session FSM.
- **Evidence grounding:** LLM outputs must cite block or turn IDs plus verbatim quotes. Quotes that can't be verified are downgraded to `UNVERIFIED`, or excluded from scoring.
- **Prompt-injection delimiters:** untrusted text is wrapped in `<UNTRUSTED_DOCUMENT_CONTENT>` or `<UNTRUSTED_CANDIDATE_TRANSCRIPT>` (the delimiters are not escaped; see §16).
- **Outbox events:** `interview_session_events` with `outboxStatus` hands off from M5 to M6.
- **Serializer split:** candidate-safe DTOs strip rubrics, internal reasoning, LLM metadata and checksums; internal DTOs keep them.

### 4.4 End-to-end V1 flow

```mermaid
sequenceDiagram
    participant C as Client (LiveInterview.jsx)
    participant M1 as M1 Intake/Docs
    participant M2 as M2 Doc Intelligence (worker)
    participant M3 as M3 Candidate Intelligence (worker)
    participant M4 as M4 Blueprint (worker)
    participant M5 as M5 Orchestrator
    participant M6 as M6 Evaluation (worker)
    participant M7 as M7 Coaching (worker)

    C->>M1: ensure profile, create intake, upload resume + JD, submit
    M1-->>M2: in-process event INTERVIEW_INTAKE_SUBMITTED (+30s reconcile)
    C->>M2: poll /intelligence/status (1.5s, 180s timeout)
    C->>M3: POST /candidate-intelligence/analyze  (no automatic trigger)
    C->>M3: poll status, then POST complete-review
    C->>M4: POST /interview-blueprints/generate   (no automatic trigger)
    C->>M4: poll status, GET current
    C->>M5: create session, start, then turns (audio or text) ...
    C->>M5: end
    M5-->>M6: outbox INTERVIEW_SESSION_COMPLETED (only picked up at worker startup)
    C->>M6: POST /evaluation, poll status, GET report
    C->>M7: POST learning-insights/generate, development-plan/generate
```

**Important:** the M2→M3, M3→M4 and (at runtime) M5→M6 handoffs are **driven by the client**. Each worker's reconcile only picks up stranded work when the server starts.

---

## 5. Backend: core wiring

- **`server/server.js`:** calls `connectDB()`. Once Mongo connects it starts 5 workers (Extraction, Analysis, Blueprint, Evaluation, DecisionIntelligence) **inside the web process**. It listens on `PORT` (default 5000) with `keepAliveTimeout` 65 s, and handles SIGTERM/SIGINT by stopping the workers and closing the server.
- **`server/app.js`:** applies middleware in this order: CORS (localhost:30001, localhost:5173, `CLIENT_URL`, the Vercel domain; credentials allowed), JSON and urlencoded parsers, helmet (CORP disabled), morgan (off when `LOAD_TEST=true` or under test), `clerkMiddleware()`. It then mounts 11 legacy routers under `/api/*` and the V1 routers under `/api/v1/*`. Several routers share a mount path. `GET /api/health` reports DB status. The error handler is last.
- **`config/db.js`:** `serverSelectionTimeoutMS` 3 s, pool size 5–25. If the configured URI fails it tries local Mongo, then retries every 30 s. **The server keeps running without a DB**, and requests return 503 through the error handler.
- **`config/env.js`:** the single source of configuration (see §13). It throws at boot if `DOCUMENT_EXTRACTION_ALLOW_UNSCANNED=true` in production or staging without the override flag.
- **Middleware:**
  - `middleware/auth.js`:
    - `protect`: Clerk `getAuth` → `req.auth = {userId, orgId, orgRole, orgPermissions}`. It includes a **test bypass** (see §10).
    - `requireRecruiter`: org roles `org:admin`, `org:recruiter`, `org:reviewer` or the matching permissions.
    - `requireOrganizationMembership`.
    - `requirePlatformAdmin`: role, or the `x-internal-platform-token` header, compared in constant time.
  - `middleware/errorHandler.js`: maps CastError → 404, ValidationError → 400, Mongo errors → 503. Returns `{success:false, message, error, code?, details?, stack?(dev)}`.
  - `middleware/rateLimiter.js`: `apiLimiter` (100 per 15 min per IP), `authLimiter`, `aiLimiter` (10/min per IP). In-memory store.
  - `middleware/validate.js`: express-validator result → 400.
- **`modules/common`:** `withTransaction`, `AppError` (adds `code` and `details`), the Zod `validate` / `validateObjectIdParam` helpers, and the in-process `intakeEventBus` (an EventEmitter with a single event).

---

## 6. Backend: the V1 pipeline (Modules 1–8)

Every V1 candidate route requires `protect` and enforces ownership (`doc.userId === req.auth.userId`). Responses follow `{ success, data }` (the client's `unwrap` reads `res.data.data`).

### Module 1: Candidate Intake and Secure Document Storage
`modules/candidate`, `modules/documents`, `modules/intake`, `modules/job-profile` · doc `server/docs/MODULE_1_CANDIDATE_INTAKE.md`

- **Candidate profile** (`/api/v1/candidates/profile`, experiences, skills, projects): CRUD with Zod validation. The profile is unique per `userId` and uses a `version` field for optimistic locking. Skills are unique by `normalizedSkillName`.
- **Intake** (`/api/v1/interview-intakes`):
  - `POST /` creates a DRAFT intake and its `TargetJobProfile` in one transaction.
  - `PATCH` is allowed only while DRAFT.
  - `POST /:id/resume` and `/:id/job-description` take multipart uploads.
  - `POST /:id/submit` requires a VALIDATED resume, a role of at least 2 characters, and either JD text of at least 20 characters or a VALIDATED JD document. It moves the intake DRAFT → READY_FOR_ANALYSIS (version-checked), stores `analysisEventPayload`, and **emits `INTERVIEW_INTAKE_SUBMITTED`**.
  - `POST /:id/revisions` clones the intake into a new DRAFT linked by `parentIntakeId`.
- **Upload pipeline** (`documents/document.service.js`):
  1. multer writes to `<storage>/.tmp` (5 MB limit).
  2. The extension, MIME type and magic bytes are checked (`%PDF-`, `PK\x03\x04` plus DOCX markers), and a SHA-256 checksum is computed.
  3. Malware scan (on by default; `malware-scanner.js`):
     - EICAR signature.
     - PDF: dangerous names (`/JavaScript`, `/Launch`…), including escaped and Flate-compressed forms, with bounded inflation.
     - DOCX: macros, OLE, ActiveX, executables, path traversal, zip-bomb ratio, dangerous rels.
     - Optional ClamAV INSTREAM that fails closed.
     - A finding returns 422 `MALWARE_DETECTED`.
  4. Deduplication by checksum.
  5. The file is moved to `<profileId>/<type>/<uuid><ext>`.
  6. The DB record is created with `securityStatus` `MALWARE_SCANNED_CLEAN` or `SIGNATURE_VERIFIED_NO_AV`.
- **Storage** (`documents/storage.adapter.js`): local private disk only, with a path-traversal guard and HMAC-SHA256 signed download URLs (TTL 300 s). The S3 option exists only as a comment.
- **Intake statuses:** DRAFT → READY_FOR_ANALYSIS. The enum also has ANALYSIS_PENDING, COMPLETED and ARCHIVED, but **nothing ever sets them** (confirmed).

### Module 2: Resume and JD Intelligence (document extraction)
`modules/document-intelligence` · doc `MODULE_2_DOCUMENT_INTELLIGENCE.md`

- **Routes:** `GET /:intakeId/intelligence`, `/status`, `/resume`, `/job-description`; `POST /retry` (per-user 5 per 15 min plus a 60 s cooldown).
- **Models:**
  - `DocumentExtractionJob`: QUEUED, PROCESSING, RETRY_WAIT, COMPLETED, FAILED, NEEDS_OCR, BLOCKED_SECURITY_SCAN, REJECTED.
  - `DocumentExtraction`: the cached result, unique on (doc, checksum, extractorVersion, schemaVersion). Status is COMPLETED, COMPLETED_WITH_WARNINGS, PARTIAL, OCR_REQUIRED or FAILED.
  - `IntakeIntelligenceRun`: aggregates the resume and JD jobs.
- **Worker** (`jobs/extraction.worker.js`): subscribes to the intake event, polls every 3 s and reconciles every 30 s. Concurrency is 2. **It is the most robust worker:** each claim gets a lease-token UUID, a heartbeat renews the lease every lease/3, an AbortController cancels the work if the lease is lost, and every write is fenced by the token.
- **Processing** (`extraction/extraction-orchestrator.js`):
  1. Security gate: both documents must be `MALWARE_SCANNED_CLEAN` unless explicitly allowed.
  2. Cache lookup.
  3. Parse:
     - `pdf.parser.js` (pdf-parse; 30-page and 100k-character limits, encryption check, timeout; under 5 characters → OCR_REQUIRED)
     - `docx.parser.js` (JSZip with a 20 MB bounded read, regex XML for headings, lists and tables)
     - `text.normalizer.js` (plain JD text)
     - The OCR adapter is a stub and is never imported.
  4. Chunking: 12k characters with 800 overlap, each block formatted as `[BLOCK id=…]`.
  5. Sequential Gemini calls with resume/JD prompts, each Zod-validated.
  6. Deterministic merge across chunks.
  7. **Evidence validation:** each quote must be a substring of the cited block, or it is marked `UNVERIFIED`.
  8. Upsert the extraction, then recompute the run status.
- **Failure policy:** corrupt, encrypted, empty or over-limit files → REJECTED. Security problems → BLOCKED. LLM auth errors → FAILED. Everything else → retry with backoff. Manual retry moves FAILED → QUEUED.

### Module 3: Candidate Intelligence and Requirement Analysis
`modules/candidate-intelligence` · doc `MODULE_3_CANDIDATE_INTELLIGENCE.md`

- **Routes:** `POST /:intakeId/candidate-intelligence/analyze`, `GET status | profile | requirements | (root)`, `POST claims/:claimId/review`, `GET reviews`, `POST complete-review`.
- **Readiness check:** the latest M2 run must have both extractions COMPLETED or COMPLETED_WITH_WARNINGS and must not be stale.
- **Pipeline** (`analysis/analysis-orchestrator.js`):
  1. `buildCandidateFacts`: M1 profile entries plus resume facts, with an evidence registry.
  2. Build the profile snapshot.
  3. `normalizeJobRequirements`.
  4. `analyzeExperience`: merges date intervals and counts months.
  5. `runDeterministicMatching`: uses `skill-alias.registry.js`.
  6. `runSemanticMatching`: one Gemini call for still-unmatched requirements, with PII removed. Fact or evidence IDs the model invents are dropped.
  7. Summary and focus areas.
  8. One transaction: a new analysis version, bulk-upserted `CandidateRequirementAssessment` rows, and older analyses marked SUPERSEDED.
- **Analysis statuses:** QUEUED, PROCESSING, AWAITING_CANDIDATE_REVIEW, READY_FOR_INTERVIEW_PLANNING, NEEDS_REVIEW, PARTIALLY_COMPLETED, FAILED, SUPERSEDED.
- **Candidate review:** append-only versioned `CandidateClaimReview` events (confirm, correct, reject, add missing information). `complete-review` builds `reviewedProfileSnapshot` and sets READY_FOR_INTERVIEW_PLANNING.

### Module 4: Interview Blueprint Generator
`modules/interview-blueprint` · doc `MODULE_4_INTERVIEW_BLUEPRINT.md`

- **Candidate routes:** `POST generate`, `POST regenerate` (rate-limited), `GET status | current | history | :blueprintId | :blueprintId/questions`. The config is Zod-validated: `interviewType` uses the canonical set in `modules/common/domain/interview-types.js` (TECHNICAL, BEHAVIORAL, SYSTEM_DESIGN, MIXED, ROLE_SPECIFIC; the legacy `BEHAVIOURAL` is accepted and normalised); duration 15–120 minutes.
- **Internal route:** `GET /api/v1/internal/interview-intakes/:intakeId/interview-blueprints/:blueprintId`, protected by `x-internal-orchestrator-token`.
- **Pipeline** (`planner/blueprint-orchestrator.js`; each stage is recorded in `failureStage`):
  1. Competency planner: dedupe, rank MUST > PREFERRED > OPTIONAL, cap by duration.
  2. Stage planner using `templates/interview-template.registry.js`.
  3. Question generator: deterministic slots, with wording from one Gemini call. **If that call fails it falls back to template text.**
  4. Rubric generator.
  5. Validator: any error → NEEDS_REVIEW instead of READY.
  6. Persist in a transaction and mark older unlocked blueprints SUPERSEDED.
- **Blueprint statuses:** QUEUED, GENERATING, READY, NEEDS_REVIEW, FAILED, SUPERSEDED, ARCHIVED. M5 sets `isLockedForSession` and records a SHA-256 checksum.

### Module 5: Live AI Interview Orchestrator
`modules/interview-orchestrator` · doc `MODULE_5_INTERVIEW_ORCHESTRATOR.md`

- **Candidate routes:**
  - `POST /api/v1/interview-intakes/:intakeId/interview-sessions`
  - `/api/v1/interview-sessions/:id/{start,pause,resume,end,interrupt}`
  - `POST /:id/turns`: multipart audio up to 10 MB or text; 30 per minute per user
  - `GET /:id`, `/transcript`, `/progress`
- **Internal routes** (`x-internal-orchestrator-token`): `/api/v1/internal/interview-sessions/:id/{turns,context,complete,interrupt,turns/:turnId/retry-tts}`.
- **Models:**
  - `InterviewSession`: CREATED, READY, IN_PROGRESS, PAUSED, COMPLETING, COMPLETED, ABANDONED, FAILED. Also `stateVersion`, `stageProgress`, asked/completed/skipped question IDs, follow-ups per question, `practiceMode`.
  - `InterviewTurn`: unique on (session, turnNumber) and (session, idempotencyKey).
  - `SessionMemory`: rolling summary, key claims (≤25), a 6-turn window, competency coverage.
  - `InterviewEvent`: audit log and outbox.
- **Turn algorithm** (`runtime/interview-runtime.service.js` `processTurn`):
  1. Check ownership.
  2. Replay if the idempotency key was already seen.
  3. Check `expectedStateVersion`.
  4. **STT:** ElevenLabs, falling back to Gemini. PARTIAL transcripts are ignored; EMPTY ones get a clarification prompt.
  5. Load the blueprint, memory and candidate context.
  6. **Classify the answer** (`conversation/answer-classifier.js`): regex fast path, then LLM.
  7. Call the **interviewer LLM** (`conversation/interviewer.agent.js`, prompt `module5.interviewer.v2`, Zod-validated).
  8. **Adaptive decision** (`adaptive/adaptive-engine.js`): hard overrides first, then `probe-validator.js` checks the LLM's proposal against the blueprint's follow-up policies, stage order, duplicate questions and time budget. If the proposal fails, a deterministic fallback decides.
  9. Choose the action: follow-up, next question, next stage, or wrap-up.
  10. **TTS:** ElevenLabs; on failure the client is told to use browser speech.
  11. One transaction: update the session (version-checked), insert the candidate and AI turns, update memory, write events, and add the completion outbox event when the interview finishes.
- **Practice modes:** `REALISTIC_MOCK`, `GUIDED_PRACTICE`, `FOCUSED_SKILL_PRACTICE`.

### Module 8: Guided and Focused Practice (inside M5)
`modules/interview-orchestrator/practice/*` · config `GUIDED_PRACTICE_*`, `FOCUSED_PRACTICE_MAX_QUESTIONS` · no separate doc or migration

- **Focused Skill Practice:** an immutable `executionSnapshot` containing only questions for one competency (≤5).
- **Guided Practice:**
  - Routes: `POST /:id/hint` (LIGHT → STRUCTURE → CONCEPT, max 3), `POST /:id/attempts` (max 3), `GET /:id/feedback`, `POST /:id/retry`, `POST /:id/continue`.
  - Feedback reuses M7's answer-improvement service.
  - Only the latest attempt is evaluated.
  - `continue` writes the chosen attempt into the turn ledger.

### Module 6: Interview Evaluation and Reporting
`modules/interview-evaluation` · doc `MODULE_6_INTERVIEW_EVALUATION.md`

- **Routes** (`/api/v1/interview-sessions/:id/`):
  - `POST evaluation`
  - `GET evaluation/status | evaluation/questions | evaluation/competencies | evaluation | report | report/history`
  - `POST evaluation/retry` (recruiter only)
  - `/api/v1/interview-evaluations/:evaluationId/reviews` (recruiter human review)
- **Pipeline:**
  1. Assemble the transcript. The session must be COMPLETED or ABANDONED and the blueprint checksum must match. Turns are deduplicated; PARTIAL and EMPTY ones are dropped.
  2. Evaluate each question:
     - Deterministic results first: NOT_ASKED, INTERRUPTED, INVALID_TRANSCRIPT, NOT_ANSWERED.
     - Otherwise a Gemini rubric call (30 s timeout, Zod).
     - **Every quote is checked verbatim** against the candidate's turns. With no verified evidence the rating is null (INSUFFICIENT_EVIDENCE); with LOW evidence the rating is capped at 3.
     - Questions run in batches of 3, upserted with `$setOnInsert` so a crashed run can resume.
  3. Score competencies, then compute coverage and the overall score.
  4. Generate reports and mark the outbox event DISPATCHED.
- **Scoring:**
  - Question rating: 1–5 (INSUFFICIENT … EXCELLENT).
  - Competency score: weighted mean of question ratings.
  - Coverage: evaluated / (planned − excluded) × 100.
  - Overall score:
    - Needs valid weights (summing to 1 or 100), coverage ≥ 50% and no rubric mismatch.
    - Formula: Σ(score·w)/Σw over assessed competencies; `percentage = overall × 20`.
    - Marked PROVISIONAL if any competency is unassessed.
    - Focused mode produces no overall score.
  - Scores are hidden from candidates unless `INTERVIEW_EVALUATION_EXPOSE_CANDIDATE_SCORES=true`.

### Module 7: Student Coaching / Decision Intelligence
`modules/decision-intelligence` · doc `MODULE_7_DECISION_INTELLIGENCE.md`

- **Routes:**
  - `POST/GET /api/v1/interview-sessions/:id/learning-insights[/generate|/answers]`
  - `POST/GET …/development-plan[/generate]`
  - `GET /api/v1/candidates/me/practice-history`, `/competency-progress`
  - `POST /api/v1/development-plans/:planId/objectives/:objectiveId/progress`, `GET /:planId/progress`
  - Internal (platform admin): `/api/v1/internal/evaluation-quality/sessions/:id`, `/evaluation-calibration/:orgId`
- **Outputs:**
  - Evaluation quality checks.
  - Calibration observations (only when an org is present).
  - Student insights: strengths are competencies scoring ≥3.5; development areas are those below 3.5 or with listed gaps.
  - Deterministic answer-improvement guidance.
  - A development plan with objectives for competencies scoring below 4, plus progress events.
  - Longitudinal comparisons only between like-for-like reports (same role, mode, evaluator version, difficulty and scale).
- **In practice everything here is deterministic.** The worker is created without an LLM provider, so the LLM paths never run.
- Recruiter decision services exist but are dead code (§16).

---

## 7. Backend: legacy feature layer

All routes use `protect` plus express-validator. Every LLM call goes through `services/gemini.service.js`:
- model `gemini-3.5-flash`, falling back to `-lite` on 503 or not-found;
- 3 retries with linear backoff;
- fenced JSON is parsed but **not schema-validated**;
- the user can supply their own key with the **`x-gemini-api-key`** header.

Prompts are in `utils/prompts.js`, with no injection delimiters.

| Feature | Endpoint(s) | Model | Notes |
|---|---|---|---|
| Resume analyzer | `POST /api/resume/analyze` | – | PDF only, 5 MB, pdf-parse → match score and skills. Nothing is stored. |
| JD analysis | `/api/job-analysis` CRUD | `JobAnalysis` | Skills, topics, keywords, 4-week roadmap |
| Study material | `POST /api/study/generate` | – | Direct `gemini-2.5-flash` call returning markdown. No limiter or retry. |
| MCQ generator | `/api/mcqs/generate`, CRUD | `MCQ` | `count` is unbounded. `correctAnswer` is sent to the client. |
| Assessment | `POST /api/assessments` | `Assessment` | Server-side score = correct / total × 100 |
| Question bank | `/api/interview/generate`, CRUD | `InterviewQuestion` | |
| Mock interview | `/api/mock-interview/start, /:id/answer, /:id/complete` | `MockInterview` | LLM scores each answer 0–10; average × 10 |
| Live interview (legacy "Shristi") | `/api/live-interview/start, /:id/turn, /:id/complete` | `LiveInterview` | Separate `LIVE_INTERVIEW_GEMINI_API_KEY`. Duplicates M5. |
| Transcription / TTS | `POST /api/transcribe`, `POST /api/transcribe/tts` | – | ElevenLabs, then Gemini. **The TTS route has no auth.** |
| History | `GET /api/history` | all legacy | Loads every collection into memory and paginates in JS |
| Dashboard | `GET /api/dashboard/stats` | all legacy | readiness = 0.4·assessmentAvg + 0.6·interviewAvg. `topicPerformance` is synthetic. |

---

## 8. Frontend (client)

### 8.1 Routing (`client/src/App.jsx`)
Every page is lazy-loaded. Protected routes are wrapped in `<ProtectedRoute><Layout/></ProtectedRoute>`, which uses Clerk `useAuth()` and redirects to `/login`.

| Path | Page | Auth |
|---|---|---|
| `/` | Landing | public |
| `/mock-interview-for-react-developers`, `/resume-based-interview-questions`, `/system-design-mock-interview`, `/mock-interview-for-freshers` | SEO landing pages | public |
| `/login/*`, `/register/*` | Clerk SignIn / SignUp | public |
| `/dashboard` | Dashboard (legacy stats, recharts) | protected |
| `/job-analysis` | JobAnalysis (+ study markdown) | protected |
| `/mcq-generator`, `/assessment/:id` | MCQ + timed test (90 s per question) | protected |
| `/interview-questions` | Question bank + PDF export | protected |
| `/mock-interview` | Legacy mock interview with voice | protected |
| `/live-interview` | **V1 pipeline client (Modules 1–8)** | protected |
| `/resume-analyzer` | Resume analyzer | protected |
| `/history` | History | protected |
| `/profile/*` | Clerk UserProfile, theme, API key | protected |

There is no 404 route.

### 8.2 Auth and API layer
- **Auth:** Clerk only. Tokens come from `getToken()` for each request: in `hooks/useApi.js`, in an axios interceptor fallback (`window.Clerk.session.getToken()`), and set by hand in the interview pages. A 401 triggers `Clerk.redirectToSignIn()`.
- **Base URL** (`api/axios.js`): `VITE_API_URL`; otherwise localhost:5000/api; otherwise the hard-coded Render URL.
- **Bring-your-own Gemini key:** `ApiKeyModal` stores the key in `localStorage.custom_gemini_key`. The interceptor sends it as `x-gemini-api-key` on **every** request.
- `api/endpoints.js` holds the endpoint map. `api/evalixV1.js` wraps the V1 API (`unwrap = res.data.data`).

### 8.3 LiveInterview.jsx (2,399 lines): the V1 orchestration client
1. `ensureV1Profile`, then create the intake, upload resume and JD (multipart), and submit.
2. `pollUntil` (1.5 s interval, 180 s timeout) on extraction status, then analyze and poll, then `completeReview`, then generate the blueprint and poll, then fetch the current blueprint.
3. Create and start a session, then the turn loop (`submitTurn`; guided mode uses hint, attempts, retry and continue).
4. End, then request evaluation and poll, then the report, insights, development plan and practice history.

**Voice in the browser:**
- **TTS hook:** `POST /transcribe/tts` (arraybuffer, 12 s timeout), played through `AudioContext`. On failure it falls back to `speechSynthesis` with 180-character chunks and a Chrome pause workaround.
- **STT hook:** `getUserMedia` (echo cancellation and noise suppression) with `MediaRecorder` (webm/opus, 250 ms slices) running alongside `webkitSpeechRecognition` as a fallback transcript. The recording goes to `POST /transcribe` (or as turn audio).
- After the AI speaks, the mic opens automatically. A text mode, fullscreen and a mic test are also available.

### 8.4 Theming and SEO
- `useTheme` toggles a `.dark` class from `localStorage.theme`. Each caller has its own state, and no inline script applies the theme before render, so dark-mode users see a light flash.
- `SEOHead.jsx` manages title, meta, OG/Twitter, canonical and JSON-LD by hand. `index.html` carries static meta, a large JSON-LD block and crawler fallback content. There is no SSR or prerendering.

---

## 9. AI / LLM and voice integration

| Use | Where | Model | Validation | Fallback |
|---|---|---|---|---|
| Resume/JD extraction | M2 `providers/llm.provider.js` | `AI_EXTRACTION_MODEL` (`gemini-3.5-flash`), JSON mode, temp 0.1, 8192 tokens | Zod + evidence substring check | Job-level retry |
| Semantic requirement matching | M3 | same | Zod; invented IDs dropped | none (job fails) |
| Question wording | M4 | same | Zod | deterministic template text |
| Answer classification | M5 | same | Zod | regex fast path |
| Interviewer turn | M5 | same, 20 s timeout | Zod + probe validator | deterministic adaptive engine |
| Answer evaluation | M6 | same, 30 s timeout | Zod + verbatim quote check | none per question (batch fails) |
| Coaching | M7 | wired but **disabled** (no provider) | – | deterministic generators |
| Legacy features | `services/gemini.service.js` | `gemini-3.5-flash` → `-lite` | JSON parse only | 3 retries |
| Study material | `services/studyGen.service.js` | `gemini-2.5-flash` | none | none |
| STT | ElevenLabs `scribe_v1` → Gemini `gemini-2.5-flash` → browser transcript | | | |
| TTS | ElevenLabs `eleven_flash_v2_5` → (legacy: Gemini TTS) → browser `speechSynthesis` | | | |

**Three separate Gemini wrappers** exist: `gemini.service.js`, `llm.provider.js` and `studyGen.service.js`. A new `GoogleGenAI` client is built on every call.

---

## 10. Security model

**Strengths:**
- Clerk JWT verification on almost all routes. Ownership is checked on V1 resources, and IDOR has tests.
- Defence in depth on uploads: magic-byte checks, a custom PDF/DOCX static scanner, zip-bomb limits, optional ClamAV, and a fail-closed security gate before extraction. Boot fails if unscanned extraction is enabled in production.
- Private storage with path-traversal guards, HMAC-signed URLs and constant-time comparisons.
- Prompt-injection delimiters, evidence verification, and candidate-safe serializers that hide rubrics and internal reasoning.
- Per-user rate limits on expensive V1 operations; helmet; a CORS allow-list.

**Weaknesses** (details in §16):
- **Test auth bypass:** `protect` accepts the `x-test-user-id` header or `Bearer test-token` whenever `NODE_ENV !== 'production'` **or** `ENABLE_TEST_AUTH=true`. The PM2 default env is `development`.
- **Hard-coded default secrets:** `INTERNAL_ORCHESTRATOR_SECRET`, `DOCUMENT_SIGNING_SECRET` and `JWT_SECRET` all have fallbacks committed in `config/env.js`.
- `POST /api/transcribe/tts` is unauthenticated, so anyone can spend the server's ElevenLabs and Gemini quota.
- Recruiter roles can read and review evaluations across organisations, because sessions never get an `organizationId`.
- The user's Gemini key is stored in plaintext localStorage and sent on every request.
- No CSP or security headers on Vercel. In-memory rate limits are multiplied by the number of PM2 instances.
- MCQ answers are exposed to the client before the test.

---

## 11. Data model reference

**Legacy collections** (`server/models`): `JobAnalysis`, `MCQ`, `Assessment`, `InterviewQuestion`, `MockInterview`, `LiveInterview`. All have a `userId` (Clerk ID) but no `userId` indexes.

**V1 collections** (by module):

| Module | Models (collection) | Key uniqueness / indexes |
|---|---|---|
| M1 | `CandidateProfile`, `CandidateExperience`, `CandidateProject`, `CandidateSkill`, `CandidateDocument`, `TargetJobProfile`, `InterviewIntake` | profile `userId` unique; skill (profile, normalizedName) unique; document `storageKey` unique |
| M2 | `DocumentExtractionJob`, `DocumentExtraction`, `IntakeIntelligenceRun` | job unique (intake, doc, checksum, extractorVer, schemaVer); extraction unique (doc, checksum, ver) = cache |
| M3 | `CandidateJobAnalysis`, `CandidateRequirementAssessment`, `CandidateClaimReview`, `CandidateAnalysisJob` | (intake, analysisVersion); (analysis, requirementId); (analysis, claim, reviewVersion); job `idempotencyKey` |
| M4 | `InterviewBlueprint`, `BlueprintJob` | (intake, blueprintVersion); job idempotency |
| M5/M8 | `InterviewSession` (`interview_sessions`), `InterviewTurn` (`interview_turns`), `SessionMemory`, `InterviewEvent` (`interview_session_events`), `PracticeAttempt`, `PracticeHint` | turn (session, turnNumber) and (session, idempotencyKey) |
| M6 | `InterviewEvaluationRun`, `InterviewEvaluationJob`, `QuestionEvaluation`, `CompetencyEvaluation`, `InterviewReport`, `EvaluationReviewEvent` | job idempotency |
| M7 | `StudentPracticeReport`, `CandidateDevelopmentPlan`, `DevelopmentProgressEvent`, `EvaluationQualityReport`, `EvaluationCalibrationObservation/Summary`, `DecisionIntelligenceJob`, (deprecated) `RecruiterDecisionRecord`, `DecisionSupportReport` | job idempotency |

Indexes are synced by `server/database/migrations/00N_*.js` (`npm run migrate`, `migrate:module2` … `migrate:module7`). Migrations 003 and 004 run as soon as they are `require`d, because they lack a `require.main` guard. M8 models have no migration.

**Entity relationships (V1):**
`User (Clerk)` → 1 `CandidateProfile` → N `InterviewIntake` (each with 1 `TargetJobProfile`, a resume `CandidateDocument` and an optional JD document). Each intake → N `IntakeIntelligenceRun` / `DocumentExtraction` → N `CandidateJobAnalysis` (versioned) → N `InterviewBlueprint` (versioned) → N `InterviewSession` → N `InterviewTurn`. Each session → N `InterviewEvaluationRun` → `QuestionEvaluation`, `CompetencyEvaluation`, `InterviewReport` → `StudentPracticeReport`, `CandidateDevelopmentPlan`.

---

## 12. API reference

**Response envelope:** V1 returns `{ success: true, data }`. Errors return `{ success:false, message, error, code?, details? }`.

**Auth headers:**
- `Authorization: Bearer <Clerk JWT>` on nearly every route.
- `x-gemini-api-key` (optional, legacy routes).
- `x-internal-orchestrator-token` (internal M4/M5 routes).
- `x-internal-platform-token` (internal M7 routes).

```
GET    /api/health

# Legacy (/api)
/api/job-analysis  /api/mcqs  /api/assessments  /api/interview  /api/mock-interview
/api/resume/analyze  /api/dashboard/stats  /api/history  /api/study/generate
/api/transcribe  /api/transcribe/tts  /api/live-interview

# V1 (/api/v1)
/candidates/profile | /experiences | /skills | /projects             (M1)
/candidates/me/practice-history | /competency-progress                (M7)
/interview-intakes  [POST, GET]  /:id [GET, PATCH]  /:id/revisions
/interview-intakes/:id/resume | /job-description | /submit          (M1)
/interview-intakes/:id/intelligence[/status|/resume|/job-description|/retry]   (M2)
/interview-intakes/:id/candidate-intelligence[/analyze|/status|/profile|/requirements|/claims/:claimId/review|/reviews|/complete-review]  (M3)
/interview-intakes/:id/interview-blueprints/[generate|regenerate|status|current|history|:bpId|:bpId/questions]  (M4)
/interview-intakes/:id/interview-sessions                            (M5 create)
/interview-sessions/:id[/start|/pause|/resume|/end|/turns|/interrupt|/transcript|/progress]  (M5)
/interview-sessions/:id/[hint|attempts|feedback|retry|continue]      (M8)
/interview-sessions/:id/evaluation[/status|/questions|/competencies|/retry] | /report[/history]  (M6)
/interview-evaluations/:evaluationId/reviews                         (M6 recruiter)
/interview-sessions/:id/learning-insights[/generate|/answers] | /development-plan[/generate]  (M7)
/development-plans/:planId/objectives/:objectiveId/progress | /:planId/progress  (M7)
/documents/:id/download-url | /download | DELETE /:id               (M1)
/internal/interview-intakes/:id/interview-blueprints/:bpId          (M4 internal)
/internal/interview-sessions/:id/[turns|context|complete|interrupt|turns/:turnId/retry-tts]  (M5 internal)
/internal/evaluation-quality/sessions/:id | /internal/evaluation-calibration/:orgId  (M7 platform admin)
```

---

## 13. Configuration and environment

**Client (`client/.env`):** `VITE_CLERK_PUBLISHABLE_KEY` (required; the app throws without it) and `VITE_API_URL`.

**Server (`server/.env`, full template in `server/.env.example`; defaults in `server/config/env.js`):**

| Group | Variables |
|---|---|
| Core | `PORT`=5000, `NODE_ENV`, `MONGODB_URI`, `CLIENT_URL`, `CLERK_SECRET_KEY`, `JWT_SECRET` (legacy, largely unused) |
| AI / voice | `GEMINI_API_KEY`, `LIVE_INTERVIEW_GEMINI_API_KEY`, `AI_EXTRACTION_MODEL`=`gemini-3.5-flash`, `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` |
| M1 storage | `DOCUMENT_STORAGE_PROVIDER`=local, `DOCUMENT_STORAGE_PATH`, `MAX_DOCUMENT_SIZE_BYTES`=5MB, `DOCUMENT_SIGNED_URL_TTL_SECONDS`=300, `DOCUMENT_RETENTION_DAYS`=90 (not enforced anywhere found), `DOCUMENT_SIGNING_SECRET`, `MALWARE_SCAN_ENABLED`=true, `CLAMAV_HOST/PORT/TIMEOUT_MS` |
| M2 | `DOCUMENT_EXTRACTION_*`: enabled, max pages 30, max characters 100k, chunk 12000/800, concurrency 2, attempts 3, retry delay, lease 120 s, heartbeat, timeout, `ALLOW_UNSCANNED`(+`_OVERRIDE`), manual retry cooldown and rate, max DOCX uncompressed size |
| M3 | `CANDIDATE_INTELLIGENCE_*`: enabled, concurrency, attempts, retry delay, lease, semantic matching on/off |
| M4 | `INTERVIEW_BLUEPRINT_*`: enabled, default duration 45, concurrency, attempts, lease, regenerate rate. `INTERNAL_ORCHESTRATOR_SECRET` |
| M5 | `INTERVIEW_ORCHESTRATOR_*`: max follow-ups 2, thinking grace 30 s, inactivity 300 s (not enforced), memory snapshot interval, LLM timeout 20 s, require consent, turn rate 30/min |
| M6 | `INTERVIEW_EVALUATION_*`: concurrency, attempts, lease, batch size 3, min coverage 50, expose candidate scores (false), retry rate |
| M7 | `DECISION_INTELLIGENCE_*`: concurrency, attempts, lease, calibration min samples 5. `PLATFORM_ADMIN_SECRET` |
| M8 | `GUIDED_PRACTICE_MAX_HINTS`=3, `GUIDED_PRACTICE_MAX_ATTEMPTS`=3, `FOCUSED_PRACTICE_MAX_QUESTIONS`=5 |
| Ops | `LOAD_TEST` (disables morgan), `ENABLE_TEST_AUTH` (**dangerous**) |

---

## 14. Testing, CI and load testing

### Server tests (`server/tests`, `node:test` + mongodb-memory-server)
- Suites: module1 (intake), module2 (parsers, evidence, extractors, integration), module3–8 (unit + integration), module5 contextual intelligence, `stateMachine.unit.test.js`, `malware-scanner.test.js`.
- **Result at audit time:** `node --test tests/*.test.js` → **119 tests, 17 suites, 119 pass, 0 fail** (≈65 s).
- Run one module: `npm run test:module1` … `npm run test:module8`, `test:module5:context`.
- **`npm test` runs only `server/test.js`** (legacy transcription assertions). `malware-scanner.test.js` has no npm script.

### Client tests
- Two smoke tests: `Dashboard.test.jsx` (3 cases, heavily mocked) and `Landing.test.jsx` (1 case). No tests for the API layer, voice hooks or flows. No end-to-end tests.

### CI (`.github/workflows/ci.yml`)
Runs on push or PR to `main`, ubuntu, Node 20:
1. client `npm ci || npm install` → build → `npm run test` → lint
2. server `npm ci || npm install` → `npm test`

**Gap:** CI never runs the 119 module tests. There is also no caching, no `npm audit` and no deploy step, and `|| npm install` hides lockfile drift.

### Load testing (`k6-tests/`)
10 scripts, 100 virtual users for 15 s each; thresholds p95 < 1 s and errors < 5%. Auth uses the test bypass headers. Scripts 01–09 are GET list endpoints; 10 POSTs `/transcribe/tts`. **No V1 endpoints and no AI generation endpoints are load-tested.** Run with `npm run test:load` or `npm run test:k6` (PowerShell).

---

## 15. Deployment and operations

**Local development:**
```bash
# prerequisites: Node 20+, MongoDB (local or Atlas; replica set needed for real transactions)
cd server && npm install && cp .env.example .env   # fill CLERK_SECRET_KEY, GEMINI_API_KEY, MONGODB_URI, ...
npm run migrate && npm run migrate:module2 ... migrate:module7   # sync indexes
npm run dev            # http://localhost:5000
cd ../client && npm install   # create .env with VITE_CLERK_PUBLISHABLE_KEY, VITE_API_URL
npm run dev            # http://localhost:30001 (vite.config.js). The README's 5173 is out of date.
```

**Production:**
- Client on Vercel (`vercel.json` SPA rewrite).
- API on Render, or self-hosted with PM2 (`npm run pm2:start`, cluster `instances: 'max'`).
- Uploaded files go to the local disk (`server/storage/private`, gitignored). On Render or any ephemeral host, **files are lost on redeploy**, and PM2 or multiple instances do not share a disk.

**Operational characteristics:**
- Every PM2 instance runs all 5 workers and all startup reconciles. Job claims are atomic, so this is safe for correctness but means duplicate polling load.
- No structured logging, metrics, tracing or alerting. `console.*` only.
- No sweeper for abandoned sessions, and no document-retention job (despite `DOCUMENT_RETENTION_DAYS`).

---

## 16. Findings: bugs, risks and debt

Severity: 🔴 high (security or broken user-facing flow) · 🟠 medium (correctness or reliability) · 🟡 low (quality or debt).
✅ = re-verified directly during this audit; the rest come from a full code read with file references.

### 16.1 Security
| # | Sev | Finding | Location |
|---|---|---|---|
| S1 | 🔴 | ✅ `POST /api/transcribe/tts` has no `protect`, so anonymous users can burn ElevenLabs/Gemini quota | `server/routes/transcription.routes.js:33` |
| S2 | 🔴 | ✅ Test auth bypass is active whenever `NODE_ENV !== 'production'` or `ENABLE_TEST_AUTH=true`. The PM2 default env is `development`. | `server/middleware/auth.js:29-45`, `ecosystem.config.js` |
| S3 | 🔴 | ✅ Hard-coded fallback secrets (`INTERNAL_ORCHESTRATOR_SECRET`, `DOCUMENT_SIGNING_SECRET`, `JWT_SECRET`). If unset in production, internal rubric and session routes are open to anyone who reads the repo. | `server/config/env.js` |
| S4 | 🟠 | Recruiters from any org can read and review any session's evaluation; `organizationId` is never set on sessions | `interview-evaluation.service.js:287,457-536` |
| S5 | 🟠 | User Gemini key kept in plaintext localStorage and sent on every request; the modal text misdescribes where it goes | `client/src/api/axios.js:42-45`, `ApiKeyModal.jsx:130` |
| S6 | 🟠 | Prompt delimiters aren't escaped: a document containing `[/BLOCK]` or `</UNTRUSTED_DOCUMENT_CONTENT>` can break out | `document-intelligence/extraction/chunker.js:7-13` |
| S7 | 🟡 | `GET /api/mcqs/:id` returns `correctAnswer` before the test | `controllers/mcq.controller.js:55-71` |
| S8 | 🟡 | No CSP or security headers on Vercel; the production API URL is hard-coded in the client; `withCredentials` is unnecessary | `client/vercel.json`, `client/src/api/axios.js` |
| S9 | 🟡 | PDF `/Encrypt` check reads only the first 64 KB (the trailer is usually at the end) | `parsers/pdf.parser.js:24-30` |
| S10 | 🟡 | Per-IP in-memory rate limits, multiplied by the PM2 instance count | `middleware/rateLimiter.js` |

### 16.2 Correctness bugs
| # | Sev | Finding | Location |
|---|---|---|---|
| B1 | 🟢 | **RESOLVED (2026-12-06)** — one canonical enum in `common/domain/interview-types.js` is used by M1, M4 and M5, with alias normalisation, a dedicated SYSTEM_DESIGN template, migration `008_canonical_interview_types.js` and `tests/interview-types.test.js`. *Original finding:* **interviewType enum mismatch:** intake allows `BEHAVIORAL`/`SYSTEM_DESIGN`, blueprint allows `BEHAVIOURAL`/`ROLE_SPECIFIC`. The value is copied straight across, so such intakes fail blueprint persistence → retries → FAILED. | `intake/interviewIntake.model.js:4`, `interviewBlueprint.model.js:57`, `blueprint-orchestrator.js:80` |
| B2 | 🔴 | ✅ **Answer classifier misreads commands:** single words like "pass", "wait", "skip", "hint" anywhere in an answer trigger skip/pause/hint *before* the substantive check, e.g. "we pass the JWT…" skips the question | `interview-orchestrator/conversation/answer-classifier.js:38-48,78-128`, `adaptive-engine.js:222-242` |
| B3 | 🔴 | History delete is broken: `mutate(null, {url})` sends `DELETE` to the base URL | `client/src/pages/History.jsx:33-43` |
| B4 | 🟠 | ✅ Intake status never advances beyond READY_FOR_ANALYSIS. The M2 reconcile keeps rescanning the same first 50 intakes every 30 s, so intakes after the 50th are never reconciled. | `extraction-orchestrator.js:172-191` |
| B5 | 🟠 | `refreshRunStatus` read-compute-write race: if the resume and JD jobs finish together, the run can stay PARTIALLY_COMPLETED | `extraction-orchestrator.js:196-246` |
| B6 | 🟠 | Focused practice leaks non-focused questions (`stagePlan` vs `stages` mismatch; the question manager falls back to the full list) | `focused-practice.service.js:69-71`, `question-manager.js:38-47` |
| B7 | 🟠 | Multipart turn submission: `z.number()` on `confidence`/`expectedStateVersion` rejects string form fields | `interview-orchestrator.routes.js:136-142` |
| B8 | 🟠 | Gemini STT fallback has no try/catch, so a failure returns 500 instead of an empty transcript | `voice/stt.adapter.js:84-102` |
| B9 | 🟠 | Guided practice sessions cannot be ended (`endSession` rejects GUIDED_PRACTICE) | `interview-runtime.service.js:563-568` |
| B10 | 🟠 | ✅ M7 `overallPracticeScore` is always null: it reads `evaluationRun.overallScore`, but the score lives under `evaluationSummary` | `coaching/student-insight.service.js:217` |
| B11 | 🟠 | M7 review label checks `REVIEWED`/`REVIEW_IN_PROGRESS`, which aren't in the enum, so ACCEPTED/ADJUSTED show as AI_ONLY | `student-insight.service.js:209-211` |
| B12 | 🟠 | M6: a weight error (`INVALID_OR_MISSING_WEIGHTS`) still marks the run COMPLETED; one failing question fails the whole batch and run | `evaluation.worker.js:107-114` |
| B13 | 🟠 | M4 reconcile on restart re-enqueues with intake defaults and can supersede a user's regenerated blueprint | `blueprint-orchestrator.js:335-350` |
| B14 | 🟠 | ✅ Duplicate-key (11000) errors return 503 "Database connection error", because the `MongoServerError` branch overwrites the earlier mapping | `middleware/errorHandler.js:17,35-38` |
| B15 | 🟠 | Deleting a document removes the physical file even when deduplicated records or revisions still reference it | `documents/document.service.js:183-191` |
| B16 | 🟡 | Temp upload files leak when an intake upload fails a 404/409 check before storage | `intake.service.js:108-119,149-160` |
| B17 | 🟡 | M3: resume-reported experience is never used (`?? ` on a field that defaults to 0); experience months are counted inclusively (one extra month) | `analysis-orchestrator.js:278-281`, `experience-analyzer.js:49` |
| B18 | 🟡 | JD merge overwrites fields with `undefined`; schema defaults a missing `requirementType` to MUST_HAVE | `chunker.js:168`, `jd.schema.js:71-77` |
| B19 | 🟡 | Legacy: out-of-range `questionIndex` causes 500s; `count`/`totalQuestions` unbounded; legacy live interview averages to 100 when only small talk occurred; mock-interview skills hard-coded | `assessment/mockInterview/liveInterview` controllers |
| B20 | 🟡 | Profile page reads `user_gemini_api_key`, but the modal writes `custom_gemini_key` | `client/src/pages/Profile.jsx:14` |
| B21 | 🟡 | `InterviewSession.candidateAnalysisId` refers to the wrong model name (`CandidateAnalysis` instead of `CandidateJobAnalysis`) | `session/interviewSession.model.js` |

### 16.3 Reliability and architecture
| # | Sev | Finding |
|---|---|---|
| R1 | 🟠 | **Handoffs depend on the client:** no automatic M2→M3 or M3→M4 trigger. M6 picks up the outbox only at worker startup (50 events). If the user closes the tab, the pipeline stalls until the next restart. |
| R2 | 🟠 | Workers for M3, M4, M6 and M7 have **no heartbeat or lease fencing**. A long LLM call can exceed the 120 s lease and run twice. Lease reclaim ignores `maximumAttempts`, so a job that crashes the process is retried forever. |
| R3 | 🟠 | Workers run inside every web process (PM2 cluster): no separation between API and worker scaling. |
| R4 | 🟠 | Local-disk document storage is incompatible with ephemeral or multi-instance hosting. |
| R5 | 🟠 | `withTransaction` silently drops transactions on standalone Mongo. Production needs a replica set (Atlas provides one). |
| R6 | 🟡 | M5 inactivity timeout is computed but never enforced, so abandoned sessions stay IN_PROGRESS forever. Pause/resume skip the `stateVersion` check. |
| R7 | 🟡 | M7 LLM paths are disabled (`new DecisionIntelligenceWorker()` gets no provider). Guided hints never use the LLM. |
| R8 | 🟡 | History endpoint loads entire collections into memory. Legacy models lack `userId` indexes. |

### 16.4 Code quality and debt
- **Duplication:**
  - The legacy live-interview/mock/resume/JD features overlap with V1 Modules 2–6.
  - Three Gemini wrappers.
  - Two STT/TTS stacks (M5 adapters import helpers from the legacy controller).
  - Near-identical M6 and M7 job repositories.
  - About 450 lines of voice hooks copy-pasted between `LiveInterview.jsx` and `MockInterview.jsx`.
- **Giant client files:** `LiveInterview.jsx` 2,399 lines (~40 `useState`), `Landing.jsx` 1,707, `Dashboard.jsx` 1,383, `MockInterview.jsx` 1,260.
- **Dead code:**
  - Server: `ocr.adapter.js`; M7 recruiter services; unused M5 states COMPLETING/FAILED; `time-manager` helpers; identical-branch ternaries (`analysis-orchestrator.js:313`, `deterministic-matcher.js:94`, `session-assembler.js:50-60`).
  - Client: unused UI components (MagneticButton, TiltCard, CustomCursor, Preloader, ProgressBar, Footer), dead functions in LiveInterview.
  - Unused dependencies: `@deepgram/sdk`, `lenis`, `react-dropzone`.
- **Dashboard and History ignore V1 sessions.** `topicPerformance` on the dashboard is synthetic, not measured.
- **Docs are out of date:**
  - The README claims "Gemini 1.5 Flash" and dev port 5173.
  - `docs/architecture.md` describes only the legacy MVC flow.
  - The MODULE_1/2/3/7 docs disagree with the code on defaults, state names, environment variable names, the malware-scan default, and "501 for practice modes".
  - There is no Module 8 doc.
- **Tooling:** ESLint is configured for React 18.2, and `no-undef` is only a warning. A TypeScript config exists with no TS files. Migrations 003/004 have side effects on `require`.

---

## 17. Recommended roadmap

**P0 (security and broken flows; small changes):**
1. Add `protect` (plus a rate limiter) to `POST /api/transcribe/tts`.
2. Make the test auth bypass require an explicit `ENABLE_TEST_AUTH=true` together with `NODE_ENV==='test'`. Remove the `NODE_ENV !== 'production'` branch.
3. Refuse to boot in production when `INTERNAL_ORCHESTRATOR_SECRET`, `DOCUMENT_SIGNING_SECRET` or `PLATFORM_ADMIN_SECRET` still have their default values.
4. ~~Unify the interviewType enums.~~ Done: canonical enum, SYSTEM_DESIGN template, migration 008, regression tests.
5. Classifier: run the command regexes only on short utterances (fewer than ~4 words) or with whole-utterance anchors.
6. Fix History delete, the Profile key name, the 11000 mapping in the error handler, and the M7 `overallScore` path.

**P1 (reliability):**
7. Chain the pipeline on the server side. On M2 run COMPLETED → enqueue M3. On review complete → optionally enqueue M4. Run the M6 outbox dispatcher periodically, not only at startup. Update intake status as stages progress (which also fixes the reconcile starvation).
8. Extract M2's lease, heartbeat and fencing worker into a shared base class and use it for M3, M4, M6 and M7. Respect `maximumAttempts` on reclaim.
9. Move workers into a separate process (`worker.js`), or move to BullMQ/Redis, and use a shared rate-limit store.
10. Implement an S3/GCS storage adapter (the interface already exists).
11. Run all `server/tests` in CI (Mongo memory server works on ubuntu) and add the malware-scanner suite.

**P2 (consolidation):**
12. Retire the legacy live interview, mock interview and resume/JD analysis in favour of V1, and point Dashboard and History at V1 data.
13. Use one Gemini client wrapper with retries, schema validation and a shared client instance.
14. Split `LiveInterview.jsx` into a pipeline hook, a voice hook (shared with MockInterview) and view components.
15. Refresh the README and architecture docs. Fix the drift in the MODULE docs and write a MODULE_8 doc.
16. Add observability: structured logs (pino), request IDs, worker metrics, and alerts on FAILED jobs.

---

## 18. Quick orientation for agents

- **Starting points:** `server/app.js` (every route), `server/server.js` (workers), `server/config/env.js` (every setting), `client/src/App.jsx` (every page), `client/src/api/evalixV1.js` (V1 client contract), `client/src/pages/LiveInterview.jsx` (the full V1 flow as the user experiences it).
- **Adding a V1 feature:** follow a module's structure: `*.routes.js` (Zod + `protect`) → `*.controller.js` → `*.service.js` → `*.repository.js` → `*.model.js`. Long LLM work goes in a `jobs/` worker with an idempotency key. Add a `00N_*` migration for indexes, plus `tests/moduleN.{unit,integration}.test.js`.
- **LLM calls in V1:** use `GeminiExtractionProvider` (`modules/document-intelligence/providers/llm.provider.js`). Always Zod-validate, wrap untrusted text in delimiters, and verify evidence quotes.
- **Candidate vs internal data:** never return rubrics, adaptive reasoning or LLM metadata to candidates. Use the existing serializers (`toCandidate*`).
- **Run tests:** `cd server && node --test tests/*.test.js` (full suite, about 1 minute, no external services needed). `cd client && npm test`.
- **Local test auth:** outside production, send `Authorization: Bearer test-token` and `x-test-user-id: <id>` (with `x-test-org-role` for recruiter routes).
- **Watch out for:** the two parallel backends (`/api` legacy vs `/api/v1`), the `BEHAVIORAL` (interview type, canonical) vs `BEHAVIOURAL` (M3 requirement category / stage type) spelling, in-process workers, and outdated module docs. **Trust the code over the docs.**
