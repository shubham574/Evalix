# Candidate Intelligence Model — benchmark

Date: 2026-12-14. Script: `server/scripts/benchmarks/cim-benchmark.js` (synthetic data only).

```
REDIS_TEST_URL=redis://:<pw>@127.0.0.1:6379 node scripts/benchmarks/cim-benchmark.js [--live]
```

**Environment.** Windows 11 laptop. MongoDB is `mongodb-memory-server`, a single-node replica set running in-process. Redis 8.0.5 runs in WSL2 on localhost. The interviewer LLM and TTS are stubbed at 0 ms, except in the one `--live` extraction call (Gemini `gemini-3.5-flash`). These are **local** numbers: they show what the code adds, not production latency over the network.

## Results

| Measurement | n | p50 | p95 | Notes |
|---|---|---|---|---|
| Full HTTP turn, Redis working memory **off** | 40 | 46.2 ms | 51.1 ms | Pre-CIM path (MongoDB only). |
| Full HTTP turn, Redis working memory **on** | 40 | 46.3 ms | 49.8 ms | Redis hit rate during turns: 100 %. |
| Working-memory read: Redis hit | 200 | 1.27 ms | 1.60 ms | `MULTI hGetAll + expire` (sliding TTL), plus a version check. |
| Working-memory read: MongoDB `SessionMemory` | 200 | 1.52 ms | 1.90 ms | Local, in-process MongoDB. |
| Working-memory write (Lua, versioned) | 200 | 1.52 ms | 1.92 ms | Runs after the commit, off the response path. |
| Working-memory snapshot size | | 12.1 KB | | Bounded by `REDIS_MEMORY_MAX_RECENT_TURNS=10`. |
| Long-term retrieval (400 facts, 150 episodes, 40 procedures) | 40 | 15.6 ms | 20.7 ms | Runs **once per session**, at creation; never per turn. |
| Retrieved context size | | 2,154 chars | | About 540 prompt tokens per planner turn. It carries 6 facts, 2 episodes and 3 procedures. |
| Consolidation queue delay (request to claim), with the wake hint | 10 | 54 ms | 64 ms | Poll-only worst case: 5 s. |
| Live extraction: one 12-turn batch | 1 | 5.4 s | | 2,291 prompt + 1,371 output tokens. Runs in the background worker only. |

### Live extraction quality (one synthetic six-answer interview)

- **Kept:** 1 episode ("Building an Event Booking API"), 3 facts (PROJECT Event Booking API; SKILL JWT = EXPERIENCE_DESCRIBED; EXPERIENCE Render), and 2 procedures ("Production Issue Debugging", 5 steps; "Slow Database Query Optimization", 2 steps).
- **Dropped by the validator:** 1 tool name that the candidate never said.
- **Status assignment:** the model correctly assigned EXPERIENCE_DESCRIBED (not DEMONSTRATED) to JWT, which the candidate only described.
- **Bug found and fixed:** in an earlier run the model labelled "I have not used Kubernetes" as CONTRADICTED with nothing earlier to contradict. The merge rules now store that case as NOT_ESTABLISHED with no clarification flag. An honest "no" is neither a contradiction nor a weakness. There is a unit test for this.
- **Bug found and fixed:** the earlier run also showed retrieval spending the whole character budget on facts, which left 0 episodes and 0 procedures. Trimming now happens in stages, so every kind of memory keeps a place. There is a test for this.

## What the numbers say

1. **Redis does not make turns faster on this machine.** Turn p50 is 46.2 ms off and 46.3 ms on, which is within noise. The local MongoDB read it replaces already takes about 1.5 ms. The planner LLM call (about 3.4 s p50, from the system-audit baseline) dominates turn time either way.
2. **What Redis actually provides:**
   - one shared copy of working state across API instances and across Gemini Live reconnects;
   - fewer per-turn memory reads against Atlas. In production that read is a network round trip of typically several ms, versus sub-ms to a co-located Redis. This was not measured here, because no Atlas or Render instance was used.
   - Whether that is worth the cost of a Redis instance depends on instance count and Atlas load. With a single instance, leave `REDIS_ENABLED=false`; nothing is lost.
3. **Long-term memory costs nothing on the live path.** Extraction (about 5 s and 3.7k tokens per 12-turn batch) runs in the background worker. Retrieval (about 16 ms) runs once at session creation. The per-turn cost is the extra prompt context: about 540 tokens, capped by `CANDIDATE_MEMORY_RETRIEVAL_MAX_CHARS=2400`. The token-to-latency effect on the planner was not measured separately.
4. **No vector database.** Ranking 590 memory items by structured query and term overlap takes 16 ms. Revisit only if a candidate accumulates thousands of items, or if recall on paraphrased topics measurably falls short.

## Not measured (honest gaps)

- Production latency against Atlas and a managed Redis (Render Key Value or another provider). Run the same script from a Render shell with `REDIS_TEST_URL` set to the managed instance.
- Planner latency with versus without the retrieved context, measured with a live LLM.
- Extraction quality over many real transcripts. One synthetic interview is a smoke test, not an evaluation.
