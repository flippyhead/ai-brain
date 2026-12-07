import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { internal } from "../../_generated/api";
import schema from "../../schema";
import { modules } from "../../test.setup";
import {
  buildThoughtEmbeddingText,
  CURRENT_EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
  OPENAI_EMBEDDING_MODEL,
} from "./helpers";

function unitVector(slot: number): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[slot % EMBEDDING_DIMENSIONS] = 1;
  return vector;
}

describe("contextual embeddings and thought backfill", () => {
  const originalKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
  });

  test("buildThoughtEmbeddingText prepends type, summary, topics, and people cleanly", () => {
    const text = buildThoughtEmbeddingText(
      "Use Pinecone for forum semantic search instead of Neon pgvector.",
      {
        type: "decision",
        summary: "Forum search uses Pinecone",
        topics: ["copa.fyi", "search"],
        people: ["Peter"],
      },
    );

    expect(text).toBe(
      [
        "[decision] Forum search uses Pinecone",
        "Topics: copa.fyi, search",
        "People: Peter",
        "",
        "Use Pinecone for forum semantic search instead of Neon pgvector.",
      ].join("\n"),
    );

    const minimal = buildThoughtEmbeddingText("Short note", {
      type: "reference",
      summary: "   ",
      topics: [" ", ""],
      people: [],
    });
    expect(minimal).toBe("[reference]\n\nShort note");
  });

  test("generateEmbedding requests text-embedding-3-large at 1536 Matryoshka dimensions", async () => {
    const t = convexTest(schema, modules);
    const payloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { body?: string }) => {
        payloads.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
        return new Response(
          JSON.stringify({ data: [{ embedding: unitVector(3) }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const embedding = await t.action(
      internal.models.thoughts.helpers.generateEmbedding,
      { text: "hello world" },
    );

    expect(embedding).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(payloads).toEqual([
      {
        model: OPENAI_EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
        input: "hello world",
      },
    ]);
  });

  test("backfillThoughtEmbeddings upgrades legacy thoughts with contextual text and is idempotent", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));

    const [legacyId, currentId] = await t.run(async (ctx) => [
      await ctx.db.insert("thoughts", {
        userId,
        content: "We moved search indexing to Pinecone.",
        embedding: unitVector(1),
        metadata: {
          type: "decision",
          summary: "Search indexing on Pinecone",
          topics: ["search", "copa.fyi"],
          people: ["Peter"],
          actionItems: [],
        },
        memoryStatus: "current",
      }),
      await ctx.db.insert("thoughts", {
        userId,
        content: "Already upgraded memory.",
        embedding: unitVector(2),
        embeddingModel: CURRENT_EMBEDDING_MODEL,
        metadata: {
          type: "reference",
          summary: "Already upgraded",
          topics: [],
          people: [],
          actionItems: [],
        },
        memoryStatus: "current",
      }),
    ]);

    const embeddedInputs: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? "{}") as { input: string };
        embeddedInputs.push(body.input);
        return new Response(
          JSON.stringify({ data: [{ embedding: unitVector(9) }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const beforeAudit = await t.action(
      internal.models.thoughts.migrations.countStaleThoughtEmbeddings,
      {},
    );
    expect(beforeAudit).toMatchObject({ scanned: 2, stale: 1, isDone: true });

    const dry = await t.action(
      internal.models.thoughts.migrations.backfillThoughtEmbeddings,
      { dryRun: true },
    );
    expect(dry).toMatchObject({
      scanned: 2,
      needingBackfill: 1,
      patched: 0,
      failed: 0,
      isDone: true,
    });
    expect(embeddedInputs).toHaveLength(0);

    const applied = await t.action(
      internal.models.thoughts.migrations.backfillThoughtEmbeddings,
      {},
    );
    expect(applied).toMatchObject({
      scanned: 2,
      needingBackfill: 1,
      patched: 1,
      failed: 0,
      isDone: true,
    });
    expect(embeddedInputs).toEqual([
      [
        "[decision] Search indexing on Pinecone",
        "Topics: search, copa.fyi",
        "People: Peter",
        "",
        "We moved search indexing to Pinecone.",
      ].join("\n"),
    ]);

    const [updatedLegacy, untouchedCurrent] = await t.run(async (ctx) => [
      await ctx.db.get(legacyId),
      await ctx.db.get(currentId),
    ]);
    expect(updatedLegacy?.embeddingModel).toBe(CURRENT_EMBEDDING_MODEL);
    expect(updatedLegacy?.embedding).toEqual(unitVector(9));
    expect(untouchedCurrent?.embedding).toEqual(unitVector(2));

    const afterAudit = await t.action(
      internal.models.thoughts.migrations.countStaleThoughtEmbeddings,
      {},
    );
    expect(afterAudit).toMatchObject({ scanned: 2, stale: 0, isDone: true });
  });
});
