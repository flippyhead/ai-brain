import { internalMutation, internalQuery } from "../../_generated/server";
import { v } from "convex/values";
import {
  _findById,
  _insertOne,
  _listByUser,
  _listCoreByUser,
  _setCoreStatus,
  _transitionMemory,
  memoryRetrievabilityFilter,
} from "./model";
import {
  memorySourceType,
  thoughtLifecycleFields,
  thoughtMetadata,
  thoughtType,
} from "./validators";
import { matchesDomainFilter, normalizeDomainFilter } from "../memory/domains";
import { isFactActive } from "../facts/model";
import { isMemoryActive } from "./memoryLifecycle";

export const getById = internalQuery({
  args: { id: v.id("thoughts") },
  returns: v.union(
    v.object({
      _id: v.id("thoughts"),
      _creationTime: v.number(),
      content: v.string(),
      embedding: v.array(v.float64()),
      embeddingModel: v.optional(v.string()),
      metadata: thoughtMetadata,
      userId: v.id("users"),
      updatedAt: v.optional(v.number()),
      ...thoughtLifecycleFields,
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    return await _findById(ctx, args.id);
  },
});

export const listByUser = internalQuery({
  args: {
    userId: v.id("users"),
    limit: v.optional(v.number()),
    includeHistorical: v.optional(v.boolean()),
  },
  returns: v.array(
    v.object({
      _id: v.id("thoughts"),
      _creationTime: v.number(),
      content: v.string(),
      embedding: v.array(v.float64()),
      embeddingModel: v.optional(v.string()),
      metadata: thoughtMetadata,
      userId: v.id("users"),
      updatedAt: v.optional(v.number()),
      ...thoughtLifecycleFields,
    }),
  ),
  handler: async (ctx, args) => {
    return await _listByUser(
      ctx,
      args.userId,
      args.limit ?? 20,
      args.includeHistorical,
    );
  },
});

export const listCoreByUser = internalQuery({
  args: {
    userId: v.id("users"),
    limit: v.optional(v.number()),
  },
  returns: v.array(
    v.object({
      _id: v.id("thoughts"),
      _creationTime: v.number(),
      content: v.string(),
      embedding: v.array(v.float64()),
      embeddingModel: v.optional(v.string()),
      metadata: thoughtMetadata,
      userId: v.id("users"),
      updatedAt: v.optional(v.number()),
      ...thoughtLifecycleFields,
    }),
  ),
  handler: async (ctx, args) => {
    return await _listCoreByUser(ctx, args.userId, args.limit);
  },
});

export const insertOne = internalMutation({
  args: {
    content: v.string(),
    embedding: v.array(v.float64()),
    embeddingModel: v.optional(v.string()),
    metadata: thoughtMetadata,
    userId: v.id("users"),
    validFrom: v.optional(v.number()),
    validTo: v.optional(v.number()),
    isCore: v.optional(v.boolean()),
    sourceType: v.optional(memorySourceType),
    sourceRef: v.optional(v.string()),
    observedAt: v.optional(v.number()),
    batchId: v.optional(v.string()),
    confidence: v.optional(v.number()),
    domains: v.optional(v.array(v.string())),
    reviewAt: v.optional(v.number()),
  },
  returns: v.id("thoughts"),
  handler: async (ctx, args) => {
    return await _insertOne(ctx, args);
  },
});

export const transitionMemory = internalMutation({
  args: {
    content: v.string(),
    embedding: v.array(v.float64()),
    embeddingModel: v.optional(v.string()),
    metadata: thoughtMetadata,
    userId: v.id("users"),
    previousIds: v.array(v.id("thoughts")),
    previousStatus: v.union(v.literal("superseded"), v.literal("retracted")),
    reason: v.string(),
    transitionedAt: v.number(),
    validFrom: v.optional(v.number()),
    validTo: v.optional(v.number()),
    isCore: v.optional(v.boolean()),
    sourceType: v.optional(memorySourceType),
    sourceRef: v.optional(v.string()),
    observedAt: v.optional(v.number()),
    batchId: v.optional(v.string()),
    confidence: v.optional(v.number()),
    domains: v.optional(v.array(v.string())),
    reviewAt: v.optional(v.number()),
  },
  returns: v.id("thoughts"),
  handler: async (ctx, args) => {
    return await _transitionMemory(
      ctx,
      {
        content: args.content,
        embedding: args.embedding,
        embeddingModel: args.embeddingModel,
        metadata: args.metadata,
        userId: args.userId,
        validFrom: args.validFrom,
        validTo: args.validTo,
        isCore: args.isCore,
        sourceType: args.sourceType,
        sourceRef: args.sourceRef,
        observedAt: args.observedAt,
        batchId: args.batchId,
        confidence: args.confidence,
        domains: args.domains,
        reviewAt: args.reviewAt,
      },
      args.previousIds,
      args.previousStatus,
      args.reason,
      args.transitionedAt,
    );
  },
});

/**
 * Replaces a thought's embedding only while its `content` still matches the
 * text that was embedded, preventing a backfill from overwriting a concurrent
 * edit with a stale vector.
 */
export const setEmbedding = internalMutation({
  args: {
    thoughtId: v.id("thoughts"),
    content: v.string(),
    embedding: v.array(v.float64()),
    embeddingModel: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const thought = await ctx.db.get(args.thoughtId);
    if (thought === null || thought.content !== args.content) return false;
    await ctx.db.patch(args.thoughtId, {
      embedding: args.embedding,
      embeddingModel: args.embeddingModel,
    });
    return true;
  },
});

export const setCoreStatus = internalMutation({
  args: {
    userId: v.id("users"),
    id: v.id("thoughts"),
    isCore: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await _setCoreStatus(ctx, args.userId, args.id, args.isCore);
    return null;
  },
});

export const searchByText = internalQuery({
  args: {
    userId: v.id("users"),
    query: v.string(),
    type: v.optional(thoughtType),
    limit: v.optional(v.number()),
    includeHistorical: v.optional(v.boolean()),
    activeAt: v.number(),
    domains: v.optional(v.array(v.string())),
  },
  returns: v.array(
    v.object({
      _id: v.id("thoughts"),
      _creationTime: v.number(),
      content: v.string(),
      metadata: thoughtMetadata,
      userId: v.id("users"),
      updatedAt: v.optional(v.number()),
      ...thoughtLifecycleFields,
    }),
  ),
  handler: async (ctx, args) => {
    const limit = args.limit ?? 50;
    const domainFilter = normalizeDomainFilter(args.domains);
    const takeLimit = domainFilter ? Math.min(limit * 4, 200) : limit;
    const results = await ctx.db
      .query("thoughts")
      .withSearchIndex("by_content", (q) => {
        const base = q.search("content", args.query).eq("userId", args.userId);
        return args.type ? base.eq("metadata.type", args.type) : base;
      })
      .filter((q) =>
        memoryRetrievabilityFilter(q, args.includeHistorical, args.activeAt),
      )
      .take(takeLimit);

    return results
      .filter((doc) => matchesDomainFilter(doc.domains, domainFilter))
      .slice(0, limit)
      .map(
        ({ embedding: _embedding, embeddingModel: _embeddingModel, ...rest }) =>
          rest,
      );
  },
});

export const getByIds = internalQuery({
  args: { ids: v.array(v.id("thoughts")) },
  returns: v.array(
    v.object({
      _id: v.id("thoughts"),
      _creationTime: v.number(),
      content: v.string(),
      metadata: thoughtMetadata,
      userId: v.id("users"),
      updatedAt: v.optional(v.number()),
      ...thoughtLifecycleFields,
    }),
  ),
  handler: async (ctx, args) => {
    const docs = await Promise.all(args.ids.map((id) => ctx.db.get(id)));
    return docs
      .filter((d): d is NonNullable<typeof d> => d !== null)
      .map(
        ({ embedding: _embedding, embeddingModel: _embeddingModel, ...rest }) =>
          rest,
      );
  },
});

export const listAroundTime = internalQuery({
  args: {
    userId: v.id("users"),
    aroundMs: v.number(),
    before: v.number(),
    after: v.number(),
    type: v.optional(thoughtType),
  },
  returns: v.array(
    v.object({
      _id: v.id("thoughts"),
      _creationTime: v.number(),
      content: v.string(),
      metadata: thoughtMetadata,
      userId: v.id("users"),
      updatedAt: v.optional(v.number()),
      ...thoughtLifecycleFields,
    }),
  ),
  handler: async (ctx, args) => {
    const type = args.type;

    // A timeline is a history view, so superseded memories belong in it. A
    // retracted memory does not: it was never true, and every other read path
    // withholds it regardless of `includeHistorical`. This query returns whole
    // documents, so without the filter a retraction would leave the content
    // readable here after being hidden everywhere else.
    //
    // The filter runs inside the query, ahead of `take`, so `take` counts only
    // rows that survive it. Taking the window first and filtering after would
    // spend slots on dropped rows and return a short timeline while visible
    // memories sat just past the cut. Two `.take()` calls in one execution are
    // fine; two `.paginate()` calls are not, which rules out paging here.

    // Strictly older than aroundMs, most recent first, collect `before`.
    // _creationTime is the implicit suffix of every Convex index, so the
    // bound can be pushed into the index builder directly.
    const earlierQuery = type
      ? ctx.db
          .query("thoughts")
          .withIndex("by_userId_and_type", (q) =>
            q
              .eq("userId", args.userId)
              .eq("metadata.type", type)
              .lt("_creationTime", args.aroundMs),
          )
          .order("desc")
      : ctx.db
          .query("thoughts")
          .withIndex("by_userId", (q) =>
            q.eq("userId", args.userId).lt("_creationTime", args.aroundMs),
          )
          .order("desc");

    // Strictly newer than aroundMs, oldest first, collect `after`.
    const laterQuery = type
      ? ctx.db
          .query("thoughts")
          .withIndex("by_userId_and_type", (q) =>
            q
              .eq("userId", args.userId)
              .eq("metadata.type", type)
              .gt("_creationTime", args.aroundMs),
          )
          .order("asc")
      : ctx.db
          .query("thoughts")
          .withIndex("by_userId", (q) =>
            q.eq("userId", args.userId).gt("_creationTime", args.aroundMs),
          )
          .order("asc");

    const earlier =
      args.before > 0
        ? await earlierQuery
            .filter((q) => q.neq(q.field("memoryStatus"), "retracted"))
            .take(args.before)
        : [];
    const later =
      args.after > 0
        ? await laterQuery
            .filter((q) => q.neq(q.field("memoryStatus"), "retracted"))
            .take(args.after)
        : [];

    const combined = [...earlier.reverse(), ...later];
    return combined.map(
      ({ embedding: _embedding, embeddingModel: _embeddingModel, ...rest }) =>
        rest,
    );
  },
});

const DEFAULT_STATS_PAGE_SIZE = 250;
const MAX_STATS_PAGE_SIZE = 400;

/**
 * Aggregates one bounded page of an account's thoughts for `getStats`.
 * Each thought carries a 1536-float embedding (~12.3 KB), so reading an entire
 * large brain in one query exceeds Convex's 16 MB read limit; paging keeps
 * every query invocation under ~5 MB regardless of brain size.
 */
export const pageThoughtStats = internalQuery({
  args: {
    userId: v.id("users"),
    activeAt: v.number(),
    cursor: v.optional(v.union(v.string(), v.null())),
    pageSize: v.optional(v.number()),
  },
  returns: v.object({
    totalThoughts: v.number(),
    historicalThoughts: v.number(),
    retractedThoughts: v.number(),
    byType: v.array(v.object({ key: v.string(), count: v.number() })),
    topics: v.array(v.object({ key: v.string(), count: v.number() })),
    people: v.array(v.object({ key: v.string(), count: v.number() })),
    earliest: v.optional(v.number()),
    latest: v.optional(v.number()),
    isDone: v.boolean(),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const numItems = Math.min(
      Math.max(Math.trunc(args.pageSize ?? DEFAULT_STATS_PAGE_SIZE), 1),
      MAX_STATS_PAGE_SIZE,
    );
    const page = await ctx.db
      .query("thoughts")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .paginate({ cursor: args.cursor ?? null, numItems });

    let totalThoughts = 0;
    let historicalThoughts = 0;
    let retractedThoughts = 0;
    let earliest: number | undefined;
    let latest: number | undefined;
    const typeCounts = new Map<string, number>();
    const topicCounts = new Map<string, number>();
    const peopleCounts = new Map<string, number>();

    for (const thought of page.page) {
      if (thought.memoryStatus === "superseded") historicalThoughts += 1;
      else if (thought.memoryStatus === "retracted") retractedThoughts += 1;

      if (!isMemoryActive(thought, args.activeAt)) continue;
      totalThoughts += 1;
      if (earliest === undefined || thought._creationTime < earliest) {
        earliest = thought._creationTime;
      }
      if (latest === undefined || thought._creationTime > latest) {
        latest = thought._creationTime;
      }
      typeCounts.set(
        thought.metadata.type,
        (typeCounts.get(thought.metadata.type) ?? 0) + 1,
      );
      for (const topic of thought.metadata.topics) {
        topicCounts.set(topic, (topicCounts.get(topic) ?? 0) + 1);
      }
      for (const person of thought.metadata.people) {
        peopleCounts.set(person, (peopleCounts.get(person) ?? 0) + 1);
      }
    }

    return {
      totalThoughts,
      historicalThoughts,
      retractedThoughts,
      byType: [...typeCounts.entries()].map(([key, count]) => ({ key, count })),
      topics: [...topicCounts.entries()].map(([key, count]) => ({
        key,
        count,
      })),
      people: [...peopleCounts.entries()].map(([key, count]) => ({
        key,
        count,
      })),
      earliest,
      latest,
      isDone: page.isDone,
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});

/**
 * Aggregates one bounded page of an account's facts for `getStats`.
 */
export const pageFactStats = internalQuery({
  args: {
    userId: v.id("users"),
    activeAt: v.number(),
    cursor: v.optional(v.union(v.string(), v.null())),
    pageSize: v.optional(v.number()),
  },
  returns: v.object({
    totalFacts: v.number(),
    historicalFacts: v.number(),
    retractedFacts: v.number(),
    isDone: v.boolean(),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const numItems = Math.min(
      Math.max(Math.trunc(args.pageSize ?? DEFAULT_STATS_PAGE_SIZE), 1),
      MAX_STATS_PAGE_SIZE,
    );
    const page = await ctx.db
      .query("facts")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .paginate({ cursor: args.cursor ?? null, numItems });

    let totalFacts = 0;
    let historicalFacts = 0;
    let retractedFacts = 0;
    for (const fact of page.page) {
      if (isFactActive(fact, args.activeAt)) totalFacts += 1;
      if (fact.status === "superseded") historicalFacts += 1;
      else if (fact.status === "retracted") retractedFacts += 1;
    }

    return {
      totalFacts,
      historicalFacts,
      retractedFacts,
      isDone: page.isDone,
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});
