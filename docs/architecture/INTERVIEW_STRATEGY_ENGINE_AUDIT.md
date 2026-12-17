# Interview Strategy Engine — Phase 0 audit

Date: 2026-12-14. Branch `feat/agentic-shristi` at `15b5523` (CIM committed). This document records what already exists, what overlaps, and the integration decisions taken before writing code.

## 1. What already exists (and is reused)

| Need | Existing component | Finding |
|---|---|---|
| Structured answer insights | `conversation/conversation.schema.js`: `answerUnderstanding` {coveredConcepts, missingConcepts, incorrectConcepts, evidenceText, confidence, answerQuality STRONG/ADEQUATE/WEAK/NONE}, `intent`, `decision.difficultyAdjustment`, `decision.targetQuestionId` | The ONE planner LLM call per turn **already returns everything the tracker needs**. No new LLM output and no second call are required. Only `decision.focusConcept` (optional) is added, so a follow-up can be tied to the concept it probes. |
| Per-session working state | `memory/sessionMemory.model.js` + `memory.service.js` `applyTurnToMemory` | Already holds `competencyCoverage`, `conceptsCovered/Missing/Incorrect`, `answerInsights`, `performanceTrend`. It is written **inside the turn transaction**, idempotent per turn key (`appliedTurnKeys`), and cached in Redis by CIM working memory with (stateVersion, totalTurnCount) validation and Mongo recovery. |
| Question pool | M4 `questionPlan` entries: `stageId`, `competencyIds`, `requirementIds`, `difficulty` (FOUNDATIONAL..EXPERT), `priority` (HIGH/MEDIUM/LOW), `expectedResponseSeconds`, `thinkingAllowanceSeconds`, `followUpPolicy` {maxFollowUps, followUpBudgetSeconds, allowedProbeTypes}, `evaluationRubricId`, `expectedEvidence`, `questionType` | Rich enough for ranking, time fit and difficulty fit **without any M4 change**. |
| Competency importance | M4 `competencyPlan`: `priority` (from MUST_HAVE / PREFERRED / OPTIONAL), `requirementType`, `assessmentDepth`, `hasEvidenceGap`, optional `weight` | Used directly as importance; no new scoring source. |
| Question progression | `runtime/question-manager.js` `getNextUnaskedQuestion` (first unasked question of the current stage, in blueprint order). Called from 4 places: the turn path (`executeLockedTurn`), `startSession`, `state-transitions.applyAdaptiveAction` (first question of a new stage), and Live `loadLiveState`. | **This is the single seam.** The `nextQuestionCandidate` it returns drives the planner prompt, `computeAllowedActions`, `validateAdaptiveProposal`, the deterministic fallback, `applyAdaptiveAction`, and Live tools. The engine replaces the *choice* of candidate at these 4 call sites. M5 keeps executing and recording it (`askedQuestionIds`, `stageProgress`, `followUpsPerQuestion`). |
| Policy enforcement | `adaptive/adaptive-engine.js` + `probe-validator.js` | They stay the final enforcement layer, unchanged in role. `validateAdaptiveProposal` already ignores an out-of-order `targetQuestionId` and uses the candidate. |
| Time | `runtime/time-manager.js` `getTimeSnapshot` (active time from the session, not from the model), stage `allocatedDurationSeconds`, timeModes NORMAL / STAGE_BUDGET_EXCEEDED / CLOSING_SOON / TIME_EXPIRED | Reused. The engine adds question-cost fitting, a wrap-up reserve and follow-up allowance under time pressure. |
| Candidate history | CIM `SessionMemory.longTermContext` (bounded retrieval done once at session creation), `buildCandidateContext` (resume / JD) | Reused at strategy initialisation only. **No long-term memory query per turn.** |
| M6 | `question-response-assembler.js` groups turns by `questionId`; rubrics are per question. | Follow-ups keep their parent `questionId`. Dynamic follow-ups are therefore registered against the parent question and inherit its rubric, so M6 can always evaluate them. No M6 change is needed. |
| Live | `RECORD_ANSWER_INSIGHTS` tool (concepts discussed / missing, `answerQuality: null`, non-authoritative), `ADVANCE_QUESTION` / `REQUEST_FOLLOW_UP` tools via `loadLiveState` + `applyAdaptiveAction` | Same seam (`loadLiveState`). Live insights feed coverage but never difficulty, because they carry no quality rating. |

## 2. Overlap with the proposed engine

- `adaptive-engine.js` decides **what kind of action** is legal (follow-up / next / stage / wrap) and repairs bad proposals. It does **not** choose *which* question comes next; that is `getNextUnaskedQuestion`, in fixed order. No logic is duplicated: the engine owns "which question and why", and M5 owns "is this action legal and how is it executed".
- `performanceTrend.currentDifficulty` (EASIER/SAME/HARDER, last planner hint) overlaps with difficulty adaptation. It is kept for backward compatibility, and the engine's evidence-based level is authoritative for selection.
- `competencyCoverage.questionsAsked` overlaps with tracker counts. It is kept; the tracker adds evidence, status and concepts.

## 3. Decisions

1. **Strategy state is embedded in `SessionMemory.strategy`, not a new collection.** A separate `InterviewStrategyState` collection would need a second write in every turn transaction, a second Redis key, its own version check and its own recovery path, all of which `SessionMemory` already has. Embedding it gives:
   - atomic commit with the turn;
   - idempotency through `appliedTurnKeys`;
   - Redis caching through the existing CIM working-memory snapshot, versioned against (stateVersion, totalTurnCount);
   - recovery from Mongo when Redis loses the key.

   The Redis copy therefore lives inside `evalix:v1:user:{hash}:session:{id}:working`. No new Redis infrastructure or key is added.
2. **No duplicated question history.** asked / completed / skipped / follow-up counts stay authoritative on `InterviewSession`. The strategy stores only what M5 does not: objectives, evidence-based progress, difficulty, dynamic follow-up registry, decisions and checkpoints.
3. **Deterministic selection, no extra LLM calls.** Ranking is a weighted sum with configurable weights (`INTERVIEW_STRATEGY_WEIGHTS`). The planner receives a compact strategy brief in its existing prompt. Only at checkpoints may its `targetQuestionId` pick among the engine's top allowed questions.
4. **Mode policy:**
   - REALISTIC_MOCK: full ranking.
   - FOCUSED_SKILL_PRACTICE: ranking inside the focused execution snapshot, which is already filtered to one competency.
   - GUIDED_PRACTICE: keeps its existing M8 attempt / hint / continue flow and blueprint order. The strategy is initialised and observes, but does not reorder questions, because guided practice has no planner turn to feed it.
5. **Legacy sessions** (created before the engine, or with it disabled) are recovered lazily. The state is initialised from the blueprint, then candidate evidence is replayed from persisted turns (`adaptiveDecision.answerUnderstanding`).
6. **Kill switch:** `INTERVIEW_STRATEGY_ENABLED` (default true). When false, behaviour is exactly the previous blueprint order.

## 4. Schema changes

- `SessionMemory.strategy: Mixed` (default null), validated by a Zod schema at read and recovery.
- `conversation.schema.js` `decision.focusConcept` (optional string). Old planner outputs still parse.
- `InterviewTurn.adaptiveDecision.strategy` (Mixed subfield): the per-turn selection explanation (objective, reasonCode, top ranked question ids with score components). This keeps every decision auditable without storing model reasoning.
- No migration and no new indexes (no new collection, no new query shape).

## 5. Tests likely affected

Tests asserting the exact next question after a given turn:
- `tests/module5*.test.js`;
- Live tool tests;
- benchmark fixtures.

With equal priorities and no evidence, the ranking must reproduce blueprint order (an order tie-breaker is part of the score). This is checked by running the existing suite unchanged.
