# AI Brain Architecture Evaluation & 2026 Memory Systems Research

**Date:** 2026-12-06 (updated 2026-12-07)  
**Baseline commit:** `4adf65a` (`main`)

Systematic review of `ai-brain` against:
1. 2025–2026 AI agent memory architectures, papers, and benchmarks (LongMemEval, LoCoMo, StateMemBench).
2. 2026 embedding and reranking latency, accuracy, and cost trade-offs at personal scale.
3. Production lessons from the sibling `kithmind` fork (what survived daily use vs. what was cut).
4. Code-level audit of `ai-brain`'s Convex schema, retrieval, capture, MCP instructions, session-start hook, and eval harness.

---

## Executive Summary

`ai-brain` already gets the hardest architectural foundations right: bi-temporal validity (`validFrom`/`validTo`), explicit `current`/`superseded`/`retracted` lifecycle, grounded capture (`sourceType` enforcement), token-budget shaping (`maxContextChars`), and explicit gap reporting (`recallGaps`). Many commercial and research memory layers in 2025–2026 are still catching up on those invariants.

Four concrete, verified bottlenecks explain why day-to-day recall and capture still feel rough:

1. **Retrieval ranking mathematically sabotages paraphrases and injects noise.** Uncapped RRF over 200 vector hits lets lukewarm keyword+vector noise beat a `#1` pure semantic hit by >40%; unthresholded fact vector search forces personal facts into unrelated business queries; an unconditional core fact slot wastes 20% of every default call despite the session-start hook; and `apps/web/src/lib/mcp/server.ts` conflates an empty brain with zero matches above threshold.
2. **No contextualized embeddings or Stage-2 cross-encoder reranker.** Thoughts embed raw `content` with `text-embedding-3-small` *before* metadata extraction (smearing long memories and breaking both paraphrase recall and write-time supersession). There is no cross-encoder reranker to score facts and thoughts on one calibrated scale or abstain cleanly on weak hits.
3. **Client-side write friction starves the structured fact store (23 facts vs. ~488 thoughts).** `SERVER_INSTRUCTIONS` forces MCP clients to parse 15 dense paragraphs and choose between `remember_fact` and `capture_thought`. Production experience in `kithmind` showed that a single server-side **`remember` router** (plus closed `domains`, a starter `predicateCatalog`, `thoughtLinks`, and `reviewAt`) flips usage from ~95% prose dumps into a linked, structured memory base.
4. **Eval harness & CI drift.** The synthetic eval corpus (~9 retrievable memories/account) reports `R@5 = 1.0` even when live semantic recall is `0 / −2`, and `pnpm audit --prod --audit-level high` accumulates advisories that block CI.

---

## 1. State of the Art in AI Agent Memory (2025–2026)

### Benchmarks & Leading Systems

Three benchmarks anchor 2025–2026 evaluation: **LongMemEval** (ICLR 2025 + V2 variants: extraction, multi-session synthesis, temporal reasoning, knowledge updates, abstention), **LoCoMo** (35-session dialogues: single-hop, multi-hop, temporal, open-domain), and **StateMemBench** (state-blind stale-fact retrieval).

| System | Core Architecture | Reported Standing | Concrete Lesson for `ai-brain` |
| --- | --- | --- | --- |
| **Hindsight** (Vectorize) | 4-network split (**World** facts, **Experience**, **Observation**, **Opinion**) + 4-way retrieval (vector + BM25 + graph + temporal) + `Reflect` | ~91.4%–94.6% LongMemEval | Separating durable facts from narrative observations and scoring across multiple signals beats flat vector search. |
| **Supermemory** | Atomic memory reduction + temporal conflict routing + high-recall context engine | ~95%–97% LongMemEval | Breaking inputs into atomic, coreference-resolved units with explicit timestamps drives top recall. |
| **Mastra Observational Memory** | Compresses chat history into dense timestamped observations in a stable, prompt-cacheable window | ~94.9% LongMemEval | Compact, high-signal distilled context beats dumping raw transcripts; prompt-cache stability matters. |
| **EverMemOS / SimpleMem** | Semantic compression + coreference resolution + absolute timestamps + hierarchical consolidation ("MemScenes") + adaptive depth | ~93% LoCoMo (~2.3k token footprint) | **Coreference resolution ("he" → name) + absolute ISO date anchoring at write time** eliminates a huge share of paraphrase misses. |
| **Letta (MemGPT)** | Tiered memory + **Sleep-Time Compute** (async idle consolidation) + Git-backed **Context Repositories (MemFS)** | Foundational runtime | Heavy deduplication/contradiction audits belong offline during idle time, not blocking interactive turns. |
| **Zep / Graphiti** | Bi-temporal Knowledge Graph (`valid_at`/`invalid_at` + transaction time) | ~79%–85% LoCoMo; ~71% baseline LongMemEval | Bi-temporal supersession is mandatory; heavy upfront KG ontologies often *hurt* extraction recall on small personal corpora. |
| **Mem0** | Lightweight vector + optional graph extraction layer | ~62%–64% independent LoCoMo | Simple and fast, but additive extraction without strong lifecycle/contradiction gates drifts over time. |

### Embedding & Reranker Trade-offs at Personal Scale (2026)

| Layer | Option | Latency | Personal-Scale Cost | Quality / Fit for `ai-brain` |
| --- | --- | --- | --- | --- |
| **Embeddings** | `text-embedding-3-large` (1536d Matryoshka) | ~80–150ms | Pennies (uses existing `OPENAI_API_KEY`) | **Best low-friction upgrade.** Zero schema index change (keeps 1536d Convex vector indexes), zero new vendor, big semantic lift over `3-small` when paired with contextual headers. |
| **Embeddings** | `voyage-context-3` / `voyage-4` | ~100–200ms | Pennies | Slightly higher retrieval ceiling; requires `VOYAGE_API_KEY` + dimension alignment. |
| **Embeddings** | `Qwen3-Embedding` (0.6B–8B, Apache 2.0) | Self-hosted | Infra overhead | Best open-weights option; unnecessary ops burden for Convex-hosted `ai-brain`. |
| **Reranker** | **Voyage `rerank-2.5` (or `rerank-2.5-lite`)** | **100–300ms** | **Pennies/mo** ($0.02–$0.05 / 1M tokens) | **Clear winner for interactive MCP recall.** 32K context, native **instruction steering**, token-billed, calibrated relevance scores for abstention. |
| **Reranker** | Cohere `rerank-v3.5` | 300–600ms | ~$2 / 1,000 searches | Battle-tested enterprise option, slightly slower and per-search billed. |
| **Reranker** | LLM Listwise Rerank (Haiku / GPT-4.1-mini) | **1,500–5,000ms+** | 10–50× cross-encoder | **Too slow for live `recall_context`**; adds noticeable chat lag and positional bias. Useful only for offline eval/batch work. |

### Five Consensus Best Practices (2025–2026)

1. **Two-stage retrieval with hard abstention:** Hybrid search (vector + keyword) is for *recall* (top 20–30 candidates). A fast cross-encoder reranker handles *precision*, cross-store ranking (facts + thoughts on one scale), and dropping weak hits below an abstention threshold instead of stuffing junk into the context window.
2. **Contextualized embeddings + coreference/date normalization:** Prepend structured context (`type`, `summary`, `topics`, `people`, `domains`) before embedding, and resolve pronouns/relative dates at write time.
3. **Bi-temporal lifecycle + preserve-at-write, resolve-at-read:** Never silently overwrite history; catch contradictions both at write time (better embeddings) and read/offline time (reranker + optional sweep).
4. **Never let ungrounded inferences or silent background passes mutate user-settled memory:** Prevents cascading error loops (NeurIPS MAST / StateMemBench findings).
5. **Gate every retrieval change on a real committed golden eval set** (Recall@5, MRR@5, false-positive/abstention rate) — synthetic 10-doc fixtures hide ranking bugs.

---

## 2. Code-Level Audit of `ai-brain`

### Six Verified Code Defects

| # | Defect | Exact Code Location | Impact |
| --- | --- | --- | --- |
| **1** | **Uncapped RRF buries pure semantic paraphrases** | `packages/convex/convex/models/thoughts/actions.ts` (`hybridSearch`) | `vectorSearch` fetches `candidateCap * 4 = 200`, post-filters lifecycle, and feeds **all ~200** into RRF without slicing back to 50 or checking `_score`. A `#1` pure semantic match caps at `1/61 = 0.0164`, beaten +42% by a noisy rank-15 text + rank-40 vector hit (`0.0233`). Explains Bake-off Run 2 Q3 & Q4 (`0` and `−2`). |
| **2** | **Unthresholded fact vector search injects personal noise** | `packages/convex/convex/models/facts/actions.ts` (`hybridSearchFacts`) | Returns every fact in a small store regardless of cosine similarity; RRF assigns rank `#1` (`1/61`) even on weak matches, and `recallBlend` reserves a slot for it. Explains personal facts stealing 4 business-query slots in Run 2. |
| **3** | **Unconditional core fact slot wastes 20% of default recall** | `packages/convex/convex/models/recallBlend.ts` (`coreLimitFor`), `apps/web/src/lib/mcp/server.ts` | `coreLimitFor(5) === 1` injects the same core fact on 12/12 calls even though `plugins/ai-brain/hooks/inject-core-memory.mjs` already loads core memory at session start. |
| **4** | **Empty-brain vs. no-match conflation** | `apps/web/src/lib/mcp/server.ts` (`recall_context`) | Returns `"Run /brain-init..."` whenever all 4 recall tiers return empty. With similarity floors enabled, a legitimate zero-match query on a populated brain would falsely prompt `/brain-init` instead of returning `[]` + the `empty` recall gap. |
| **5** | **Uncontextualized `text-embedding-3-small` + length dilution** | `packages/convex/convex/models/thoughts/actions.ts`, `helpers.ts`, `classify.ts` | Raw `content` is embedded before `analyzeThought` produces `summary`, `topics`, `people`, and `type`. Long notes smear their centroid, hurting both paraphrase recall and write-time contradiction detection (Run 2 Q4 Neon → Pinecone miss). |
| **6** | **Tiny synthetic eval masks ranking bugs** | `packages/convex/convex/models/thoughts/evalRecall.ts` | Baseline corpus (~9 retrievable memories/account) reports `R@5 = 1.0` even when live semantic recall is `0 / −2`. |

---

## 3. Sibling Fork (`kithmind`) Production Lessons

### Proven Winners Worth Adopting
- **"Memory that files itself" (`remember` router + per-account `domains` + `predicateCatalog` + `thoughtLinks` + `reviewAt`):**
  - Solved the exact same live-store drift seen in `ai-brain` (one-off free-text topics, no domain separation, thoughts unlinked to entities, no review dates, invented predicates, assistants defaulting to prose thoughts).
  - **Live result:** Shifted live usage from ~95% prose dumps to **112 facts, 166 entities, 61 thoughts, 82 thought_links** (vs. `ai-brain`'s 23 facts / ~488 thoughts), and survived a deep-cuts audit as the owner's daily entry point.
  - **Key mechanics:** Haiku proposes 1–5 structured items; pure deterministic rules (`memoryRules.ts`) verify before committing through the existing writers; `reviewAt` (guessed stale-check date, sorts last via `dueLast`, no alerts) stays distinct from `validTo` (known end date); `thoughtLinks` connect thoughts to canonical entities; dry-run replay classifies existing rows safely.

### Deferred Until Clearly Needed
- **Sensitivity labels + log-sink-only scrubbing:** Worth adding if/when storing sensitive identifiers in `ai-brain`.
- **Entity profiles & duplicate merge (`get_profile`, `mergedInto`):** Pays off once `remember` grows the fact store past ~100.
- **Weekly sleep-time contradiction sweep:** Valuable only as a proposal queue (`insights` table, 1-click approve/dismiss) — never silent mutation.

### Anti-Patterns Avoided
- **Autonomous background passes that silently rewrite settled memories** (deleted in `kithmind`'s Oct 2026 rebuild because they reopened settled answers).
- **Convex → Postgres migration:** `kithmind` migrated for 176 tax/finance/document tables; its conversational recall stayed on the pre-W0 blend. Zero retrieval benefit for `ai-brain`.
- **Shared/family spaces, document ingestion, Plaid/Epic/tax/reminders:** Separate product category.

---

## 4. Recommended Implementation Sequence

1. **PR 1 — CI audit cleanup + save this research report.**
2. **PR 2 — Retrieval ranking, similarity floors, remove unconditional core slot, fix populated-brain zero-match abstention.**
3. **PR 3 — Contextual embeddings (`text-embedding-3-large` @ 1536d Matryoshka + structured header) + resumable backfill.**
4. **PR 4 — Stage-2 cross-encoder reranker (`voyage-rerank-2.5` with instruction steering & soft fallback) + committed Run 3 live eval.**
5. **PR 5 — Lean unified `remember` router + per-account extensible `domains`, `reviewAt` (`dueLast`), `thoughtLinks`, `predicateCatalog`, deterministic `memoryRules`, and dry-run migration over existing thoughts.**
