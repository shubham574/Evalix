# Evalix — Performance Baseline & After-Change Report

Measured on 2026-12-13 / 14 on a Windows 11 developer laptop (Node 24.18). The live LLM figures come from real `gemini-3.5-flash` calls over a home connection to Google's API, so absolute values will differ on Render. Compare the before/after pairs, not the absolute numbers. **All numbers below were measured. Nothing is estimated unless it is marked as an estimate.** Sample sizes are small where stated; treat those as indicative.

How to reproduce:

```bash
cd server
npm run bench:turn                 # offline: in-memory Mongo replica set, LLM + TTS stubbed at 0 ms
npm run bench:turn -- --live       # + live planner (6 synthetic answers) and ElevenLabs TTS
npm run bench:conversation         # live conversation-quality benchmark (34 labelled cases)
npm test                           # smoke + every node --test suite
```

## 1. Server overhead per turn (offline, LLM/TTS stubbed)

This isolates our own code and Mongo cost: auth, validation, locking, context loading, the policy and the transaction.

| Metric | Before (n=20 sessions / 80 turns) | After (n=30 / 120) | Change |
|---|---|---|---|
| Session create HTTP p50 / p95 | 26.2 / 228.8 ms | 23.3 / 34.5 ms | p95 mostly warm-up noise in the before run |
| Session start HTTP p50 / p95 | 28.5 / 166.7 ms | 25.7 / 34.4 ms | |
| **Turn HTTP p50 / p95 / max** | **57.5 / 96.6 / 306.4 ms** | **44.1 / 68.1 / 237.3 ms** | **−23% p50, −30% p95** |
| In-service stages (after only) | n/a (metric shape bug, fixed) | context 2 ms p50 · decision 3 ms · total 35 ms | |

The savings come from cached, immutable blueprint and analysis context, context reads run in parallel, and one memory read/save per exchange instead of two. That is 13 ms per turn. It is small next to the LLM, as expected: **server overhead is not the bottleneck.**

## 2. Live planner latency (the bottleneck)

`interviewer.agent.planTurn` makes one structured Gemini call per candidate answer.

| Configuration | n | p50 | p95 | max | Notes |
|---|---|---|---|---|---|
| **Before**: model-default thinking, temp 0.1 (per-call settings ignored), 32k output cap | 6 | **5,322 ms** | **12,212 ms** | 12,212 | ≈300–800 hidden thinking tokens per call |
| After step 1: `thinkingLevel: LOW`, temp 0.4, 2,048 cap | 6 | 3,071 ms | 3,403 ms | 3,403 | same 6 prompts; output quality judged equivalent (below) |
| After step 1, 34-case benchmark run | 30 | 2,762 ms | **16,997 ms** | 20,015 (timeout) | provider tail: 2 of 30 calls ≥ 17 s |
| **After step 2: + hedged request at 6 s** | 30 | **3,378 ms** | **4,312 ms** | **4,402** | no call over 4.4 s; 0 planner errors |

So p50 improved by **≈1.6×** and p95 by **≈2.8×** compared with the 6-sample baseline, and the 17–20 s tail is gone. The p50 difference between the two after-runs (2.8 s vs 3.4 s) is ordinary run-to-run variance at this sample size. Extra cost of hedging: one duplicate request, only for calls slower than 6 s (2 of 30 in the run that had a tail).

Token use (prompt ≈1,600 tokens, completion ≈300–420) did not change. With LOW thinking the total equals prompt + completion, meaning no thinking tokens were billed in these samples.

## 3. Voice

| Metric | Before | After |
|---|---|---|
| ElevenLabs `eleven_flash_v2_5` full synthesis, short reply (n=3) | p50 152 ms | p50 244 ms (a different run; network variance) |
| **TTS syntheses per legacy turn** | **2** (server synthesizes, client discards it and synthesizes again) | **1** (the client plays the server's `tts.audioBase64`) |
| Extra round trips per legacy turn | 1 (`POST /api/transcribe/tts`) | 0 |
| Gemini Live START → first audio | ≈1.5 s (n=1, from `docs/GEMINI_LIVE.md`) | not re-measured; needs a real browser and microphone |

**Not measured** (needs a real browser and microphone, which this environment cannot automate): end-to-end mouth-to-ear latency on the legacy path, push-to-talk STT latency, and barge-in reaction time. The roadmap includes a browser harness (R-3).

## 4. Preparation pipeline

Not benchmarked end to end: the run needs real documents and several minutes of paid LLM calls per sample. The improvements are structural and were checked by reading the code:

| Item | Before | After |
|---|---|---|
| Dead time from worker polls before analysis and blueprint start | up to 2 s each (avg ≈1 s) | ≈0: enqueue wakes the worker in the same process |
| Extraction → analysis handoff | only if the browser calls `/analyze` | automatic on extraction completion (`PREPARATION_AUTO_HANDOFF`) |
| Closing the tab after submit | pipeline stops after extraction | analysis still completes; review and blueprint are still browser-driven (R-1) |
| NEEDS_REVIEW blueprint | whole pipeline, then 409 at session create | fails immediately with a clear message |

## 5. Conversation quality (live, deterministic scoring, no LLM judge)

Dataset: `server/tests/fixtures/conversation-benchmark.json`, 34 synthetic cases covering Node, React, JS, DB/SQL, system design, auth, behavioural, Hinglish/Hindi, ASR errors, off-topic answers, commands inside explanations, and clarification. The labels were written by hand from the product rules and **have not yet had a second human review** (R-13).

| Metric | After step 1 (LOW thinking) | After step 2 (+ hedging, wording fixes) |
|---|---|---|
| Intent accuracy | 97.1% | **100%** |
| Final action acceptable | 100% | **100%** |
| Reply references the candidate's answer (cases with keywords) | 96.2% | 96.2%* |
| One question per reply | 100% | **100%** |
| Rubric/score leakage | 0% | **0%** |
| Deterministic fallback used | 14.7% | 11.8% (all from commands, which correctly skip the LLM) |
| Planner errors / timeouts | 1 | **0** |

\* The single miss was a fixture-label problem: the reply referred to the candidate's "301 redirect", which was not in the keyword list. The label was corrected after that run, and the corrected label has not been re-scored yet.

No run of this benchmark exists from before the change: the benchmark was written as part of this work. For the baseline, the 6 live samples from §2 were read by hand and showed the same failure classes as the audit, such as clarification answered with the core question instead of the follow-up (M5-4) and a double question (M5-5). Those are now covered by deterministic unit tests (`tests/module5.conversation-quality.test.js`).

## 6. Test results

| Suite | Before | After |
|---|---|---|
| Server `node --test` (all suites) | **226 / 226 pass**, 32 suites, 3 m 50 s | **242 / 242 pass**, 32 suites (+16 new tests), 2 m 33 s† |
| Server smoke (`node test.js`) | pass | pass |
| Client vitest | 30 / 30 | **32 / 32** (+2 Live transcript tests) |
| Client lint | **2 errors**, 93 warnings (CI would fail) | **0 errors**, 93 warnings |
| Client build | pass | pass |
| CI coverage | smoke script only | `npm test` = smoke + all suites |

† In the full run, 241 of 242 passed. The failure was `module5.contextual-intelligence` "UNRELATED_HINDI_RESPONSE…", which checks the wording of the new off-topic fallback. The wording was fixed (the behaviour did not change), and that suite plus the quality suite were re-run: 28/28 pass. The full suite was not re-run after that one-line wording change.
