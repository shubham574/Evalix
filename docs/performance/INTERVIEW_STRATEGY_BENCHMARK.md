# Interview Strategy Engine: benchmark

**Run:** 2026-12-14 · Node v24.18.0 · win32 x64 (developer laptop) · in-memory MongoDB replica set
(`mongodb-memory-server`) · local Redis 7 (WSL, 127.0.0.1, password) · stub LLM and stub TTS.

**Reproduce:**

```
cd server
REDIS_TEST_URL=redis://:<pw>@127.0.0.1:<port> node scripts/benchmarks/strategy-benchmark.js --iterations=2000 --turns=3
```

## What these numbers are, and what they are not

- **Synthetic data only.** The interview is the 12-question, 3-stage, 4-competency blueprint in
  `scripts/benchmarks/strategy-simulation.js`.
- The LLM and TTS are stubs, so the HTTP turn numbers measure the **M5 pipeline plus the engine**:
  auth, validation, locking, the Mongo transaction, memory and Redis publish. They are not real
  interview latency, which is dominated by the planner LLM call (seconds) and TTS.
- **First-audio / time-to-first-token latency was not measured.** It cannot be measured offline.
  The engine makes no LLM call and no extra network hop, so its only effect on first audio is the
  server-side overhead below. The prompt grows by about 1.6 KB: 742 bytes of fixed strategy
  rules, plus a JSON brief measured at 860 bytes at a checkpoint turn with one open
  incorrect concept. That is roughly 400 tokens. Its token-time cost was not measured.
- One machine, one run per configuration (plus a repeat). Differences under about 2 ms in the
  HTTP numbers are within run-to-run noise. **No improvement is claimed.**

## 1. Engine operations (pure functions, 2,000 iterations each, milliseconds)

| Operation | p50 | p95 | p99 | max |
|---|---|---|---|---|
| `initializeStrategy` (4 competencies, 12 questions) | 0.017 | 0.035 | 0.065 | 11.667 ¹ |
| Competency tracking (`applyAnswerEvidence`) | 0.004 | 0.009 | 0.026 | 0.334 |
| Difficulty adaptation (`adaptLevel`) | 0.001 | 0.001 | 0.002 | 0.216 |
| Question ranking (`selectQuestionInStage`, 5 candidates) | 0.017 | 0.033 | 0.081 | 1.573 |
| Full turn plan (`planTurn`: ranking, time pressure, follow-up allowance, brief) | 0.023 | 0.041 | 0.096 | 1.051 |
| Strategy update (`applyStrategyEvent`, evidence) | 0.059 | 0.072 | 0.110 | 0.495 |

¹ First call (JIT warm-up / GC).

**Strategy state size** after 6 answers: **3,571 bytes** of JSON. It is stored inside the
existing `SessionMemory` document and Redis working-memory snapshot, with no extra key or
document. Every list is bounded (`LIMITS` in `strategy-state.schema.js`), so the state cannot
grow without limit.

## 2. Full HTTP text turn (`POST /interview-sessions/:id/turns`, milliseconds)

The same synthetic interview (intermediate profile, 3 sessions per row) was run with the engine
off (`INTERVIEW_STRATEGY_ENABLED=false`) and on. A warm-up run came first, and the runs
alternated.

| Configuration | n | p50 | p95 | p99 | max |
|---|---|---|---|---|---|
| MongoDB only, strategy **off** | 39 | 45.38 | 50.24 | 50.90 | 50.90 |
| MongoDB only, strategy **on** | 36 | 45.83 | 50.16 | 51.01 | 51.01 |
| MongoDB only, strategy **off** (repeat) | 39 | 43.53 | 47.27 | 47.28 | 47.28 |
| MongoDB only, strategy **on** (repeat) | 36 | 45.42 | 47.63 | 49.28 | 49.28 |
| Redis working memory, strategy **off** | 39 | 43.58 | 50.50 | 51.20 | 51.20 |
| Redis working memory, strategy **on** | 36 | 45.53 | 50.45 | 53.20 | 53.20 |

**Reading:** the engine adds about **0.4–2 ms at p50** to a turn that takes about 45 ms without the
LLM. That is in line with the sub-0.1 ms engine operations plus the extra JSON written in the same
transaction and Redis snapshot. The p95 numbers are indistinguishable. For comparison, the earlier
CIM baseline for this pipeline was about 46 ms p50 (`CIM_BENCHMARK.md`).

**n differs (36 vs 39)** because the interviews are not identical. With the engine on, a realistic
mock skips low-value questions once the competency is covered and an important one is still
open, so the session needs fewer turns. This is a behaviour difference, not a measurement artefact.

## 3. Gemini Live

The Live tool handlers (`advance_question`, `request_follow_up`, `record_answer_insights`) call
the same `planTurn` / `applyStrategyEvent` functions as the text path. Each one adds the same
in-process cost (well under 1 ms) plus one idempotent `SessionMemory` update for the strategy
event. Live latency was **not** measured end to end: that needs a real Gemini Live session.

## 4. Behaviour measurements (simulations)

These come from `tests/strategy.integration.test.js`, which runs three complete interviews through
the real HTTP pipeline. A stub planner answers like each profile; speaking time is simulated.

| Profile | Outcome | Questions asked | Time used / 1800 s | Final difficulty | Follow-ups |
|---|---|---|---|---|---|
| Beginner (good fundamentals, weak elsewhere) | COMPLETED | 10 of 12 | 1670 s | 1 (from 2) | 1 targeted |
| Intermediate (strong implementation, weak system design) | COMPLETED | 10 of 12 | 1600 s | 4 (from 3) | 0 |
| Advanced (strong throughout) | COMPLETED | 9 of 12 | 1725 s | 5 (from 4) | 0 |

In every run: no duplicate question, every HIGH-priority competency assessed, no difficulty
jump larger than one level, a graceful finish inside the time limit, and the strategy brief
delivered to the interviewer call on every turn.

**Before/after on the same simulation:**
- **Before** the HIGH-priority time rule was tightened, the intermediate run ended `TIME_EXPIRED`
  (1810 s of 1800 s): a 300 s EXPERT question started with only about 225 s usable.
- **After** the fix, it finishes `COMPLETED` at 1600 s.
- With the engine **off** (kill-switch test), questions are asked in strict blueprint order,
  as before the engine existed.

The simulations are synthetic. They show the policies behave as designed. They are not
evidence of better interview quality with real candidates, and no such claim is made.
