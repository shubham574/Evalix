# Gemini Live real-time voice (Module 5): integration notes

Status: **beta, off by default** (`GEMINI_LIVE_ENABLED=false`). The legacy STT → LLM → TTS
pipeline (ElevenLabs) remains the default for everyone.

## 1. Architecture

```
 Browser (React)                                Evalix server (Express, Render)            Google
 ───────────────                                ───────────────────────────────            ──────
 Mic ─► AudioWorklet (Float32, ~40 ms)
       ─► StreamingResampler (FIR LPF → 16 kHz)
       ─► PCM16 LE base64 ──────────────── WSS (ephemeral token) ─────────────────────────► gemini-4-live
                                                                                           │
 PlaybackScheduler (24 kHz, gapless) ◄─────── audio chunks / transcripts / toolCall ◄──────┘
   └─ clear() on serverContent.interrupted (barge-in)

 GeminiLiveClient
   ├─ POST /live-token ──────────────► GeminiLiveService.issueLiveToken
   │                                     auth (Clerk) · ownership · state · flag/allowlist · consent
   │                                     builds system instruction from M5 state (server-side only)
   │                                     authTokens.create(uses:1, liveConnectConstraints, lock all) ─► Google
   │                                  ◄─ { token, model, apiVersion, audio fmt, controlMessage }
   ├─ toolCall → M5 sync queue ──────► POST /live-tools → allowlist + Zod → M5 (probe validator,
   │                                     applyAdaptiveAction, optimistic stateVersion) → candidate-safe result
   │  sendToolResponse(id) ◄──────────
   └─ transcripts → M5 sync queue ───► POST /live-turns → InterviewTurn (idempotent) + memory
                                         ▼
                                       M6 evaluation reads InterviewTurns (unchanged, authoritative scoring)
```

Key principles:
- **M5 is authoritative.** Gemini proposes actions with tools; the server validates and applies
  them with the same code as the legacy pipeline (`runtime/state-transitions.js`).
- **Gemini never touches MongoDB or scores.** `record_answer_insights` is stored as
  non-authoritative memory (`answerQuality: null`); M6 scores from the transcript.
- **The browser is an untrusted relay.** Tool results contain no rubrics or expected answers;
  the system instruction (which may contain expected concepts) is locked in the token server-side
  and never sent to the browser.
- **Mutual exclusion.** `session.voiceProvider` is `LEGACY` or `GEMINI_LIVE`. Live can only be
  claimed before any candidate turn exists; `processTurn` returns 409 `VOICE_PROVIDER_CONFLICT`
  for Live sessions; fallback Live → Legacy is one-way.

## 2. Files

New, server:
- `server/modules/interview-orchestrator/voice/gemini-live/gemini-live.config.js`: tool declarations, persona/system instruction, connect config, control messages
- `.../voice/gemini-live/gemini-live-context.service.js`: M5 state + bounded, PII-light context
- `.../voice/gemini-live/gemini-live.service.js`: availability, token issuance, tools, transcripts, fallback
- `.../voice/gemini-live/gemini-live.controller.js`: HTTP layer (+ test injection)
- `server/modules/interview-orchestrator/runtime/state-transitions.js`: shared progression logic (extracted from `processTurn`)
- `server/tests/gemini-live.test.js`: 20 tests
- `server/scripts/benchmarks/gemini-live-benchmark.js`, `synthetic-seed.js`

Modified, server: `config/env.js`, `server/.env.example`, `package.json` (SDK ^3.7.0, scripts),
`interview-orchestrator.routes.js`, `interview-orchestrator.controller.js` (`voiceMode`),
`runtime/interview-runtime.service.js` (shared transitions, `skipTts`, provider guard),
`session/interviewSession.model.js`, `events/interviewEvent.model.js`.

New, client:
- `client/src/services/geminiLive/`: `audioEncoder.js`, `audioDecoder.js`, `playbackScheduler.js`, `liveEventHandler.js`, `m5SyncQueue.js`, `geminiLiveClient.js`, `voiceStates.js`, `geminiLive.test.js` (26 tests)
- `client/public/worklets/pcm-capture-processor.js`
- `client/src/hooks/useGeminiLive.js`, `useLiveMicrophone.js`, `useLiveAudioPlayback.js`
- `client/src/components/interview/live/GeminiLiveArena.jsx`, `LiveVoiceParts.jsx` (ConnectionStatus, InterviewAudioVisualizer, LiveTranscript, VoiceControls)

Modified, client: `package.json` (`@google/genai` ^3.7.0, lazy-loaded chunk), `src/api/endpoints.js`,
`src/api/evalixV1.js`, `src/pages/LiveInterview.jsx` ("7. Voice Engine" selector, Live arena, fallback).

## 3. Endpoints (all Clerk-protected, owner-only)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/interview-sessions/:id/voice-config` | Availability, default provider, disclosure text |
| POST | `/api/v1/interview-sessions/:id/live-token` | `{consentGranted?, reconnect?}` → ephemeral token. Rate-limited per user. `Cache-Control: no-store` |
| POST | `/api/v1/interview-sessions/:id/live-tools` | `{callId, name, args}` → M5-validated result. Idempotent per `callId` |
| POST | `/api/v1/interview-sessions/:id/live-turns` | `{idempotencyKey, speaker: CANDIDATE\|AI, text ≤10k, interrupted?, startedAt?, endedAt?}` |
| POST | `/api/v1/interview-sessions/:id/voice-provider` | `{voiceProvider: 'LEGACY', reason?}` one-way fallback |
| POST | `/api/v1/interview-sessions/:id/start` | now accepts `voiceMode: LEGACY \| GEMINI_LIVE` (Live skips server TTS) |

## 4. Environment variables (server only; the client needs none)

`GEMINI_LIVE_ENABLED` (false), `INTERVIEW_VOICE_PROVIDER` (`elevenlabs` \| `gemini_live`),
`GEMINI_LIVE_ALLOWED_USER_IDS` (CSV of Clerk ids), `GEMINI_LIVE_MODEL` (`gemini-4-live`),
`GEMINI_LIVE_API_VERSION` (`v1beta`), `GEMINI_LIVE_VOICE_NAME` (optional), `GEMINI_LIVE_LANGUAGE_CODE` (`en-IN`),
`GEMINI_LIVE_TOKEN_TTL_MS` (30 min), `GEMINI_LIVE_NEW_SESSION_WINDOW_MS` (60 s),
`GEMINI_LIVE_TOKEN_RATE_WINDOW_MS` (10 min), `GEMINI_LIVE_TOKEN_RATE_MAX` (20),
`GEMINI_LIVE_TOOL_RATE_MAX_PER_MINUTE` (60). Uses the existing `GEMINI_API_KEY`.

## 5. Session configuration (locked into every token)

`responseModalities: [AUDIO]`, `speechConfig.languageCode` (+ optional voice), input and output audio
transcription, system instruction, 8 function declarations, `contextWindowCompression.slidingWindow`
(removes the ~15 min audio-only cap), `sessionResumption: {}`,
`realtimeInputConfig.activityHandling: START_OF_ACTIVITY_INTERRUPTS` (barge-in). No `thinkingConfig`
(the default MINIMAL is lowest latency and required for BLOCKING tools and response scheduling).
Token: `uses: 1`, `expireTime` +30 min, `newSessionExpireTime` +60 s, `lockAdditionalFields: []`.

## 6. Tools

| Tool | Behaviour | Server action |
|---|---|---|
| `get_current_question` | BLOCKING | Read-only state |
| `request_follow_up` | BLOCKING | Probe validator (budget, repeats, leakage) → apply |
| `advance_question` | BLOCKING | Picks MOVE_NEXT / ADVANCE_STAGE / WRAP_UP by blueprint and time → apply |
| `request_clarification` | BLOCKING | Marks next AI turn as CLARIFICATION |
| `repeat_question` | BLOCKING | Same |
| `pause_interview` | BLOCKING | M5 `pauseSession`; client closes the socket |
| `end_interview` | BLOCKING | `INTERVIEW_COMPLETE` only after the final advance; M5 `endSession` → M6 event |
| `record_answer_insights` | NON_BLOCKING, SILENT | Non-authoritative memory |

Stale calls (question id ≠ active question) return `stale: true` and the current state. Duplicate
`callId`s replay the stored result. Cancelled calls (`toolCallCancellation`) are not answered by the client.

## 7. Database changes (additive, no migration needed)

- `InterviewSession.voiceProvider` (`LEGACY` default) and `InterviewSession.liveVoice { consentAt, model, tokensIssued, lastTokenIssuedAt, fallbackAt, fallbackReason, pendingAiTurn, completionPending }`
- `InterviewEvent.eventType` adds `LIVE_VOICE_TOKEN_ISSUED`, `LIVE_TOOL_EXECUTED`, `VOICE_PROVIDER_CHANGED`
- Live turns reuse `InterviewTurn` (`sttMetadata/ttsMetadata.provider = 'gemini-live'`). Raw audio is never stored.

## 8. Security

- Permanent key stays on the server; the browser receives a single-use token constrained to one model and config (tested: response never contains the key, instruction or rubric).
- Tokens and resumption handles live in JS memory only (not storage, URLs, DB or logs; the token-issued event stores no token).
- Clerk auth, ownership, session-state, feature-flag/allowlist and consent checks; per-user rate limits on token, tool and turn endpoints.
- Tool allowlist + strict Zod schemas; `callId` charset restricted; all writes go through M5 with optimistic concurrency.
- Candidate context excludes name, email, phone and employers; uploaded/candidate content is wrapped in `UNTRUSTED_*` blocks.
- Explicit consent disclosure before streaming audio to Google.
- **Use synthetic data only** until paid-tier data-use terms are in place (free tier may use data for training).

## 9. Test results (run 2026-12-06)

- Server, full suite: **183 / 183 pass** (`node --test --test-concurrency=1 tests/*.test.js`), including the 20 new Live tests (auth, ownership, consent, flag/allowlist, rate limit, provider failure, key/rubric non-leakage, locked constraints, tool allowlist/Zod, follow-up budget, staleness, idempotent replay, end gating, pause, transcript idempotency and classification, active-time accounting, legacy/Live exclusion, fallback, M6 transcript validation, guided-practice refusal).
- Client: 26 / 26 new tests pass (resampling accuracy, anti-aliasing, chunk invariance, PCM16/base64, decoding, gapless scheduling, barge-in clear, message routing, transcript assembly, queue ordering and retry, client connect/dedupe/tool ordering/cancellation/error responses/interrupt suppression/resumption/RESTORE fallback/pause). Full client suite 29/30: the one failure (`Dashboard.test.jsx` track selection) predates this work.
- `vite build` succeeds; the SDK is split into a lazily loaded chunk (~436 KB).
- **Not yet tested:** a full interview in a real browser with a microphone (AudioWorklet capture, echo cancellation, real barge-in, playback on Safari/iOS). The browser hooks and components have no automated tests.

## 10. Latency benchmarks

`npm run bench:gemini-live` (offline) and `-- --live` (real provider). Synthetic data only.

Evalix server overhead, 30 runs, in-memory MongoDB, localhost, Gemini token call mocked (ms):

| Call | p50 | p95 |
|---|---|---|
| live-token (excl. Google) | 27 | 86 |
| tool `get_current_question` | 13 | 27 |
| tool `request_follow_up` | 22 | 27 |
| tool `advance_question` | 24 | 28 |
| live-turn persist | 25 | 30 |

Real Gemini Live, **one** run (n=1, not statistically meaningful), from a dev machine in India:

| Metric | ms |
|---|---|
| Token mint (`authTokens.create`) | 1423 |
| WebSocket connect → `setupComplete` | 2246 |
| START message → model's first tool call | 724 |
| Tool response → first audio | 806 |
| START → first audio (incl. tool round-trip) | 1530 |
| Reconnect with resumption handle (fresh locked token) | accepted, 1976 |

No comparison with the legacy pipeline was run, so no latency-improvement claim is made. Expected
end-to-end per turn in production is roughly provider latency + network RTT to Render + about 25 ms of
server overhead per tool call; that needs measuring on deployed infrastructure.

## 11. Setup

Local:
1. `cd server && npm install`, `cd client && npm install`.
2. In `server/.env`: `GEMINI_LIVE_ENABLED=true`, `GEMINI_LIVE_ALLOWED_USER_IDS=<your Clerk user id>`.
3. Run both apps; on the setup screen choose **7. Voice Engine → Gemini Live**. Use `localhost` (mic requires a secure context).

Render (server): add the env vars above; keep `INTERVIEW_VOICE_PROVIDER=elevenlabs` and use the allowlist for staged rollout. No WebSocket support is needed on Render: audio goes browser ↔ Google directly.

Vercel (client): no new env vars. `public/worklets/pcm-capture-processor.js` is served statically. If a CSP is added later it must allow `connect-src wss://generativelanguage.googleapis.com https://generativelanguage.googleapis.com` and `worker-src 'self'`.

## 12. Known limitations

- Single real-provider benchmark sample; no deployed-environment or legacy-pipeline comparison yet.
- No real-browser end-to-end test yet (see §9).
- Manual "Interrupt" stops local playback and drops the rest of the model turn; it cannot stop server-side generation while automatic VAD is on (speaking over Shristi does, via server barge-in).
- A cancelled tool call may already have been applied server-side; the model then re-syncs via `get_current_question` or stale results.
- `startSession` accepts `voiceMode: GEMINI_LIVE` (skips server TTS for the opening) without checking Live availability; this only affects the caller's own session, and the token endpoint still enforces availability.
- `GUIDED_PRACTICE` is not supported in Live mode (it uses the attempts/hints flow).
- No separate voice-provider factory abstraction: provider selection is `voiceProvider` on the session plus the existing ElevenLabs path as the fallback.
- Transcripts come from Gemini's input/output transcription, which can be less accurate than a dedicated STT for accents and technical terms; M6 scores from that text.
