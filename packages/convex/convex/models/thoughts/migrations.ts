import { v } from "convex/values";

import { internal as _internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "../../_generated/server";
import { buildThoughtEmbeddingText, CURRENT_EMBEDDING_MODEL } from "./helpers";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const internal = _internal as any;

const DEFAULT_EMBED_BATCH_SIZE = 50;
const MAX_EMBED_BATCH_SIZE = 200;
const DEFAULT_MAX_BATCHES = 20;
const AUDIT_MAX_BATCHES = 1_000;

type StaleThoughtPage = {
  scanned: number;
  candidates: Array<{
    thoughtId: Id<"thoughts">;
    content: string;
    embeddingText: string;
  }>;
  isDone: boolean;
  cursor: string | null;
};

/**
 * Backfills `memoryStatus: "current"` onto memories written before the
 * temporal-memory change.
 *
 * Those rows have no `memoryStatus` at all, and read paths treat `undefined`
 * as current. That is why lifecycle filtering still runs after the read rather
 * than at an index: an index filter on `"current"` would silently drop every
 * legacy memory. Once every row carries an explicit status, the filter can
 * move to an index.
 *
 * Idempotent — only rows missing the field are touched, so re-running is a
 * no-op. Paginated so a large table cannot exceed a single mutation's limits.
 * Pass `dryRun` to count without writing.
 */
export const backfillMemoryStatus = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    batchSize: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
  },
  returns: v.object({
    scanned: v.number(),
    needingBackfill: v.number(),
    patched: v.number(),
    isDone: v.boolean(),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const batchSize = Math.min(Math.max(args.batchSize ?? 200, 1), 500);
    const dryRun = args.dryRun ?? false;

    const page = await ctx.db.query("thoughts").paginate({
      cursor: args.cursor ?? null,
      numItems: batchSize,
    });

    let needingBackfill = 0;
    let patched = 0;
    for (const memory of page.page) {
      if (memory.memoryStatus !== undefined) continue;
      needingBackfill += 1;
      if (!dryRun) {
        await ctx.db.patch(memory._id, { memoryStatus: "current" });
        patched += 1;
      }
    }

    return {
      scanned: page.page.length,
      needingBackfill,
      patched,
      isDone: page.isDone,
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});

/**
 * Read-only audit: how many memories still lack an explicit `memoryStatus`.
 * Run before and after the backfill; a completed migration reports zero.
 */
export const countMissingMemoryStatus = internalMutation({
  args: {
    cursor: v.optional(v.string()),
    batchSize: v.optional(v.number()),
  },
  returns: v.object({
    scanned: v.number(),
    missing: v.number(),
    isDone: v.boolean(),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const batchSize = Math.min(Math.max(args.batchSize ?? 500, 1), 1000);
    const page = await ctx.db.query("thoughts").paginate({
      cursor: args.cursor ?? null,
      numItems: batchSize,
    });

    return {
      scanned: page.page.length,
      missing: page.page.filter((m) => m.memoryStatus === undefined).length,
      isDone: page.isDone,
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});

/** One page of thoughts whose embedding predates `CURRENT_EMBEDDING_MODEL`. */
export const pageThoughtsNeedingEmbedding = internalQuery({
  args: {
    cursor: v.optional(v.string()),
    batchSize: v.optional(v.number()),
  },
  returns: v.object({
    scanned: v.number(),
    candidates: v.array(
      v.object({
        thoughtId: v.id("thoughts"),
        content: v.string(),
        embeddingText: v.string(),
      }),
    ),
    isDone: v.boolean(),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args): Promise<StaleThoughtPage> => {
    const batchSize = Math.min(
      Math.max(args.batchSize ?? DEFAULT_EMBED_BATCH_SIZE, 1),
      MAX_EMBED_BATCH_SIZE,
    );
    const page = await ctx.db.query("thoughts").paginate({
      cursor: args.cursor ?? null,
      numItems: batchSize,
    });
    return {
      scanned: page.page.length,
      candidates: page.page
        .filter((thought) => thought.embeddingModel !== CURRENT_EMBEDDING_MODEL)
        .map((thought) => ({
          thoughtId: thought._id,
          content: thought.content,
          embeddingText: buildThoughtEmbeddingText(
            thought.content,
            thought.metadata,
          ),
        })),
      isDone: page.isDone,
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});

/**
 * Resumable, idempotent backfill upgrading thought embeddings to contextualized
 * `text-embedding-3-large` @ 1536 dims (`CURRENT_EMBEDDING_MODEL`).
 *
 * Run against prod:
 *   pnpm --filter @repo/db exec convex run models/thoughts/migrations:backfillThoughtEmbeddings '{}' --prod
 * Audit before and after:
 *   pnpm --filter @repo/db exec convex run models/thoughts/migrations:countStaleThoughtEmbeddings '{}' --prod
 */
export const backfillThoughtEmbeddings = internalAction({
  args: {
    cursor: v.optional(v.string()),
    batchSize: v.optional(v.number()),
    maxBatches: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
  },
  returns: v.object({
    scanned: v.number(),
    needingBackfill: v.number(),
    patched: v.number(),
    failed: v.number(),
    isDone: v.boolean(),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const maxBatches = Math.max(args.maxBatches ?? DEFAULT_MAX_BATCHES, 1);
    const dryRun = args.dryRun ?? false;

    let cursor: string | null = args.cursor ?? null;
    let scanned = 0;
    let needingBackfill = 0;
    let patched = 0;
    let failed = 0;
    let isDone = false;

    for (let batch = 0; batch < maxBatches && !isDone; batch += 1) {
      const page: StaleThoughtPage = await ctx.runQuery(
        internal.models.thoughts.migrations.pageThoughtsNeedingEmbedding,
        { cursor: cursor ?? undefined, batchSize: args.batchSize },
      );
      scanned += page.scanned;
      needingBackfill += page.candidates.length;
      isDone = page.isDone;
      cursor = page.cursor;

      if (dryRun) continue;
      for (const candidate of page.candidates) {
        try {
          const embedding: number[] = await ctx.runAction(
            internal.models.thoughts.helpers.generateEmbedding,
            { text: candidate.embeddingText },
          );
          const applied: boolean = await ctx.runMutation(
            internal.models.thoughts.private.setEmbedding,
            {
              thoughtId: candidate.thoughtId,
              content: candidate.content,
              embedding,
              embeddingModel: CURRENT_EMBEDDING_MODEL,
            },
          );
          if (applied) patched += 1;
        } catch (error) {
          console.warn(
            `[thoughts] embedding backfill failed for ${candidate.thoughtId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          failed += 1;
        }
      }
    }

    return {
      scanned,
      needingBackfill,
      patched,
      failed,
      isDone,
      cursor: isDone ? null : cursor,
    };
  },
});

/** Read-only audit: how many thoughts still predate `CURRENT_EMBEDDING_MODEL`. */
export const countStaleThoughtEmbeddings = internalAction({
  args: {
    cursor: v.optional(v.string()),
    batchSize: v.optional(v.number()),
  },
  returns: v.object({
    scanned: v.number(),
    stale: v.number(),
    isDone: v.boolean(),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    let cursor: string | null = args.cursor ?? null;
    let scanned = 0;
    let stale = 0;
    let isDone = false;

    for (let batch = 0; batch < AUDIT_MAX_BATCHES && !isDone; batch += 1) {
      const page: StaleThoughtPage = await ctx.runQuery(
        internal.models.thoughts.migrations.pageThoughtsNeedingEmbedding,
        {
          cursor: cursor ?? undefined,
          batchSize: args.batchSize ?? MAX_EMBED_BATCH_SIZE,
        },
      );
      scanned += page.scanned;
      stale += page.candidates.length;
      isDone = page.isDone;
      cursor = page.cursor;
    }

    return { scanned, stale, isDone, cursor: isDone ? null : cursor };
  },
});
