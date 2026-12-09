/**
 * The single blend policy behind `recall_context`.
 *
 * Two callers depend on it: the MCP tool that serves clients, and the
 * evaluation harness that scores what clients receive. Keeping one copy is the
 * point — a harness that orders results differently from the tool measures a
 * window nobody sees, and would miss exactly the leaks and disagreements it
 * exists to catch.
 *
 * Order is significant. Scoring is top-k, so the sequence returned here is the
 * sequence that gets evaluated. Tiers arrive in this order: exact (facts
 * about an entity the query names), core (facts flagged as identity-grade),
 * then relevance (ranked facts, then ranked memories).
 */

/**
 * Exact hits carry more than a plain fact (the entity the query named), so
 * they get their own type parameter; it must still be a fact so one `factId`
 * serves every tier's dedup.
 */
export type RecallBlendInput<Fact, Thought, Exact extends Fact = Fact> = {
  /** Current facts about entities the query names, best match first. */
  exactFacts: readonly Exact[];
  coreFacts: readonly Fact[];
  relevantFacts: readonly Fact[];
  relevantThoughts: readonly Thought[];
  limit: number;
  factId: (fact: Fact) => string;
};

export type RecallBlend<Fact, Thought, Exact extends Fact = Fact> = {
  exactFacts: Exact[];
  coreFacts: Fact[];
  relevanceFacts: Fact[];
  relevanceThoughts: Thought[];
};

/**
 * Shared hybrid-retrieval ranking constants.
 *
 * Facts and thoughts fuse vector and keyword ranks with the same `HYBRID_RRF_K`
 * so their scores remain comparable. A smaller K (15 instead of the textbook
 * 60) keeps rank-1 pure semantic paraphrases ahead of lukewarm tail matches
 * that happen to overlap a common keyword in the text index, while strong
 * dual-list matches still win.
 *
 * Cosine similarity floors prevent low-similarity vector tail hits from
 * entering RRF at all — especially important on small stores where `top-K`
 * vector search otherwise returns every stored fact regardless of relevance.
 */
export const HYBRID_RRF_K = 15;
/**
 * Weight for the keyword leg in score-aware hybrid fusion.
 *
 * The vector leg contributes `cosineScore / (K + rank)`, while Convex text
 * search exposes rank without a normalized BM25 score and contributes
 * `HYBRID_TEXT_RRF_WEIGHT / (K + rank)`. Weighting vector hits by cosine
 * similarity stops lukewarm tail hits (~0.32) that overlap one common word
 * from outscoring a strong pure semantic paraphrase (0.60–1.0), while true
 * hybrid matches still win and exact-token keyword hits still surface.
 */
export const HYBRID_TEXT_RRF_WEIGHT = 0.35;
export const THOUGHT_VECTOR_MIN_SCORE = 0.3;
export const FACT_VECTOR_MIN_SCORE = 0.4;

/**
 * Core slots available unconditionally at a given result limit: zero.
 *
 * Both core memories and core facts are relevance-gated in `recall_context`:
 * standing core identity is delivered via `list_core_memories` and the
 * session-start hook rather than spending a slot on every recall call
 * regardless of subject (docs/comparisons/gbrain-bakeoff.md, run 2). A core
 * fact still surfaces whenever the query names its entity (`exact`) or matches
 * it semantically/lexically (`relevance`).
 */
export function coreLimitFor(_limit: number): number {
  return 0;
}

/**
 * Exact slots available at a given result limit: facts about an entity the
 * query names by exact name or alias.
 *
 * A named entity is the strongest signal a query carries about what it
 * wants, so its facts go ahead of everything ranked. But a query can name an
 * entity and still be about something only the ranking can find, so exact
 * shares the budget with relevance rather than owning it: at most half of
 * the slots left after core, rounded down, so relevance always keeps at
 * least the other half (`exactLimitFor(5) === 2`, `exactLimitFor(8) === 4`).
 */
export function exactLimitFor(limit: number): number {
  return Math.floor(Math.max(0, limit - coreLimitFor(limit)) / 2);
}

/**
 * Relevance slots facts may fill when thoughts also matched: at most a third,
 * rounded down, so one fact at the default limit.
 *
 * This is a cap, not a floor. The former guarantee that facts get at least
 * half the relevance slots is deliberately absent until W1 (fact embeddings)
 * lands: fact search is keyword-only and cannot rank semantically, so on any
 * question the keyword index cannot serve, a guaranteed fact slot is a
 * guaranteed junk slot. One slot keeps exact fact recall on the questions the
 * index can serve — the top keyword hit is the rank worth trusting — and
 * bounds the cost on the questions it cannot.
 */
function factRelevanceCap(relevanceLimit: number): number {
  return Math.floor(relevanceLimit / 3);
}

export function blendRecallContext<Fact, Thought, Exact extends Fact = Fact>({
  exactFacts,
  coreFacts,
  relevantFacts,
  relevantThoughts,
  limit,
  factId,
}: RecallBlendInput<Fact, Thought, Exact>): RecallBlend<Fact, Thought, Exact> {
  const selectedExactFacts = exactFacts.slice(0, exactLimitFor(limit));
  const takenIds = new Set(selectedExactFacts.map(factId));

  // A core fact the query named is served once, as exact, and core moves on
  // to the next core fact.
  const selectedCoreFacts = coreFacts
    .filter((fact) => !takenIds.has(factId(fact)))
    .slice(0, coreLimitFor(limit));
  for (const fact of selectedCoreFacts) takenIds.add(factId(fact));

  const relevanceLimit = Math.max(
    0,
    limit - selectedExactFacts.length - selectedCoreFacts.length,
  );
  // Thoughts that did not match leave their slots to facts, so an account
  // whose only matches are facts still fills the window.
  const factRelevanceLimit = Math.min(
    relevanceLimit,
    Math.max(
      factRelevanceCap(relevanceLimit),
      relevanceLimit - relevantThoughts.length,
    ),
  );

  const relevanceFacts = relevantFacts
    .filter((fact) => !takenIds.has(factId(fact)))
    .slice(0, factRelevanceLimit);
  const relevanceThoughts = relevantThoughts.slice(
    0,
    Math.max(0, relevanceLimit - relevanceFacts.length),
  );

  return {
    exactFacts: selectedExactFacts,
    coreFacts: selectedCoreFacts,
    relevanceFacts,
    relevanceThoughts,
  };
}

export type OrderedRelevanceItem<Fact, Thought> =
  | { kind: "fact"; item: Fact; score: number }
  | { kind: "thought"; item: Thought; score: number };

export type RerankedRecallSelection<Fact, Thought, Exact extends Fact = Fact> =
  RecallBlend<Fact, Thought, Exact> & {
    /**
     * Relevance hits in the cross-encoder's joint order across facts and
     * thoughts, so a stronger thought outranks a weaker fact and vice versa.
     */
    orderedRelevance: Array<OrderedRelevanceItem<Fact, Thought>>;
  };

/**
 * Assembles the recall window from exact entity hits plus Stage-2 reranked
 * relevance items. Exact hits stay pinned ahead of ranked items; remaining
 * slots follow the cross-encoder's joint score order without repeating any
 * exact fact.
 */
export function selectRerankedRecall<Fact, Thought, Exact extends Fact = Fact>({
  exactFacts,
  relevantFacts,
  relevantThoughts,
  reranked,
  limit,
  factId,
  thoughtId,
}: {
  exactFacts: readonly Exact[];
  relevantFacts: readonly Fact[];
  relevantThoughts: readonly Thought[];
  reranked: ReadonlyArray<{
    id: string;
    kind: "fact" | "thought";
    score: number;
  }>;
  limit: number;
  factId: (fact: Fact) => string;
  thoughtId: (thought: Thought) => string;
}): RerankedRecallSelection<Fact, Thought, Exact> {
  const selectedExactFacts = exactFacts.slice(0, exactLimitFor(limit));
  const takenFactIds = new Set(selectedExactFacts.map(factId));
  const takenThoughtIds = new Set<string>();

  const factById = new Map<string, Fact>();
  for (const fact of relevantFacts) factById.set(factId(fact), fact);
  const thoughtById = new Map<string, Thought>();
  for (const thought of relevantThoughts)
    thoughtById.set(thoughtId(thought), thought);

  const remainingSlots = Math.max(0, limit - selectedExactFacts.length);
  const relevanceFacts: Fact[] = [];
  const relevanceThoughts: Thought[] = [];
  const orderedRelevance: Array<OrderedRelevanceItem<Fact, Thought>> = [];

  for (const hit of reranked) {
    if (orderedRelevance.length >= remainingSlots) break;
    if (hit.kind === "fact") {
      if (takenFactIds.has(hit.id)) continue;
      const fact = factById.get(hit.id);
      if (!fact) continue;
      takenFactIds.add(hit.id);
      relevanceFacts.push(fact);
      orderedRelevance.push({ kind: "fact", item: fact, score: hit.score });
    } else {
      if (takenThoughtIds.has(hit.id)) continue;
      const thought = thoughtById.get(hit.id);
      if (!thought) continue;
      takenThoughtIds.add(hit.id);
      relevanceThoughts.push(thought);
      orderedRelevance.push({
        kind: "thought",
        item: thought,
        score: hit.score,
      });
    }
  }

  return {
    exactFacts: selectedExactFacts,
    coreFacts: [],
    relevanceFacts,
    relevanceThoughts,
    orderedRelevance,
  };
}
