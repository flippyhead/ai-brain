import { describe, expect, test } from "vitest";

import {
  blendRecallContext,
  coreLimitFor,
  exactLimitFor,
  selectRerankedRecall,
} from "./recallBlend";

const fact = (id: string) => ({ id });
const thought = (id: string) => ({ _id: id });

/** Counts are exact, core, relevant facts, relevant thoughts. */
function blend(limit: number, counts: [number, number, number, number]) {
  const [ef, cf, rf, rt] = counts;
  return blendRecallContext({
    exactFacts: Array.from({ length: ef }, (_, i) => fact(`ef${i}`)),
    coreFacts: Array.from({ length: cf }, (_, i) => fact(`cf${i}`)),
    relevantFacts: Array.from({ length: rf }, (_, i) => fact(`rf${i}`)),
    relevantThoughts: Array.from({ length: rt }, (_, i) => thought(`rt${i}`)),
    limit,
    factId: (f) => f.id,
  });
}

const size = (result: ReturnType<typeof blend>) =>
  result.exactFacts.length +
  result.coreFacts.length +
  result.relevanceFacts.length +
  result.relevanceThoughts.length;

describe("core slots", () => {
  test("core takes zero unconditional slots at every limit", () => {
    // Both core facts and core memories are relevance-gated in recall_context;
    // standing identity is served via list_core_memories / session-start hook.
    for (const limit of [1, 2, 3, 4, 5, 8, 10]) {
      expect(coreLimitFor(limit)).toBe(0);
    }
    expect(blend(8, [0, 5, 0, 0]).coreFacts).toEqual([]);
    expect(blend(5, [0, 5, 0, 5]).coreFacts).toEqual([]);
  });

  test("a core narrative memory only appears when it matched the question", () => {
    const result = blend(5, [0, 1, 0, 3]);
    expect(result.coreFacts).toEqual([]);
    expect(result.relevanceThoughts.map((t) => t._id)).toEqual([
      "rt0",
      "rt1",
      "rt2",
    ]);
    expect(Object.keys(result).sort()).toEqual([
      "coreFacts",
      "exactFacts",
      "relevanceFacts",
      "relevanceThoughts",
    ]);
  });
});

describe("exact slots", () => {
  test("exact takes at most half of the window", () => {
    expect(exactLimitFor(1)).toBe(0);
    expect(exactLimitFor(2)).toBe(1);
    expect(exactLimitFor(3)).toBe(1);
    expect(exactLimitFor(5)).toBe(2);
    expect(exactLimitFor(8)).toBe(4);
    expect(exactLimitFor(10)).toBe(5);
    for (const limit of [1, 2, 3, 5, 8, 10]) {
      expect(exactLimitFor(limit) * 2).toBeLessThanOrEqual(limit);
    }
  });

  test("a window of one has no exact slot; a window of two splits", () => {
    expect(blend(1, [3, 0, 0, 3]).exactFacts).toHaveLength(0);
    const two = blend(2, [3, 0, 0, 3]);
    expect(two.exactFacts).toHaveLength(1);
    expect(two.relevanceThoughts).toHaveLength(1);
  });

  test.each([
    // limit, exact, core, relevance
    [3, 1, 0, 2],
    [5, 2, 0, 3],
    [8, 4, 0, 4],
  ])(
    "at limit %i exact gets %i, core %i, relevance %i when every tier is full",
    (limit, exact, core, relevance) => {
      const result = blend(limit, [9, 9, 9, 9]);
      expect(result.exactFacts).toHaveLength(exact);
      expect(result.coreFacts).toHaveLength(core);
      expect(
        result.relevanceFacts.length + result.relevanceThoughts.length,
      ).toBe(relevance);
    },
  );

  test("at limit 10 relevance keeps at least half the window", () => {
    const result = blend(10, [9, 9, 9, 9]);
    expect(result.coreFacts).toHaveLength(0);
    expect(result.exactFacts).toHaveLength(5);
    expect(
      result.relevanceFacts.length + result.relevanceThoughts.length,
    ).toBeGreaterThanOrEqual(5);
  });

  test("leaves its slots to relevance when the query names nothing", () => {
    const result = blend(5, [0, 1, 5, 5]);
    expect(result.exactFacts).toHaveLength(0);
    expect(result.coreFacts).toHaveLength(0);
    expect(result.relevanceFacts.map((f) => f.id)).toEqual(["rf0"]);
    expect(result.relevanceThoughts).toHaveLength(4);
  });

  test("leaves unused exact slots to relevance", () => {
    const result = blend(5, [1, 1, 5, 5]);
    expect(result.exactFacts).toHaveLength(1);
    expect(result.coreFacts).toHaveLength(0);
    expect(result.relevanceFacts.length + result.relevanceThoughts.length).toBe(
      4,
    );
  });

  test("never repeats an exact fact in the relevance slots", () => {
    const named = fact("named");
    const result = blendRecallContext({
      exactFacts: [named],
      coreFacts: [],
      relevantFacts: [named, fact("ranked")],
      relevantThoughts: [thought("rt0")],
      limit: 5,
      factId: (f) => f.id,
    });
    expect(result.exactFacts.map((f) => f.id)).toEqual(["named"]);
    expect(result.relevanceFacts.map((f) => f.id)).toEqual(["ranked"]);
  });
});

describe("relevance slots", () => {
  test("facts fill at most a third when thoughts also matched", () => {
    // Default limit: zero core, five relevance, of which at most one is a fact.
    const result = blend(5, [0, 1, 5, 5]);
    expect(result.coreFacts).toHaveLength(0);
    expect(result.relevanceFacts.map((f) => f.id)).toEqual(["rf0"]);
    expect(result.relevanceThoughts).toHaveLength(4);
  });

  test("gives facts no guaranteed slot in a window too small to share", () => {
    // Limit 2: two relevance slots — both go to thoughts when thoughts matched.
    const result = blend(2, [0, 1, 3, 3]);
    expect(result.relevanceFacts).toHaveLength(0);
    expect(result.relevanceThoughts).toHaveLength(2);
  });

  test("lets facts take the whole relevance budget when no thoughts match", () => {
    const result = blend(4, [0, 0, 9, 0]);
    expect(result.relevanceFacts).toHaveLength(4);
    expect(result.relevanceThoughts).toHaveLength(0);
  });

  test("lets facts fill the slots thoughts leave empty", () => {
    const result = blend(5, [0, 0, 9, 2]);
    expect(result.relevanceThoughts).toHaveLength(2);
    expect(result.relevanceFacts).toHaveLength(3);
  });

  test("never exceeds the requested limit", () => {
    for (const limit of [1, 2, 3, 5, 8, 10]) {
      for (const exact of [0, 1, 4]) {
        expect(size(blend(limit, [exact, 4, 4, 4]))).toBeLessThanOrEqual(limit);
      }
    }
  });

  test("fills the requested limit when the stores can", () => {
    for (const limit of [1, 2, 3, 5, 8, 10]) {
      for (const exact of [0, 1, 4]) {
        expect(size(blend(limit, [exact, 4, 9, 9]))).toBe(limit);
      }
    }
  });
});

describe("selectRerankedRecall", () => {
  test("pins exact hits first and preserves joint cross-encoder order across facts and thoughts", () => {
    const result = selectRerankedRecall({
      exactFacts: [fact("ef0")],
      relevantFacts: [fact("rf0"), fact("rf1")],
      relevantThoughts: [thought("rt0"), thought("rt1")],
      reranked: [
        { id: "rt1", kind: "thought", score: 0.92 },
        { id: "rf0", kind: "fact", score: 0.74 },
        { id: "rt0", kind: "thought", score: 0.61 },
        { id: "rf1", kind: "fact", score: 0.45 },
      ],
      limit: 4,
      factId: (f) => f.id,
      thoughtId: (t) => t._id,
    });

    expect(result.exactFacts.map((f) => f.id)).toEqual(["ef0"]);
    expect(result.coreFacts).toEqual([]);
    expect(
      result.orderedRelevance.map((entry) => ({
        kind: entry.kind,
        id: entry.kind === "fact" ? entry.item.id : entry.item._id,
        score: entry.score,
      })),
    ).toEqual([
      { kind: "thought", id: "rt1", score: 0.92 },
      { kind: "fact", id: "rf0", score: 0.74 },
      { kind: "thought", id: "rt0", score: 0.61 },
    ]);
    expect(result.relevanceFacts.map((f) => f.id)).toEqual(["rf0"]);
    expect(result.relevanceThoughts.map((t) => t._id)).toEqual(["rt1", "rt0"]);
  });

  test("never repeats an exact fact or unknown id and respects empty abstention", () => {
    const named = fact("named");
    const deduped = selectRerankedRecall({
      exactFacts: [named],
      relevantFacts: [named, fact("rf0")],
      relevantThoughts: [thought("rt0")],
      reranked: [
        { id: "named", kind: "fact", score: 0.99 },
        { id: "unknown-id", kind: "thought", score: 0.88 },
        { id: "rt0", kind: "thought", score: 0.77 },
        { id: "rf0", kind: "fact", score: 0.55 },
      ],
      limit: 3,
      factId: (f) => f.id,
      thoughtId: (t) => t._id,
    });

    expect(deduped.exactFacts.map((f) => f.id)).toEqual(["named"]);
    expect(
      deduped.orderedRelevance.map((entry) =>
        entry.kind === "fact" ? entry.item.id : entry.item._id,
      ),
    ).toEqual(["rt0", "rf0"]);

    const abstained = selectRerankedRecall({
      exactFacts: [],
      relevantFacts: [fact("rf0")],
      relevantThoughts: [thought("rt0")],
      reranked: [],
      limit: 5,
      factId: (f) => f.id,
      thoughtId: (t) => t._id,
    });
    expect(abstained.exactFacts).toEqual([]);
    expect(abstained.orderedRelevance).toEqual([]);
    expect(abstained.relevanceFacts).toEqual([]);
    expect(abstained.relevanceThoughts).toEqual([]);
  });
});
