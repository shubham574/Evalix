# Evalix — System Audit

Date: 2026-12-13 / 14. Branch audited: `feat/agentic-shristi` at `067062d`. This audit was made from the code and git history. It does not rely on `docs/PROJECT_AUDIT.md`, which is partly out of date.

Method: the M5 interviewer (runtime, agent, classifier, adaptive engine, memory, prompts) was read line by line. The preparation pipeline (M1–M4), the voice stack, and the database, security and infrastructure layer were each traced end to end. Every claim below cites code. Every latency figure was measured; see [`docs/performance/BASELINE_REPORT.md`](../performance/BASELINE_REPORT.md). Nothing here is an estimate unless it says so.

Severity: **P0** = security or data exposure, **P1** = user-visible failure or a major latency cost, **P2** = correctness or reliability risk, **P3** = hygiene.

---

## 1. Repository at a glance

| Area | Size | Notes |
|---|---|---|
| `server/` | Express 5 modular monolith, 8 v1 modules + legacy `/api/*` | Workers run **inside the HTTP process** (`server.js:15-29`) |
| `client/` | React 19 / Vite 8 | `LiveInterview.jsx` is 2,700 lines and is also the preparation-pipeline orchestrator |
| Tests | 28 `node --test` suites (226 tests at baseline) + 3 vitest files | **CI ran none of the server suites** (see §7) |
| LLM | `gemini-3.5-flash` through LangChain (`LLM_ENGINE=langchain` by default) | Interviewer, extraction, semantic match, question wording, evaluation |
| Voice | Legacy: push-to-talk → ElevenLabs Scribe STT → M5 → ElevenLabs TTS. Beta: Gemini Live (`gemini-4-live`) behind flags | |

Largest files: `client/src/pages/LiveInterview.jsx` (2,700 lines), `server/.../interview-runtime.service.js` (1,627), `client/src/pages/MockInterview.jsx` (1,320), `guided-practice.service.js` (881).

## 2. The interview lifecycle as it actually runs

```text
Browser (LiveInterview.jsx handleStart)              Server
-------------------------------------------------    ------------------------------------------------
ensureV1Profile → POST /candidate profile            M1 candidate.service (tx)
POST /interview-intakes                              M1 intake.service (tx: TargetJobProfile + Intake)
POST /:id/resume        (sequential)                 M1 document.service: validate, scan, store (in tx)
POST /:id/job-description                            "
POST /:id/submit                                     M1 → in-process event INTERVIEW_INTAKE_SUBMITTED
poll GET /intelligence/status every 1.5 s            M2 extraction worker (event-driven claim; 3 s poll backstop)
                                                       resume: N chunk LLM calls (concurrency 3)
                                                       JD:     M chunk LLM calls (SEQUENTIAL)
POST /candidate-intelligence/analyze  ◄── browser    M3 analysis job → worker poll ≤ 2 s → 0–1 LLM call
poll status every 1.5 s
POST /complete-review   ◄── browser (auto, no UI)    M3 review snapshot (DB only)
POST /interview-blueprints/generate ◄── browser      M4 job → worker poll ≤ 2 s → 1 batched LLM call
poll status every 1.5 s
POST /interview-sessions          ◄── browser        M5 createSession (tx)
GET voice-config, POST /start     ◄── browser        M5 startSession → ElevenLabs TTS **before** DB commit
--- interview ---
record (push-to-talk) → POST /api/transcribe         ElevenLabs Scribe (→ up to 4 Gemini models in sequence)
POST /interview-sessions/:id/turns                   M5 processTurn: 1 planner LLM call → full TTS → tx
POST /api/transcribe/tts  ◄── SECOND TTS of the same text (client discarded the first one)
```

Critical-path LLM calls before the first question: typically 4, three of them in sequence: (resume ∥ JD) → semantic match → question wording.

## 3. M5 — the live interviewer (most important)

### 3.1 What is already right

- **One structured LLM call per turn** (`interviewer.agent.js`, prompt `module5.interviewer.v3`). That single call does answer understanding, intent, the next action and the spoken reply. There is no separate classifier call. `answer-classifier.js` no longer runs regex over substantive answers.
- **Command detection matches only whole utterances** (`command-detector.js`). "We pass the JWT through middleware" is **not** a skip. Utterances over 10 words are never treated as commands. All 26 non-command benchmark utterances were verified (test `module5.conversation-quality`).
- **The LLM never mutates state.** `adaptive-engine.js` and `probe-validator.js` validate every proposal against the follow-up caps, blueprint order, duplicate-question rules, time budget and leakage rules.
- **Memory** (`memory.service.js`) is bounded, deterministic and idempotent per turn key. It is written in the same transaction as the turns, and only a window of up to 8 recent turns is sent to the model, never the whole transcript.
- **Concurrency:** per-session turn lock, `stateVersion` optimistic locking, idempotency keys with replay.

### 3.2 Why Shristi felt like she "did not understand" answers: root causes

| # | Sev | Finding | Evidence |
|---|---|---|---|
| M5-1 | **P1** | **A correct understanding is thrown away whenever the proposed *action* is illegal.** If the planner proposes `ASK_FOLLOW_UP` after the follow-up cap is reached, or `MOVE_NEXT_QUESTION` with no question left in the stage, the validator rejects it and the engine replaces the whole response with a canned line: "Thanks, that is helpful. Let's move to the next question: …". This is the "ignores my answer" symptom. | `adaptive-engine.js` `resolveAdaptiveDecision` (validation failure → `buildDeterministicFallbackDecision`) |
| M5-2 | **P1** | **The interviewer's temperature and output cap were silently ignored.** The agent passes `temperature: 0.4, maxOutputTokens: 1200` per call. The default LangChain provider builds its models once and ignores per-call values, so the interviewer actually ran at **temperature 0.1** with a **32,768-token** output cap. Low temperature makes the phrasing stiff and repetitive. | `langchain.provider.js` constructor and `buildModelChain`; `interviewer.agent.js:293-300` |
| M5-3 | **P1** | **Planner latency: p50 5.3 s, p95 12.2 s (measured).** About 300–800 hidden "thinking" tokens per call (total − prompt − completion), with no thinking configuration. A further provider-side tail produced individual calls of 17–20 s; one hit the 20 s timeout. | BASELINE_REPORT §2 |
| M5-4 | P2 | **"Repeat" and "clarify" repeated the wrong question.** The deterministic fallbacks used the *blueprint* question text. If Shristi had just asked a follow-up, "can you repeat that?" re-asked the core question instead. | `adaptive-engine.js` (`currentText = questionText(currentQuestion)`) |
| M5-5 | P2 | **The same question was asked twice in one reply.** `ensureQuestionSpoken` appended the canonical next question whenever the LLM's paraphrase shared less than 50% of tokens with it, which made two versions of the same question back to back. | `adaptive-engine.js:33-55` |
| M5-6 | P2 | **"What do you mean?" got no real clarification.** Short clarification requests were treated as STRONG commands and handled deterministically, which can only echo the question back. Only the planner can rephrase. | `interview-runtime.service.js:189-196` |
| M5-7 | P2 | **The prompt did not include what the interviewer actually said last.** "PREVIOUS EXCHANGE" uses memory snippets truncated to 300 characters, and the opening turn's welcome text uses up most of that, so the question itself can be cut off. | `memory.service.js` `AI_SNIPPET_CHARS`; `interviewer.agent.js` `buildUserPrompt` |
| M5-8 | P2 | **No guidance on speech-recognition errors, Hinglish or practice mode in the prompt.** `practiceMode` was passed in but no instruction used it, so REALISTIC_MOCK and FOCUSED_SKILL_PRACTICE behaved identically. | `interviewer.agent.js` `buildSystemInstruction` |
| M5-9 | P2 | **The immutable blueprint and analysis were re-read and re-converted on every turn.** That is two extra Mongo round trips plus a full `toInternalOrchestratorBlueprint`, done serially with the memory read. | `interview-runtime.service.js:1158-1185` |
| M5-10 | P2 | **The fallback analysis lookup had no sort**, so `findOne({ intakeId })` could return an old analysis version. | `interview-runtime.service.js:1183` |
| M5-11 | P3 | Memory was written as two read-modify-save cycles per turn (candidate entry, then AI entry). | `interview-runtime.service.js:1387-1422` |
| M5-12 | P3 | The 60 s turn lock is never renewed. Two LLM retries plus a fallback model plus TTS can exceed it. `stateVersion` still prevents corruption, but the result is a wasted turn and a 409. | `env.js INTERVIEW_ORCHESTRATOR_TURN_LOCK_MS` |

Checked and **not** a problem: regex false positives on technical words (fixed earlier in v3), more than one LLM call per turn (it is one), and the adaptive engine overriding *valid* proposals (it does not; it only overrides *rejected* ones, which is M5-1).

### 3.3 Turn critical path (legacy voice), before

```text
[push-to-talk stop] → POST /api/transcribe (ElevenLabs Scribe; up to 4 sequential Gemini fallbacks, no per-call timeout)
→ POST /turns: ~16 sequential Mongo round trips + planner LLM (p50 5.3 s) + FULL ElevenLabs TTS (blocking, before commit)
→ client ignores the returned audio → POST /api/transcribe/tts (second synthesis of the same text)
→ decodeAudioData(full MP3) → play
```

## 4. Voice

| # | Sev | Finding | Evidence |
|---|---|---|---|
| V-1 | **P1** | **TTS was synthesized twice per legacy turn.** The server synthesizes the reply inside `processTurn` (blocking, up to 30 s timeout) and returns `tts.audioBase64`. The client never reads that field and calls `/api/transcribe/tts` again. Result: double cost plus a full extra round trip every turn. | `interview-runtime.service.js:1271`; `LiveInterview.jsx` `speak()` |
| V-2 | **P0** | **`POST /api/transcribe/tts` had no authentication**, no rate limit and no text cap. Anyone could use it as an open proxy spending the server's paid ElevenLabs and Gemini keys. | `routes/transcription.routes.js:33` |
| V-3 | P2 | **Gemini Live split and mislabelled turns.** Every input-transcription chunk flushed the AI buffer as `interrupted:true`. Input transcription trails the audio (and speaker echo also gets transcribed), so normal AI turns were split, marked "interrupted", and late candidate fragments were placed after the AI text. The `finished` flag was ignored. | `client/src/services/geminiLive/liveEventHandler.js:99-107` |
| V-4 | P2 | Live transcript writes that fail are dropped silently after 3 attempts or on any 4xx, and nothing is flushed on tab close (no `sendBeacon` or `keepalive`). | `useGeminiLive.js:59` |
| V-5 | P2 | Manual interrupt only stops local audio; the server keeps generating. The model's `pause_interview` closes the socket but leaves the mic on. If `mic.start()` fails after connect, the socket is left open. | `geminiLiveClient.js:224`, `:346` |
| V-6 | P2 | The legacy path is push-to-talk only: no VAD, no barge-in. The `/interrupt` endpoint exists, but the client never calls it. | `LiveInterview.jsx:614`; `endpoints.js:95` |
| V-7 | P3 | Gemini STT and TTS fallbacks try 3–4 models one after another with no per-call timeout. | `transcription.controller.js:231-236, 323-353` |

**Is the legacy path real-time?** No. It is record → upload → transcribe → plan → synthesize the full MP3 → download → decode → play, with nothing streamed anywhere. **Gemini Live is real-time.** Audio streams browser ↔ Google over a WebSocket, using 16 kHz PCM in and 24 kHz PCM out, with native barge-in. Its configuration was checked against the official docs on 2026-12-13:
- `gemini-4-live` is listed as a valid Live-API-only model. `gemini-3.8-live` is the stable previous generation.
- Ephemeral tokens are `v1beta`, single-use, 30 min expiry and 1 min new-session window, locked with `liveConnectConstraints`.
- Audio-only sessions are limited to 15 minutes without compression, and a WebSocket lasts about 10 minutes. The code correctly sets `contextWindowCompression.slidingWindow` and `sessionResumption`.
- The permanent key never reaches the browser.

## 5. Preparation pipeline (M1–M4)

| # | Sev | Finding | Evidence |
|---|---|---|---|
| P-1 | **P1** | **The browser is the orchestrator.** Extraction → analysis → review → blueprint → session happen only because `handleStart` calls the next endpoint. Close the tab after submit and extraction finishes, then nothing else happens. No resume path exists. | `LiveInterview.jsx:1252-1302`; no stage enqueues the next |
| P-2 | P1 | **Idle latency.** Analysis and blueprint workers poll every 2 s, and the client polls every 1.5 s. That is about 4 s average and about 8.5 s worst-case dead time across the pipeline, plus about 12 sequential HTTP calls. | `analysis.worker.js:12`, `blueprint.worker.js:12`, `LiveInterview.jsx:74` |
| P-3 | P1 | **A NEEDS_REVIEW blueprint dead-ends.** The client treated it as done, but `createSession` refuses anything not READY, so the whole pipeline completed and then failed at the last step. | `LiveInterview.jsx:1295`; `interview-runtime.service.js:326` |
| P-4 | P2 | **Claim review is not shown.** The client auto-completes it without displaying anything, which contradicts the product requirement that review be explicit. | `LiveInterview.jsx:1284` |
| P-5 | P2 | JD chunks are extracted one after another (resume chunks run with concurrency 3). | `jd-extractor.js:155` |
| P-6 | P2 | The extraction cache ignores status: a cached `OCR_REQUIRED` result (null data) counts as a hit, and the run then shows COMPLETED while `/analyze` returns 409. | `extraction-orchestrator.js:429-451` |
| P-7 | P2 | `reconcilePendingIntakes` re-scans `READY_FOR_ANALYSIS` intakes with `.limit(50)` and no sort every 30 s, forever. Beyond 50 stuck intakes, new ones whose event was lost are never picked up. Startup reconciles load *all* pending analyses and blueprints and spend LLM calls on abandoned intakes. | `extraction-orchestrator.js:173-191`; `analysis-orchestrator.js:389`; `blueprint-orchestrator.js:362` |
| P-8 | P2 | Upload file I/O and the malware scan run *inside* `withTransaction`. A transient retry, or the standalone-Mongo fallback, re-validates a temp file that the catch block has already deleted. This is also why parallel uploads are not yet safe. | `document.service.js:128`; `transaction.js:26` |
| P-9 | P3 | Pasted JD text always misses the cache: its key is the per-intake `TargetJobProfile` id, not a content hash. `targetQuestionCount` is silently stripped by zod. | `extraction-orchestrator.js:88`; `interview-blueprint.routes.js:12-19` |

Fastest *safe* route to interview readiness: upload → (resume ∥ JD extraction, server-driven) → analysis (auto-enqueued) → **explicit** review → blueprint (one batched LLM call, templates as fallback) → session. The waits that genuinely depend on someone are the LLM calls and the candidate's review.

## 6. Database & infrastructure

| # | Sev | Finding | Evidence |
|---|---|---|---|
| D-1 | P2 | Per turn: about 16 sequential round trips (with indexes; the cost is round trips, not scans). | `interview-runtime.service.js:876-1535` |
| D-2 | P2 | **The legacy models have no indexes.** Every `find({ userId })` scans the whole collection, and `history.controller` loads 6 collections and paginates in memory. | `server/models/*.js`; `history.controller.js:28-61` |
| D-3 | P2 | Migrations call `syncIndexes()`, which **drops indexes not declared in the schema**, including any hand-made production index. No migration covers `PracticeAttempt` or `PracticeHint`. | `database/migrations/00*.js` |
| D-4 | P2 | Workers run in every HTTP process. PM2 `instances:'max'` means 12 copies of 6 workers polling (about 25 claim queries per second when idle), plus `maxPoolSize 25` × 12 = 300 connections. | `ecosystem.config.js`; `config/db.js:20-25` |
| D-5 | P2 | **A lost lease does not abort the job** in the generic worker, only the heartbeat, so a re-claimed job can run twice, with only the output unique indexes limiting the damage. (The extraction worker does abort correctly.) | `polling-worker.js:149`; `lease.js:41` |
| D-6 | P2 | `stop()` waited forever for in-flight jobs, and the 10 s force-exit timer was armed only afterwards, so a long LLM job blocked shutdown until SIGKILL. | `polling-worker.js:160-167`; `server.js:43-58` |
| D-7 | P3 | `withTransaction` silently runs without a transaction on a standalone MongoDB, losing turn atomicity. | `common/db/transaction.js:20-26` |
| D-8 | P3 | Local-disk document storage on Render: files are lost on every redeploy. | `storage.adapter.js:144` |

## 7. Security

| # | Sev | Finding | Evidence |
|---|---|---|---|
| S-1 | **P0** | **Authentication bypass.** The test-auth path was active whenever `NODE_ENV !== 'production'`. Any request with `x-test-user-id: <someone's Clerk id>` was treated as that user, and `x-test-org-role` granted recruiter or platform-admin. Render does not set `NODE_ENV` for you, and the PM2 default env was `development`. | `middleware/auth.js:31-46` |
| S-2 | **P0** | **Cross-tenant evaluation access.** `org:admin` of *any* Clerk organization counts as a recruiter, and Clerk gives that role to whoever creates an org. Nothing compared `session.organizationId` with the caller's org, and sessions never get an `organizationId`. So any signed-up user could read every candidate's evaluation, report and transcript, and submit "human reviews". | `interview-evaluation.service.js:41`; `auth.js:6-13` |
| S-3 | **P0** | Unauthenticated paid TTS proxy (V-2). | `transcription.routes.js:33` |
| S-4 | P1 | `POST /api/assessments` loads any MCQ set by id with no ownership check, and a bad `questionIndex` causes a 500. | `assessment.controller.js:16-26` |
| S-5 | P2 | No `trust proxy`, so behind Render every IP-keyed limiter puts all users in one bucket. `apiLimiter` and `authLimiter` are defined but unused, and several AI routes have no limiter at all. | `app.js`; `middleware/rateLimiter.js` |
| S-6 | P2 | `env_production` set `LOAD_TEST=true`, which disables request logging in production. | `ecosystem.config.js` |
| S-7 | P3 | `mcq.controller` logged the full `req.auth` on every request. `JWT_SECRET` and `DOCUMENT_SIGNING_SECRET` fall back to hard-coded values. Clients can send their own Gemini/ElevenLabs keys in headers. The 500 error handler returns `err.message` as-is. | `mcq.controller.js:10`; `config/env.js:24,39` |

Ownership checks verified correct: v1 intake, document-intelligence, candidate-intelligence, blueprint, orchestrator `loadAuthorizedSession`, decision-intelligence, development plans, documents. Prompt-injection wrapping (`prompt-safety.js`) is used in all v1 LLM prompts. The legacy `services/*` prompts do not use it.

## 8. Tests & CI

- **CI never ran the server test suites.** `npm test` ran `node test.js`, a 258-line smoke test of the transcription controller only. Ten test files had no npm script at all.
- Baseline: **226 tests in 32 suites, all passing** (`node --test --test-concurrency=1 "tests/*.test.js"`, 3 min 50 s), using `mongodb-memory-server` (no real DB needed).
- The client lint step had 2 pre-existing `no-empty` **errors**, which would fail CI's `npm run lint`.

## 9. Dead and duplicate code

- `API.LIVE_INTERVIEW` (`/api/live-interview/*`) and `API.AUTH` are not called by the client. `server/routes/liveInterview.routes.js`, its controller and `models/LiveInterview.js` are dead code. They are **kept** (no silent removal), but are candidates for deletion after confirming no external caller.
- Unused hooks and components in `LiveInterview.jsx` (`useDeepgramRecorder`, `ShristiAvatar`, `UserAvatar`, `exitInterview`, …), reported as lint warnings.
- The `legacy` engine path in `turn-decision.graph.js` duplicates the LangGraph path. LangGraph adds a dependency for a three-node linear graph. It costs little at runtime, but it is not justified by anything the graph does.

## 10. What was fixed in this pass

See `docs/architecture/EVALIX_TARGET_ARCHITECTURE.md` §9 for the change list and `BASELINE_REPORT.md` for before/after measurements. Fixed: M5-1 to M5-11, V-1, V-2, V-3, P-1 (M2→M3 handoff only), P-2 (worker wake for analysis and blueprint), P-3, D-6, S-1 to S-6, the `req.auth` logging from S-7, the CI gap and the lint errors. The rest of S-7 (secret fallbacks, client-supplied provider keys, the raw 500 message) and every other finding are on the roadmap in the target-architecture document.
