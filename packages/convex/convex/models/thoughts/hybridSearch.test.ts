import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api, internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import schema from "../../schema";
import { modules } from "../../test.setup";

const issuer = "https://brain.example.test";
const DIMENSIONS = 1536;

/**
 * Controlled vector fixture where cosine similarity is exact and predictable:
 * - "hosting" / "deployment" / "runmodel" align on dim 0 (score 1.0)
 * - "noise" dims put partial matches at ~0.35 cosine similarity against dim 0
 * - "unrelated" sits orthogonally on dim 1 (score 0.0 against dim 0)
 */
function unitVector(weights: Array<[number, number]>): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  let normSq = 0;
  for (const [index, weight] of weights) {
    vector[index] = weight;
    normSq += weight * weight;
  }
  const norm = Math.sqrt(normSq) || 1;
  for (const [index] of weights) {
    vector[index] = (vector[index] ?? 0) / norm;
  }
  return vector;
}

describe("hybrid thought search ranking and similarity floors", () => {
  const originalIssuer = process.env.MCP_JWT_ISSUER;
  const originalKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    process.env.MCP_JWT_ISSUER = issuer;
    process.env.OPENAI_API_KEY = "test-key";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalIssuer === undefined) delete process.env.MCP_JWT_ISSUER;
    else process.env.MCP_JWT_ISSUER = originalIssuer;
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
  });

  async function seedThought(
    t: ReturnType<typeof convexTest>,
    userId: Id<"users">,
    content: string,
    embedding: number[],
  ): Promise<Id<"thoughts">> {
    return await t.run((ctx) =>
      ctx.db.insert("thoughts", {
        userId,
        content,
        embedding,
        metadata: {
          type: "reference",
          topics: [],
          people: [],
          actionItems: [],
          summary: content.slice(0, 80),
        },
        memoryStatus: "current",
      }),
    );
  }

  function stubQueryEmbedding(vector: number[]): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ embedding: vector }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
  }

  test("drops low-similarity thoughts below the cosine floor when keywords do not match", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));

    // Cosine similarity with query dim 0 is 0.15 (< 0.30 floor) and shares no words.
    await seedThought(
      t,
      userId,
      "Personal budget notes for vacation groceries",
      unitVector([
        [0, 0.15],
        [1, 0.9887],
      ]),
    );

    stubQueryEmbedding(unitVector([[0, 1]]));
    const hits = await t.action(internal.models.thoughts.actions.hybridSearch, {
      userId,
      query: "copa.fyi production hosting decision",
      limit: 5,
    });

    expect(hits).toEqual([]);
  });

  test("keeps a #1 pure semantic paraphrase ahead of lukewarm keyword+vector tail hits", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));

    // The exact answer phrased in different words (zero literal overlap with
    // "monthly hosting spend", exact cosine similarity 1.0 on dim 0).
    const paraphraseId = await seedThought(
      t,
      userId,
      "copa.fyi runs on Vercel Pro plus Neon launch tier",
      unitVector([[0, 1]]),
    );

    // Seed 25 mediocre notes that share the common query word "monthly" so
    // they land in textHits, while sitting far down the vector ranking (~0.32).
    for (let i = 0; i < 25; i++) {
      await seedThought(
        t,
        userId,
        `Unrelated monthly note number ${i} about errands`,
        unitVector([
          [0, 0.32 + i * 0.001],
          [2 + i, 0.94],
        ]),
      );
    }

    stubQueryEmbedding(unitVector([[0, 1]]));
    const hits = await t.action(internal.models.thoughts.actions.hybridSearch, {
      userId,
      query: "monthly hosting spend",
      limit: 5,
    });

    // Under the old uncapped K=60 RRF, tail dual-list matches crowded out
    // pure rank-1 paraphrases; with K=15 and capped/floored vectors, the
    // paraphrase stays in the top results.
    expect(hits.map((h) => h._id)).toContain(paraphraseId);
    expect(hits.findIndex((h) => h._id === paraphraseId)).toBeLessThan(3);
  });

  test("hasAnyMemory distinguishes an empty brain from a populated one", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer, subject: userId });

    expect(
      await owner.query(api.models.thoughts.mcpQueries.hasAnyMemory, {}),
    ).toBe(false);

    await seedThought(
      t,
      userId,
      "Initial decision stored",
      unitVector([[0, 1]]),
    );

    expect(
      await owner.query(api.models.thoughts.mcpQueries.hasAnyMemory, {}),
    ).toBe(true);
  });
});
