# Interview Strategy Engine (V1)

The engine decides **what the interview still needs to learn about the candidate** and how to
spend the remaining time on it. It is a deterministic module inside M5. It is not a second
agent, and it makes **no LLM calls**. Shristi, the single interviewer LLM call in M5, still
writes every spoken word. The adaptive engine and probe validator stay the final authority on
every action.

Phase 0 audit and design decisions: [`INTERVIEW_STRATEGY_ENGINE_AUDIT.md`](./INTERVIEW_STRATEGY_ENGINE_AUDIT.md).
Measurements: [`../performance/INTERVIEW_STRATEGY_BENCHMARK.md`](../performance/INTERVIEW_STRATEGY_BENCHMARK.md).

## 1. Where it sits

```mermaid
flowchart LR
  subgraph M4[M4 blueprint]
    BP[competencies, stages, questionPlan\npriority · difficulty · time · follow-up policy · rubric]
  end
  subgraph CIM[Candidate Intelligence Model]
    WM[(Redis working memory)]
    SM[(MongoDB SessionMemory\nauthoritative)]
    LT[long-term context\nearlier interviews]
  end
  subgraph M5[M5 turn]
    direction TB
    L[load strategy state\n+ recover if missing] --> P[planTurn\nselect next question · follow-up allowance · brief]
    P --> D[Shristi: ONE structured LLM call\n+ strategy brief]
    D --> V[adaptive engine + probe validator\nfinal enforcement]
    V --> A[applyAdaptiveAction\nselectQuestionForStage]
    A --> T[(one transaction:\nsession · turns · SessionMemory + strategy event)]
  end
  BP --> L
  SM --> L
  WM --> L
  LT --> L
  T --> SM --> WM
  T --> M6[M6 evaluation\nturns grouped by questionId]
```

Gemini Live uses the same functions: `loadLiveState` calls `loadStrategyState` and `planTurn`,
and the `advance_question`, `request_follow_up` and `record_answer_insights` tools write
strategy events.

## 2. Modules (`server/modules/interview-strategy/`)

| File | Responsibility |
|---|---|
| `strategy-state.schema.js` | Zod schema, `STRATEGY_SCHEMA_VERSION = 1`, bounded list `LIMITS`, `parseStrategyState` (invalid state means none) |
| `competency-tracker.js` | Evidence → per-competency coverage, concepts, contradictions, corrections, status |
| `difficulty-adapter.js` | 1–5 level per competency and overall, with gradual change, mode bounds and probe style |
| `time-budget.service.js` | Wrap-up reserve, question cost and fit, time pressure, follow-up allowance, time checkpoints |
| `question-selector.js` | Hard eligibility rules, then a weighted deterministic ranking inside the current stage |
| `strategy.service.js` | Initialisation, event application (idempotent, versioned), turn planning, planner brief, checkpoint override, legacy recovery, candidate view |

## 3. State

The state is stored in `SessionMemory.strategy` (Mixed). It is written in the **same transaction**
as the turn and rides along in the existing Redis working-memory snapshot. There is no new
collection and no new Redis key.

- `objectives[]`, one per competency:
  - `priority`, `importance`, `targetCoverage`, `questionIds`;
  - `coverage`, `status` (`NOT_STARTED` / `IN_PROGRESS` / `NEEDS_FOLLOW_UP` / `SUFFICIENT`), `answerCount`, `qualityCounts`;
  - concept lists: `demonstratedConcepts`, `partiallyDemonstratedConcepts`, `incorrectConcepts`, `correctedConcepts`, `unresolvedConcepts`, `contradictions`;
  - `evidence[]` provenance: turn number, quality, question and source;
  - `difficultyLevel`, `lastProbe`;
  - `priorSignal` and `memoryHooks`, from CIM long-term memory and the resume.
- `difficulty`: `currentLevel`, min and max bounds, a recent window, `recentPerformanceTrend` and `lastChange` with a reason code.
- `timeBudget`: total seconds and `reservedWrapUpSeconds`.
- `currentFocus`, `nextObjective` and `pendingCheckpoint`.
- `dynamicQuestions[]`: every follow-up asked, with a stable id `parent#fuN`, parent question, competency, reason code, focus concept / expected concepts, and the parent's rubric. M6 evaluates follow-ups under the parent question and rubric.
- `checkpoints[]`: `INTERVIEW_STARTED`, `SIGNIFICANT_SKILL_DEMONSTRATED`, `COMPETENCY_SUFFICIENT`, `INCORRECT_EXPLANATION`, `CONTRADICTION`, `CANDIDATE_CORRECTION`, `DIFFICULTY_RECALIBRATED`, `PROJECT_EXPERIENCE_REVEALED`, `STAGE_CHANGED`, `HALF_TIME`, `THREE_QUARTER_TIME`, `CLOSING_SOON`, `RECOVERED_FROM_TURNS`.
- `version`, `appliedKeys` and `lastAppliedTurnNumber`, for idempotency.

All lists are bounded. A measured state after 6 answers is 3.6 KB. **No chain-of-thought is
stored**: only reason codes, ids and short concept labels.

## 4. Policies

### Evidence (competency tracker)

- Only `ANSWER`, `PARTIAL_ANSWER` and `DONT_KNOW` count. Clarification requests, repeats, skips and off-topic turns are not evidence.
- A transcript must be `FINAL` or `CONFIRMED` (text turns have none).
- Coverage weights: STRONG 1, ADEQUATE 0.75, WEAK 0.4, NONE 0.25, DONT_KNOW 0.3, unrated (Live) 0.5. They are halved when planner confidence is below 0.4.
- Covered concepts count as **demonstrated** only from a confident STRONG or ADEQUATE answer. Otherwise they are **partial**.
- **Missing ≠ incorrect.** Concepts not mentioned become *unresolved*. They are never treated as a weakness, and unasked competencies stay `NOT_STARTED` with no gap.
- A **resume claim is not a demonstration**: it sets `priorSignal = RESUME_ONLY`, which raises the question's priority but adds no coverage.
- When an earlier incorrect concept is later explained correctly, it is recorded as a **correction**, and the incorrect statement stays on record.
- Contradicting an earlier demonstrated concept is recorded as a **contradiction** and needs follow-up.

### Difficulty (1 = FOUNDATIONAL … 5 = EXPERT)

- Starting level comes from seniority: junior 2, mid 3, senior 4. Guided practice is capped at start + 1.
- Only **rated** evidence moves difficulty: a planner quality rating, confidence ≥ 0.4, and a final transcript. Hesitation, low-confidence transcription and Live insights never lower it.
- Evidence is relative to the question's level. Strong answers to easier questions never raise it, and failing a question 2+ levels above never lowers it.
- A change needs two consistent data points and a cooldown of 2 answers, and moves **±1 at most**. A planner `HARDER`/`EASIER` hint breaks a tie on mixed evidence, but never decides alone.

### Time

- The wrap-up reserve is 5% of the total, clamped to 60–180 s. Real elapsed active time comes from `getTimeSnapshot`.
- Question cost = expected response + thinking + 25 s transition + half the follow-up budget.
- A question that doesn't fit before the reserve is skipped. A HIGH-priority question may start without its follow-up budget, but only if its core answer fits.
- Time pressure = cost of the remaining high-value questions ÷ usable time. It limits follow-ups to 1 at ≥ 1.0 and to 0 at ≥ 1.2 once the competency has an answer. An open incorrect concept or contradiction keeps the blueprint's follow-up budget.
- The blueprint's `maxFollowUps` is **never exceeded**, only reduced.

### Selection (inside the current stage only; stage order is unchanged)

**Hard rejections:**
- `ALREADY_ASKED`, `COMPLETED`, `SKIPPED`, `WRONG_STAGE`;
- `ORDER_PINNED`: introduction questions stay first;
- `OUTSIDE_FOCUS`: focused practice;
- `PREREQUISITE_UNRESOLVED`: an advanced question waits while a lower-level question for the same competency can address an open incorrect concept;
- `COMPETENCY_ALREADY_SUFFICIENT`: realistic mock; a low-value question for a covered competency while an important one is still open;
- `ABOVE_DEMONSTRATED_LEVEL`: realistic mock; non-HIGH, 3+ levels above the evidence;
- `DOES_NOT_FIT_TIME`.

**Ranking** (each component in [0, 1]):

```
score = 0.15·relevance + 0.20·importance + 0.20·coverageGap + 0.10·uncertainty
      + 0.10·difficultyFit + 0.05·memory + 0.05·timeFit + 0.15·order
```

| Component | Meaning |
|---|---|
| relevance | Question priority, plus a link to job requirements |
| importance | Competency importance: priority, must-have, evidence gap, blueprint weight |
| coverageGap | 1 − coverage/target (needs-follow-up counts as open) |
| uncertainty | Open incorrect concepts, contradictions, unresolved concepts, a resume-only claim |
| difficultyFit | 1 − abs(question level − competency level) / 4 |
| memory | A relevant earlier episode or procedure, for experience-type questions |
| timeFit | FIT 1, TIGHT 0.4 |
| order | Blueprint order, the tie-breaker |

With equal metadata and no evidence, only `order` differs, so the **blueprint order is
reproduced exactly**. Weights can be configured with `INTERVIEW_STRATEGY_WEIGHTS`
(JSON; invalid values fall back to the defaults).

Each decision stores a reason code, for example `IMPORTANT_COMPETENCY_NOT_ESTABLISHED`,
`COMPETENCY_NEEDS_CLARIFICATION`, `RESUME_CLAIM_NOT_YET_DEMONSTRATED`,
`REMAINING_QUESTIONS_DO_NOT_FIT_TIME` or `PLANNER_CHOICE_AT_CHECKPOINT`. It also stores the top
3 allowed questions, the top ranking components and the rejections, all in
`InterviewTurn.adaptiveDecision.strategy`.

### Interviewer autonomy

Shristi receives a brief of about 0.9 KB:
- the current objective and what is still open or incorrect;
- how to probe it;
- the follow-up budget and the reason for it;
- why the next question was chosen;
- time pressure;
- at a **checkpoint**, `alternativeQuestionIds`.

Only at a checkpoint may it choose one of those allowed alternatives through `targetQuestionId`.
Anything else, including invented ids, other stages and asked questions, is ignored, and the
engine's choice stands. Follow-ups name a `focusConcept`, which is registered on the dynamic
follow-up.

## 5. Modes

| Mode | Behaviour |
|---|---|
| `REALISTIC_MOCK` | Full ranking, low-value skipping, time pressure |
| `GUIDED_PRACTICE` | **Blueprint order is kept** (M8 learning sequence, hints and attempts untouched). Evidence is still tracked, and the difficulty ceiling is start + 1. |
| `FOCUSED_SKILL_PRACTICE` | Objectives and selection limited to the focused competency (`OUTSIDE_FOCUS`); M8 feedback unchanged |

## 6. Persistence, idempotency, recovery

- **Write path:** strategy events go into the `updateSessionMemoryAfterTurns` entries, inside the turn's existing Mongo transaction, guarded by the session's optimistic `stateVersion`. A rolled-back turn rolls back the strategy too.
- **Idempotency:** each event has a key (`EVIDENCE:<turn>`, `ACTION:<turn>`, `…:live:<callId>`). An applied key is a no-op. The turn-level `appliedTurnKeys` check also applies. Tests: idempotent replay, and three concurrent submissions leaving evidence count equal to committed candidate turns.
- **Redis:** the state is part of the CIM working-memory snapshot, versioned by `(stateVersion, totalTurnCount)`. A stale or missing snapshot falls back to Mongo.
- **Legacy and corrupt state:** sessions created before the engine, or with state that fails the schema, are re-initialised from the blueprint, and evidence is replayed deterministically from persisted turns (`RECOVERED_FROM_TURNS`). The recovered state is written with the next turn.
- **Failure isolation:** `loadStrategyState` never throws. Any failure means "no strategy this turn", which is blueprint order, the pre-engine behaviour. Live strategy writes are best-effort after M5 has committed progression.
- **Schema change:** additive only (`SessionMemory.strategy`, an optional `decision.focusConcept`, and `adaptiveDecision.strategy` in an existing Mixed field). No migration.

## 7. API

`GET /api/v1/interview-sessions/:sessionId/strategy` requires Clerk auth and is restricted to the
session owner through `loadAuthorizedSession`. Non-owners get 403 and anonymous callers get 401.
It returns competency names, progress (`NOT_STARTED` / `IN_PROGRESS` / `COVERED`), the number of
questions discussed, and the current focus. It returns **no** weights, scores, difficulty,
coverage numbers, rubric content or incorrect-concept lists.

## 8. Configuration, deployment, rollback

| Variable | Default | Effect |
|---|---|---|
| `INTERVIEW_STRATEGY_ENABLED` | `true` | `false` returns to blueprint order on the next turn; existing sessions keep working |
| `INTERVIEW_STRATEGY_WEIGHTS` | empty | JSON weight overrides |

**Deploy:** no migration and no new infrastructure. The planner prompt changed
(`module5.interviewer.v5`), so watch planner fallback rates after deploy.

**Rollback:** set the flag to `false`. If code is reverted instead, the stored `strategy` field
is ignored by older code (Mixed field, never read).

**Observability:** timers `interview.turn.strategy` (with `enabled` and `recovered` labels)
and `strategy.plan`. Decisions are stored on every AI turn.

## 9. Tests

| File | Covers |
|---|---|
| `tests/strategy.unit.test.js` (40) | Tracker rules (resume ≠ demonstration, missing ≠ incorrect, corrections, contradictions, non-answers, unreliable transcripts, Live, bounds); difficulty (gradual, cooldown, relative to question level, bounds, seniority, guided ceiling); time (reserve, fit, allowance, checkpoints); selector (order reproduction, priority, exclusions, exhaustion, time, HIGH core-fit rule, pinned intro, focus, prerequisite, determinism, weights); service (init, idempotency, dynamic follow-up registry, brief without scores, guided order, checkpoint override rules, legacy recovery, never-throw loading, candidate view) |
| `tests/strategy.integration.test.js` (13) | Three complete interviews (beginner, intermediate, advanced) through real HTTP; difficulty ordering; dynamic follow-up registry; decision explanations on turns; idempotent replay; concurrency; legacy recovery; kill switch; checkpoint override end to end; route ownership and redaction; real Redis parity (needs `REDIS_TEST_URL`) |
| `tests/gemini-live.test.js` (+1) | Live insights count once, never move difficulty; Live follow-ups registered |

## 10. Limitations and technical debt (honest)

- **The quality signal is the planner's.** The engine trusts `answerQuality` from the single LLM call, because it is the only per-turn rating that exists before M6. A planner that rates badly steers difficulty badly. The two-data-point rule, the ±1 step and the cooldown limit the damage, but do not prevent it.
- **Selection is within a stage.** The engine never reorders stages or invents blueprint questions. If M4 put advanced questions in a stage, a beginner can still receive one (only `ABOVE_DEMONSTRATED_LEVEL` at 3+ levels is filtered). Choosing between difficulty variants of the same question would need M4 to generate variants.
- **Live evidence is unrated**, by design (non-authoritative insights). Live therefore adapts coverage, follow-up targeting and selection, but not difficulty.
- **Weights are hand-set**, not learned. Calibrating them needs real, consented interview outcomes, which do not exist yet. The simulations show the policies behave as designed. They do not show better interviews with real candidates.
- **Concept matching is lexical** (normalised strings). Synonyms ("JWT" / "JSON Web Token") are tracked as different concepts.
- **The Live strategy write is a separate update** after progression commits (best-effort, idempotent per call id). It is not in the progression transaction, so a crash between the two loses that one event; the next text or Live turn continues normally.
- **First-audio latency is unmeasured.** See the benchmark doc.
