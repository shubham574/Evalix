# Candidate Intelligence Model — Phase 0 audit

Date: 2026-12-14. Branch `feat/agentic-shristi` (uncommitted work from the system-audit pass included). Scope: everything the Candidate Intelligence Model (CIM) must build on or must not break.

## 1. What exists today

| Concern | Where | What it does | Reuse? |
|---|---|---|---|
| Per-session conversational memory | `interview-orchestrator/memory/sessionMemory.model.js` (`interview_session_memory`), `memory.service.js` | One document per session: rolling summary (≤1,500 chars), recent-turn window (8), key claims (25), concepts covered / missing / incorrect per question, follow-ups asked, answer insights, performance trend, `appliedTurnKeys` idempotency ledger. Written **inside the turn transaction** by both voice paths. | **Yes — this is the working-memory source of truth.** Redis becomes a versioned cache of it, not a second memory. |
| Evidence | `turns/interviewTurn.model.js` (`interview_turns`) | Immutable per-utterance records; unique on `(sessionId, turnNumber)` and `(sessionId, idempotencyKey)`; `transcriptStatus` NONE/PARTIAL/FINAL/CONFIRMED/EMPTY. | **Yes — the only evidence store.** Long-term memory stores `(sessionId, turnNumber)` references and short verified quotes, never transcripts. |
| Session versioning | `InterviewSession.stateVersion`, `totalTurnCount` | `stateVersion` bumps on every legacy turn / start / pause / resume / end (optimistic lock). `totalTurnCount` bumps on every persisted turn (legacy and Live). | **Yes — the pair `(stateVersion, totalTurnCount)` is a monotonic version for working memory.** Any committed change that alters memory changes it. |
| Text/legacy turn path | `runtime/interview-runtime.service.js` `executeLockedTurn` | Loads session (Mongo), blueprint + analysis (in-process cache), memory (Mongo) → planner → one transaction (session, 2 turns, memory, events). | Read memory through the working-memory service; publish after commit. |
| Gemini Live path | `voice/gemini-live/gemini-live.service.js` `persistTranscriptTurn`, `gemini-live-context.service.js` `buildLiveContext` | Finalised transcripts persisted as turns + memory in one transaction. Token/reconnect context built from session + memory (summary, concepts, 8 recent turns). Partial transcripts are never persisted. | Same interface: Live context reads working memory; transcript commits publish it. |
| Completion signal | `emitCompletedOutboxEvent` (runtime) → `InterviewEvent INTERVIEW_SESSION_COMPLETED` (transactional outbox) | Consumed by the M6 evaluation worker, which closes the entry. | Do **not** consume the same outbox entry (M6 owns it). Enqueue the memory job in the same transaction instead, plus a reconcile sweep for sessions completed by other paths (Live end, guided practice, inactivity sweeper). |
| Background jobs | `common/jobs/polling-worker.js` + `lease.js` (lease + fencing token, idempotent create, exhausted-lease recovery, wake) | Used by M3, M4, M6, M7. | **Yes** for the consolidation worker. |
| Evidence verification | M6 `validateEvidenceReferences` | Deterministic check that LLM-cited evidence exists in the candidate's turns. | Same principle, applied to memory extraction (turn numbers + quote substring check). |
| Candidate background | M3 `CandidateJobAnalysis` → `buildCandidateContext` (`verifiedSkills`, projects, experience, job requirements) | Resume/JD-derived. Names say "verified" but these are **resume-extracted claims**, not interview-demonstrated skills. | Seed CIM skills as `RESUME_CLAIMED` only. |
| Structured LLM calls | `createLlmProvider().generateStructuredJson` + `withOutputSchema` + zod | Same contract for LangChain and native engines. | Yes. |
| Migrations | `database/migrations/00N_*.js` | All call `syncIndexes()` (drops undeclared indexes — audit finding D-3). | New migration uses `createIndexes()` (create-only). |

## 2. What does not exist

- **No Redis anywhere** (no dependency, no config, no client). Added: `redis` (node-redis v5, the official client).
- **No cross-session candidate memory.** Every interview starts from the resume/JD analysis only; nothing learned in earlier interviews is reused.
- **No candidate-facing memory review, correction or deletion**, and no account-deletion hook in the server (Clerk webhooks are not wired). CIM adds its own review/correct/delete API and a `deleteAllCandidateMemory(userId)` service for a future account-deletion hook.

## 3. Decisions taken from this audit

1. **Extend `SessionMemory`, don't compete with it.** Redis working memory = a versioned projection of `SessionMemory` + session progress, written only *after* the Mongo transaction commits. A read is served from Redis only when its version equals the session's current `(stateVersion, totalTurnCount)`; otherwise Mongo is read and Redis is repaired. Stale data can therefore never reach the planner, and Redis loss only costs one Mongo read.
2. **One shared memory interface** (`modules/candidate-memory/index.js`) used by the text turn path, Live context/reconnect and Live transcript commits.
3. **Long-term memory is written asynchronously** by a lease-based worker over finalised candidate turns, one structured LLM call per batch (episodes + facts + procedures together), with deterministic evidence validation and deterministic merge/confidence rules. The LLM never writes to a database and its "confidence" is not used.
4. **Retrieval is structured and bounded** (indexed MongoDB queries + deterministic relevance scoring). No vector database: there is no data volume yet that would justify one.
5. **Feature flags:** `REDIS_ENABLED` (off unless configured) and `CANDIDATE_MEMORY_ENABLED` (off by default: storing cross-session memories of candidates is a product/privacy decision for the owner to switch on).

## 4. Measured context (from the system audit)

Context loading in the turn pipeline is already 2 ms p50 offline (blueprint/analysis cached in-process); the planner LLM call (~3.4 s p50) dominates. Redis therefore is **not** expected to make turns measurably faster on a local Mongo; its value is shared working state across instances and Live reconnects, and offloading per-turn memory reads from Atlas. This is measured, not assumed, in `docs/performance/CIM_BENCHMARK.md`.

## 5. Outcome

Implemented as decided above: see `CANDIDATE_INTELLIGENCE_MODEL.md` (architecture, rules, API, deployment, limitations) and `../performance/CIM_BENCHMARK.md` (measurements).
