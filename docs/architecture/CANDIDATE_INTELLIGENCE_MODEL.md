# Candidate Intelligence Model (CIM)

Status as of 2026-12-14 on branch `feat/agentic-shristi`: implemented and tested, **off by default**. Phase 0 audit: `CANDIDATE_INTELLIGENCE_AUDIT.md`. Measurements: `../performance/CIM_BENCHMARK.md`.

## 1. The four memories

| Memory | Store | Written by | Read by | Source of truth |
|---|---|---|---|---|
| **Working** (this interview) | Redis hash `evalix:v1:user:{sha256(userId)[0:24]}:session:{sessionObjectId}:working`, a versioned projection of `SessionMemory` plus session progress | After every committed turn (legacy and Live), via `afterTurnCommitted` | Turn planner, Live context/token, Live follow-up tool | MongoDB `SessionMemory` |
| **Episodic** (what happened) | `candidate_episodes` (`CandidateEpisode`) | Consolidation worker | Retriever | Itself, plus turn references |
| **Semantic** (what is known) | `candidate_facts` (`CandidateFact`) and `candidate_interview_models` (`CandidateInterviewModel`, a deterministic rollup) | Consolidation worker, resume seeding, candidate corrections | Retriever, memory API | Itself, plus evidence |
| **Procedural** (how they work) | `candidate_procedures` (`CandidateProcedure`): the candidate's own steps, kept apart from Shristi's playbooks | Consolidation worker | Retriever | Itself, plus turn references |

`InterviewTurn` remains the only evidence store and is never modified. Long-term memory stores `(sessionObjectId, turnNumber, turnId)` references plus short quotes (≤300 characters) that have been checked verbatim against the turn.

## 2. Data flow

```
candidate turn ──► M5 transaction (session, turns, SessionMemory, events) ──commit──►
     │                                                                       │
     │                                     afterTurnCommitted (fire-and-forget):
     │                                       • publish working memory to Redis (Lua, version-checked)
     │                                       • every N answers: request consolidation (upsert job)
     ▼
next turn: getWorkingMemory(session)
     Redis snapshot served only if version == (session.stateVersion, session.totalTurnCount),
     otherwise read Mongo + repair Redis in the background. Redis down → Mongo (pre-CIM path).

interview completes ──► same transaction: INTERVIEW_SESSION_COMPLETED (M6) + memory job upsert
abandoned / Live-ended / older sessions ──► worker reconcile sweep (last 7 days, bounded)

MemoryConsolidationWorker (lease + fencing, wake hint, retries with backoff)
   per batch of ≤24 turns after job.consolidatedThroughTurn:
     ONE LLM call → Zod per item → evidence-validator (turns, verbatim quotes, grounding, PII redaction)
     → ONE Mongo transaction: facts / episodes / procedures + cursor advance (fenced on the lease)
   end: rebuild CandidateInterviewModel

new interview (createSession) ──► retrieveCandidateMemory (bounded, relevance-ranked)
     ──► SessionMemory.longTermContext ──► text planner prompt AND Gemini Live system instruction
         (both as an UNTRUSTED data block, with usage rules), plus the Redis snapshot (candidateHistory)
```

## 3. Rules that are enforced in code, not left to the prompt

- **Evidence:** every stored fact cites ≥1 CANDIDATE turn from the batch, with a quote that appears in that turn after normalisation. SKILL and PROJECT subjects must be mentioned in the cited turns or in the questions they answered. Tools and technologies must be mentioned. A procedure needs ≥2 grounded steps. Everything dropped is counted in `job.stats.droppedUnverified`. The validator lives in `extraction/evidence-validator.js`.
- **Status ladder** (`consolidation/merge-rules.js`): RESUME_CLAIMED < NOT_ESTABLISHED < CANDIDATE_CONFIRMED < EXPERIENCE_DESCRIBED < PARTIALLY_DEMONSTRATED < DEMONSTRATED.
  - A weaker later answer never downgrades the status.
  - A contradiction after positive interview evidence becomes **CONFLICTED** (needs clarification), and both sides of the evidence are kept.
  - A contradiction of a resume-only claim becomes **CONTRADICTED**.
  - A contradiction with no earlier claim becomes NOT_ESTABLISHED: an honest "no" is not a weakness.
- **Resume claims** are seeded as RESUME_CLAIMED with `$setOnInsert`. They never overwrite interview evidence and are **never sent to the interviewer as history**.
- **Confidence** comes from evidence only: a base value per status, a bonus for independent sessions, a bonus when a quote is present, and a cap of 0.95. The LLM reports no confidence.
- **Idempotency:**
  - one job per session (unique key);
  - the cursor and the memory writes commit in one transaction;
  - evidence is deduplicated by (session, turn);
  - episode evidence is a set.
  - Re-running a batch adds nothing; this is tested, including the case of forcing the cursor back to 0.
- **Lease fencing:** a worker that has lost its lease cannot commit; its batch rolls back (tested).
- **Isolation:** every query is scoped by Clerk `userId`. An id that belongs to another user returns 404. Redis keys contain a hash of the user id, never the raw id or any PII.
- **Live never touches the database** for memory. It receives the bounded summary only, inside the system instruction. Tools continue to go through M5.

## 4. Candidate controls (privacy)

All under `protect`, rate-limited, own data only:

| Method | Path | Effect |
|---|---|---|
| GET | `/api/v1/candidate-memory/me` | Model rollup, facts, episodes and procedures. Available even when the flag is off. |
| PATCH | `/api/v1/candidate-memory/me/{facts\|episodes\|procedures}/:id` `{correction}` | Stores the candidate's correction next to the original evidence. Retrieval shows the correction. A corrected fact is flagged for one neutral clarification. |
| DELETE | `/api/v1/candidate-memory/me/{kind}/:id` | Deletes one item and rebuilds the rollup. |
| DELETE | `/api/v1/candidate-memory/me` `{confirm:"DELETE_ALL_MEMORY"}` | Deletes all long-term memory and this user's Redis keys. It clears retrieved history from the user's active sessions and writes a tombstone, so sessions from before the deletion are never consolidated again (an in-flight job's batch rolls back). |

`deleteAllCandidateMemory(userId)` is the hook to call from account deletion. **Not wired yet:** the server has no Clerk `user.deleted` webhook.

Memory content is never logged. The extraction prompt forbids personal attributes. Emails and phone numbers are redacted deterministically before storage.

## 5. Configuration

See `server/.env.example`.

**Redis:**
- `REDIS_ENABLED` is true only if it is set to `true` **and** `REDIS_URL` is set.
- Command timeout is 150 ms; on timeout the code falls back to Mongo.
- Sliding TTL is `REDIS_SESSION_MEMORY_TTL_SECONDS` (86400); terminal sessions get 600 s.
- Recent turns in a snapshot are capped by `REDIS_MEMORY_MAX_RECENT_TURNS` (10).

**Long-term memory:**
- `CANDIDATE_MEMORY_ENABLED` (default **false**) gates job creation, the worker and retrieval.
- `CANDIDATE_MEMORY_MIDSESSION_BATCH_ANSWERS` (6) sets the mid-interview batch size.
- `CANDIDATE_MEMORY_MAX_TURNS_PER_EXTRACTION` (24) caps the turns per LLM call.
- Worker settings: `..._WORKER_CONCURRENCY`, `..._JOB_LEASE_MS`, `..._MAX_ATTEMPTS`.
- `CANDIDATE_MEMORY_MODEL` defaults to `AI_EXTRACTION_MODEL`.
- Retrieval budgets: `..._RETRIEVAL_MAX_FACTS/EPISODES/PROCEDURES/CHARS` (12/4/3/2400).

## 6. Deployment

1. **Create the indexes**: `npm run migrate:candidate-memory`. It uses `createIndexes()`, which is additive only and never drops an index, and it is safe to re-run. Run it before enabling the flag.
2. **Redis (optional).** It is worth adding with more than one API instance, or to offload per-turn reads from Atlas (see the benchmark).
   - **Render Key Value** (Redis-compatible): create it in the **same region** as the API service. Use the **internal** connection URL from the API service (private network, no public exposure). Set `REDIS_URL` to that URL and `REDIS_ENABLED=true`. Use the `allkeys-lru` or `volatile-lru` eviction policy; every key has a TTL, and losing one only costs a Mongo read.
   - **Any other managed Redis:** use a `rediss://` (TLS) URL with a password, and an IP allow-list containing only the API's egress IPs.
   - Never expose Redis without auth, and never bind it publicly.
   - `/api/health` reports `redis: 'disabled' | 'ready' | 'unavailable'`. A Redis outage does not fail the health check, because the app keeps working on Mongo.
3. **Enable long-term memory**: set `CANDIDATE_MEMORY_ENABLED=true` once the product and privacy decision is made. Tell candidates in the UI that Evalix remembers earlier practice sessions, and link to the memory controls (the UI for them is **not built yet**). The worker starts with the API process (`server.js`) and stops gracefully on shutdown.
4. **Roll back**: set the flag(s) to false. All new collections are additive, and no existing document or index changes.

**Local Redis for tests:**
```
docker run -d --name evalix-redis -p 127.0.0.1:6379:6379 redis:7-alpine redis-server --requirepass <pw>
REDIS_TEST_URL=redis://:<pw>@127.0.0.1:6379 npm test
```
Without `REDIS_TEST_URL` the three real-Redis tests are skipped and everything else runs. CI runs a Redis service container.

## 7. Tests

| File | Covers |
|---|---|
| `server/tests/cim.working-memory.test.js` (6) | Projection bounds; key namespacing without PII; disabled and unreachable fallback; versioned writes; stale rejection; sliding TTL; expiry recovery; concurrent writers; user deletion; reconnect after `CLIENT KILL`; HTTP turns on Redis; key loss; Redis outage; replay without duplicate turns; stale-after-outage repaired. |
| `server/tests/cim.long-term-memory.test.js` (7) | Merge rules; evidence-based confidence; the validator rejecting hallucinated turns, interviewer quotes, paraphrased quotes, ungrounded subjects, fake steps and unmentioned tools, with PII redacted; end-to-end consolidation over real HTTP interviews; idempotent re-runs; contradiction becoming CONFLICTED with both sides kept; retrieval into a new interview, visible in the planner prompt; user isolation (retrieval and HTTP 404s); correction; lease fencing rollback; delete-all with tombstone; Live system instruction (bounded, untrusted); mid-session trigger; permanent versus retryable failures; abandoned-session sweep; balanced retrieval budget with irrelevant and resume-only items excluded. |

Full server suite: 255/255 pass with `REDIS_TEST_URL` set (0 skipped), 2026-12-14.

## 8. Known limitations and next steps

- **No candidate UI** for memory review, correction or deletion; only the API exists.
- **No account-deletion hook**: wire `deleteAllCandidateMemory` to a Clerk `user.deleted` webhook.
- **Retrieval is term overlap.** Paraphrased topics ("auth tokens" vs "JWT") can be missed. Add synonyms or Atlas Vector Search only if missed recall is measured.
- **Extraction quality** has been checked on one synthetic interview only. Build a small labelled set of transcripts and track precision of kept items and the dropped rate.
- **Gemini Live mid-session reconnect** reads working memory through the shared interface. Long-term history is fixed for the session (retrieved at creation). That is by design, but a session created before memory existed will not pick it up later.
- **Working memory is a cache.** `SessionMemory` is still written in every turn transaction, so Redis reduces reads, not writes.
