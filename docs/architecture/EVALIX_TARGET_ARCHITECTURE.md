# Evalix — Target Architecture

Companion to [`docs/audit/EVALIX_SYSTEM_AUDIT.md`](../audit/EVALIX_SYSTEM_AUDIT.md) (findings are cited by their IDs) and [`docs/performance/BASELINE_REPORT.md`](../performance/BASELINE_REPORT.md) (all numbers).

## 1. Decision summary

| Question | Decision | Why |
|---|---|---|
| Microservices? | **No.** Keep the modular monolith. | One team, one database, latency dominated by LLM calls. Services would add network hops and failure modes without removing a bottleneck. |
| Separate worker process? | **Yes, later and cheaply**: same codebase, `ROLE=api` / `ROLE=worker` entry point (roadmap R-6). | Removes 12× duplicated pollers under PM2 (D-4) and lets API instances restart freely. It needs no new infrastructure. |
| Redis / Kafka / queues? | **No.** | The MongoDB lease queue is correct once lease loss aborts the job (D-5). In-process wake signals remove the poll latency (done). Nothing measured needs a broker. |
| LangGraph for the turn? | Keep for now, but **do not extend it.** | It wraps a three-node linear decision. It costs little at runtime and isn't worth a migration, but new logic goes into plain functions. |
| Primary voice architecture | **Gemini Live (`gemini-4-live`) native speech-to-speech**, with **M5 kept as the authority on state** through tool calls. The legacy ElevenLabs pipeline remains the default and the fallback until Live is validated with real users. | §5 |
| Turn planner | **One structured call per turn** (already true), with thinking at `LOW`, hedged requests and repair-before-fallback. | §3; measured p50 5.3 s → about 3 s |

## 2. Module boundaries

```text
                         ┌─────────────────────────── EVALIX API (Express, one codebase) ────────────────────────────┐
 Browser ──HTTPS──► auth (Clerk) · validation (zod) · per-user rate limits
                         │
        ┌────────────────┴───────────────┐                         ┌──────────────── INTERVIEW ENGINE ─────────────────┐
        │      PREPARATION ENGINE        │                         │  Interview controller (M5 runtime)                 │
        │ M1 intake/documents            │  INTAKE_EXTRACTION_     │   session state machine · blueprint enforcement    │
        │ M2 extraction  ──event──► M3 analysis ──► review (human) │   turn persistence · ownership · completion        │
        │ M4 blueprint (templates + 1 LLM call)                    │  Conversation engine                               │
        │ readiness status (poll; SSE later)                       │   planner (1 LLM call) → policy validator → repair │
        └───────────────┬────────────────┘                         │   session memory (rolling summary, window ≤ 8)     │
                        │ job queue (Mongo leases + wake)          │  Voice engine                                      │
                        ▼                                          │   legacy: STT → planner → TTS (server audio reused)│
                 JOB WORKERS (ROLE=worker)                         │   live: browser ⇄ Gemini Live WS; tools → M5        │
                 extraction · analysis · blueprint ·               └──────────────┬─────────────────────────────────────┘
                 evaluation (M6) · coaching (M7)                                  │ INTERVIEW_SESSION_COMPLETED (outbox)
                        │                                                         ▼
                        └────────────────────────── MongoDB Atlas (source of truth) ◄── M6 evaluation · M7 coaching · M8 practice
```

Responsibilities:
- **Interview controller** owns state. Only it writes the session, turns and memory.
- **Conversation engine** is pure decision-making: it takes context in and returns a validated decision out, and never writes to the database.
- **Voice engine** moves audio and transcripts only.
- **M6** stays the only scorer.

## 3. Conversation engine (implemented)

```text
candidate utterance
  │
  ├─ whole-utterance command detector (deterministic, ≤10 words, anchored grammar)
  │     STRONG repeat/skip/pause/hint/end ─────────────► deterministic decision (no LLM; uses the ACTIVE prompt text)
  │     "what do you mean?" / weak "yes" "no" "hmm" ───► planner, with commandHint
  ▼
planner (1 call, prompt v4, temperature 0.4, thinking LOW, hedged at 6 s)
  context: interview state · current question (+ hidden expected concepts) · ALLOWED_ACTIONS
           · NEXT_QUESTION / NEXT_STAGE · already-asked · LAST_INTERVIEWER_UTTERANCE
           · previous exchange · verified candidate context · bounded memory
  output (zod-validated): intent · answerUnderstanding{covered, missing, incorrect, evidence, quality}
           · decision{action, followUpType, referencedClaimIds, difficulty} · spokenResponse · memoryUpdates
  ▼
policy validator (deterministic): allowed actions · follow-up cap · time budget · duplicate question
           · non-answer cannot advance · leakage · premature wrap-up
  ├─ valid ─────────────────────────► execute
  ├─ invalid ACTION, answer understood ► REPAIR: keep the planner's acknowledgement, substitute the nearest legal action
  └─ otherwise ──────────────────────► deterministic fallback (intent-specific, uses the active prompt)
```

Memory (MongoDB `SessionMemory`, one document per session, capped arrays):
- Candidate summary (from verified analysis), rolling deterministic summary (≤1,500 characters).
- Window of up to 8 recent turns (500 characters for candidate turns, 300 for AI turns).
- Up to 25 key claims with IDs the planner can cite.
- Per-question covered, missing and incorrect concepts.
- Follow-ups already asked, performance trend, current difficulty.
- An applied-turn-key ledger for idempotency. It is updated once per exchange inside the turn transaction.

The full transcript is never sent to the model.

Practice modes:
- **REALISTIC_MOCK:** no teaching, brief neutral acknowledgements.
- **FOCUSED_SKILL_PRACTICE:** same, plus one supportive nudge after a weak answer.
- **GUIDED_PRACTICE:** its own `/attempts`, `/hint`, `/retry` flow (unchanged).

## 4. Turn latency budget (legacy voice)

| Step | Before | Now | Target |
|---|---|---|---|
| STT (ElevenLabs Scribe, after push-to-talk) | not measured end-to-end | unchanged | streaming STT or Live (§5) |
| Server overhead (auth, context, policy, transaction) | p50 57 ms | see report | < 60 ms |
| Planner LLM | p50 5.3 s / p95 12.2 s (n=6); tail 17–20 s seen | p50 ≈ 3.4 s / p95 ≈ 4.3 s (n=30) | < 2.5 s p50 |
| TTS | full synthesis (~150 ms for short replies) **twice** + 1 extra round trip | **once**; the server audio is reused by the client | sentence-streamed TTS |

## 5. Voice architecture

| Option | First audio | Barge-in | Transcript / control | Cost & risk | Verdict |
|---|---|---|---|---|---|
| **Gemini Live `gemini-4-live`** (native audio, WebSocket) | ≈1.5 s START → first audio (n=1, `docs/GEMINI_LIVE.md` §10); no STT/TTS hops | native (server VAD, `interrupted`) | input/output transcription; function calling keeps M5 in charge | ephemeral tokens (v1beta, single use); 15-minute audio limit removed by sliding-window compression; ~10-minute connections need resumption (implemented) | **Target primary**, behind flags |
| Gemini text + ElevenLabs (current) | STT + planner (≈3 s) + TTS | none (push-to-talk) | exact, server-owned | 3 paid hops per turn | **Fallback**, kept |
| Local or open-weight STT/TTS (Whisper, Piper…) | GPU-bound on Render's CPU instances | custom | custom | no GPU on the current hosting | Not practical now |

Live-mode rules, kept as already designed:
- The model must call `get_current_question`, `request_follow_up` and `advance_question`. M5 validates these with the same probe validator and `stateVersion`, and the next question text always comes from the blueprint.
- Transcripts are persisted to M5 per utterance with stable idempotency keys.
- **Fixed in this pass:** utterance boundaries now follow `inputTranscription.finished`, utterances flush in start order, and `interrupted` is set only on a real barge-in (V-3).

Remaining Live work: roadmap R-3.

## 6. Preparation pipeline

Now:
- Upload → submit → extraction (event-driven) → **analysis enqueued automatically by the server** when extraction completes (`INTAKE_EXTRACTION_COMPLETED`, behind the `PREPARATION_AUTO_HANDOFF` flag, default on; idempotent) → worker woken immediately (`job-wake`) → review → blueprint (worker woken immediately) → session.
- The client's calls are idempotent and still work, which keeps deployment backward compatible.

Target (roadmap): explicit review UI → server-side blueprint enqueue on review completion using stored preferences → SSE readiness stream with polling as fallback → resume-from-any-stage on reload.

## 7. Data and workers

- MongoDB remains the source of truth.
- Cached in-process: only **immutable** context. That is the locked blueprint, keyed `blueprintId + blueprintChecksum`, and the analysis snapshot, keyed by `_id`, with a 30-minute TTL and an LRU limit of 500 entries.
- Never cached: session, memory and turns.
- Workers: lease + heartbeat + `stateVersion`/fence. Added in this pass: immediate wake, and a bounded `stop()` (20 s). Next: abort the job when its lease is lost (D-5), and a `ROLE` split (D-4).

## 8. Security posture after this pass

- Test-auth bypass is opt-in only (`NODE_ENV=test` or `ENABLE_TEST_AUTH=true`).
- Org recruiters are scoped to their own organization.
- TTS and STT proxies are authenticated, rate-limited per user, and TTS text is capped.
- `trust proxy` is on for Render.
- Assessment ownership is enforced.

## 9. Change list (this pass)

**Server**

| File | Change |
|---|---|
| `modules/interview-orchestrator/adaptive/adaptive-engine.js` | repair-before-fallback; active-prompt-aware repeat/clarify; no double question; better off-topic fallback |
| `modules/interview-orchestrator/conversation/interviewer.agent.js` | prompt v4 (last utterance, ASR/Hinglish, command words as content, mode rules); constructor-level temperature/output/thinking; hedged call |
| `modules/interview-orchestrator/runtime/interview-runtime.service.js` | clarification → planner; parallel, cached context reads; sorted analysis fallback; single memory write |
| `modules/interview-orchestrator/memory/memory.service.js` | `updateSessionMemoryAfterTurns` (one read and one save per exchange) |
| `modules/interview-orchestrator/context/session-context-cache.js` | **new**: bounded TTL/LRU cache for immutable context |
| `modules/common/llm/hedged-call.js` | **new**: hedged request helper |
| `modules/common/llm/langchain.provider.js`, `modules/common/ai/gemini.provider.js` | honor `maxOutputTokens`, `thinkingLevel` |
| `modules/common/jobs/job-wake.js` | **new**: in-process queue wake |
| `modules/common/jobs/polling-worker.js` | `wakeQueue`, `wake()`, bounded `stop()` |
| `modules/common/events/intakeEvents.js`, `document-intelligence/extraction/extraction-orchestrator.js`, `candidate-intelligence/jobs/analysis.worker.js`, `…/analysis-orchestrator.js`, `interview-blueprint/jobs/blueprint.worker.js`, `…/blueprint-orchestrator.js` | M2→M3 automatic handoff and worker wake |
| `middleware/auth.js` | opt-in test auth (S-1) |
| `modules/interview-evaluation/interview-evaluation.{controller,service}.js` | org-scoped recruiter access, including human reviews (S-2) |
| `routes/transcription.routes.js`, `middleware/rateLimiter.js` | auth, per-user voice limiter, TTS text cap (S-3) |
| `controllers/assessment.controller.js`, `controllers/mcq.controller.js` | ownership and input validation (S-4); removed auth debug log |
| `app.js`, `ecosystem.config.js` | `trust proxy` on Render; logging restored in production; load-test env opts into test auth |
| `config/env.js` | new flags (§10) |
| `package.json` | `npm test` runs all suites; `bench:turn`, `bench:conversation` |
| `scripts/benchmarks/turn-pipeline-benchmark.js`, `conversation-quality-benchmark.js` | **new** |
| `tests/module5.conversation-quality.test.js`, `tests/fixtures/conversation-benchmark.json` | **new**: 16 tests, 34-case dataset |
| `tests/module7.*.test.js` | explicit `NODE_ENV=test` (they relied on the bypass) |

**Client**

| File | Change |
|---|---|
| `services/geminiLive/liveEventHandler.js`, `geminiLiveClient.js` (+ tests) | start-ordered utterances, `finished` boundaries, interrupted only on barge-in |
| `pages/LiveInterview.jsx` | plays the server's turn audio (no second TTS); NEEDS_REVIEW fails fast; lint error fixed |
| `pages/MockInterview.jsx` | lint error fixed |

No files removed. No database migration is required: no schema changed, and the cache is in-process. No new dependencies. No API endpoints added or removed. The only API behavior changes are security fixes: `/api/transcribe/tts` now requires auth, and recruiter scope is enforced.

## 10. Configuration and rollout

| Variable | Default | Purpose / rollback |
|---|---|---|
| `INTERVIEW_ORCHESTRATOR_THINKING_LEVEL` | `LOW` | `DEFAULT` restores the model default |
| `INTERVIEW_ORCHESTRATOR_HEDGE_MS` | `6000` | `0` disables hedging |
| `INTERVIEW_ORCHESTRATOR_MAX_OUTPUT_TOKENS` | `2048` | planner output cap |
| `INTERVIEW_CONTEXT_CACHE_TTL_MS` / `_MAX_ENTRIES` | 30 min / 500 | immutable-context cache |
| `PREPARATION_AUTO_HANDOFF` | `true` | `false` restores browser-driven M2→M3 |
| `VOICE_RATE_MAX_PER_MINUTE` | `60` | per-user STT/TTS limit |
| `TRUST_PROXY` | auto on Render | proxy hops |
| `ENABLE_TEST_AUTH` | unset | **never set on internet-facing deployments**; local load tests only |
| Gemini Live: `GEMINI_LIVE_ENABLED`, `INTERVIEW_VOICE_PROVIDER`, `GEMINI_LIVE_ALLOWED_USER_IDS` | off / `elevenlabs` / empty | unchanged; enable for an allowlist first |

Deployment steps:

1. **Render (API):** make sure `NODE_ENV=production` is set (it is no longer security-critical, but production code paths still depend on it). Make sure `ENABLE_TEST_AUTH` is **not** set. Deploy. No migration step.
2. **Vercel (client):** deploy normally. The client change works with old and new servers alike, because it falls back to `/api/transcribe/tts` when the audio is absent.
3. **Local development:** `cd server && npm i && npm run dev`, and `cd client && npm i && npm run dev`. Local sign-in now always goes through Clerk. To use header test-auth for scripts or k6, set `ENABLE_TEST_AUTH=true` in your local `.env` only.
4. **MongoDB:** no changes. Optional: run `npm run migrate:module5` to make sure the indexes exist. Note that `syncIndexes` drops undeclared indexes (D-3).
5. **Gemini Live rollout:** `GEMINI_LIVE_ENABLED=true` with `GEMINI_LIVE_ALLOWED_USER_IDS=<your ids>`. Validate (R-3 checklist), widen the allowlist, then set `INTERVIEW_VOICE_PROVIDER=gemini_live`. Roll back by unsetting.

## 11. Prioritized roadmap (not yet done)

| ID | Priority | Item | Findings |
|---|---|---|---|
| R-1 | P1 | Explicit claim-review screen (the API already exists); server-side blueprint enqueue on review completion | P-1, P-4 |
| R-2 | P1 | Stream legacy TTS per sentence (ElevenLabs streaming) so audio starts before the full reply is synthesized; then remove server TTS from the turn's critical path | V-1 follow-up |
| R-3 | P1 | Gemini Live validation: real-browser end-to-end test (Chrome, Safari/iOS), AEC/self-interrupt check, `sendBeacon` flush on unload, durable retry queue for failed transcript writes, server-side cancel on manual interrupt, stop the mic on `pause_interview` | V-4, V-5 |
| R-4 | P2 | Abort the job on lease loss in `LeasePollingWorker` (pass `isLeaseLost` / `AbortSignal` like the extraction worker) | D-5 |
| R-5 | P2 | Move upload I/O and scanning out of the transaction; then upload resume and JD in parallel | P-8 |
| R-6 | P2 | `ROLE=api|worker` entry points; a single worker service on Render | D-4 |
| R-7 | P2 | Parallel JD chunks; content-hash cache key for pasted JDs; cache must ignore non-success extractions | P-5, P-6, P-9 |
| R-8 | P2 | Bound and sort the reconcile scans; never reconcile with default config over an override | P-7 |
| R-9 | P2 | Indexes on the legacy models (`userId`, `createdAt`); server-side pagination in history | D-2 |
| R-10 | P2 | Renew the turn lock during long turns | M5-12 |
| R-11 | P3 | Remove hard-coded secret fallbacks (fail at boot in production); stop accepting client-supplied provider keys; generic 500 messages | S-7 |
| R-12 | P3 | SSE readiness stream for preparation | P-2 |
| R-13 | P3 | Second-human review of the conversation benchmark labels; grow it to about 150 cases from anonymized, consented real sessions | quality |
| R-14 | P3 | Delete the dead `/api/live-interview` stack after confirming there are no external callers | §9 |
