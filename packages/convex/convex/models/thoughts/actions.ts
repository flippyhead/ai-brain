import { internalAction, type ActionCtx } from "../../_generated/server";
import { internal as _internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { v, type Infer } from "convex/values";
import { SIMILARITY_THRESHOLD, MAX_CANDIDATES } from "./classify";
import {
  fallbackThoughtMetadata,
  normalizeCaptureContent,
  preflightNarrativeAdmission,
  type ThoughtAnalysis,
} from "./memoryAnalysis";
import {
  buildThoughtEmbeddingText,
  CURRENT_EMBEDDING_MODEL,
} from "./helpers";
import {
  assertValidMemoryValidity,
  isCurrentMemory,
  isMemoryRetrievable,
  type MemoryStatus,
} from "./memoryLifecycle";
import { memoryStatus, thoughtMetadata, thoughtType } from "./validators";
import { memorySourceType } from "./validators";
import {
  HYBRID_RRF_K,
  HYBRID_TEXT_RRF_WEIGHT,
  THOUGHT_VECTOR_MIN_SCORE,
} from "../recallBlend";
import { matchesDomainFilter, normalizeDomainFilter } from "../memory/domains";
import { sortDueLast } from "../memory/memoryRules";

// Break circular type inference — actions.ts exports are part of `internal`'s type,
// so referencing `internal` here creates a cycle. Runtime behavior is unchanged.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const internal = _internal as any;

export const captureThought = internalAction({
  args: {
    userId: v.id("users"),
    content: v.string(),
    validFrom: v.optional(v.number()),
    validTo: v.optional(v.number()),
    isCore: v.optional(v.boolean()),
    sourceType: v.optional(memorySourceType),
    sourceRef: v.optional(v.string()),
    observedAt: v.optional(v.number()),
    batchId: v.optional(v.string()),
    domains: v.optional(v.array(v.string())),
    reviewAt: v.optional(v.number()),
    /**
     * Set by `remember` when structured storage could not hold the statement.
     * There is nowhere left to send it, so ASK stores it unless the statement
     * contradicts a stored fact. SKIP, and a check that is down, still decline
     * it: no other check can spot a secret or a passing remark in plain prose.
     */
    fallback: v.optional(v.boolean()),
  },
  returns: v.object({
    thoughtId: v.optional(v.id("thoughts")),
    metadata: thoughtMetadata,
    disposition: v.union(
      v.literal("stored"),
      v.literal("duplicate"),
      v.literal("superseded"),
      v.literal("corrected"),
      v.literal("needs_confirmation"),
      v.literal("skipped"),
    ),
    operationSummary: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    assertValidMemoryValidity(args);
    if (
      (args.observedAt !== undefined && !Number.isFinite(args.observedAt)) ||
      (args.sourceRef !== undefined &&
        (!args.sourceRef.trim() || args.sourceRef.length > 500)) ||
      (args.batchId !== undefined &&
        (!args.batchId.trim() || args.batchId.length > 160))
    ) {
      throw new Error("Invalid memory provenance");
    }
    const content = normalizeCaptureContent(args.content);

    // A client connected before `sourceType` existed cannot supply it, and its
    // cached tool schema only refreshes on reconnect. Rejecting the call breaks
    // capture outright for that client, while defaulting to `user_stated` would
    // label ungrounded content as something the user said — the exact laundering
    // this field prevents. Treat absence as ungrounded and ask instead.
    if (args.sourceType === undefined) {
      console.warn(
        `[capture] ungrounded capture rejected (${content.length} chars); content is not persisted anywhere`,
      );
      return {
        metadata: fallbackThoughtMetadata(content),
        disposition: "needs_confirmation" as const,
        operationSummary:
          "Memory was not stored because its grounding is unknown. Resend with sourceType once the user has stated or confirmed it",
      };
    }
    const sourceType = args.sourceType;

    const preflight = preflightNarrativeAdmission(content);
    if (preflight) {
      return {
        metadata: fallbackThoughtMetadata(content),
        disposition:
          preflight.action === "ASK"
            ? ("needs_confirmation" as const)
            : ("skipped" as const),
        operationSummary:
          preflight.action === "ASK"
            ? `Memory was not stored: ${preflight.reason}`
            : `Memory was skipped: ${preflight.reason}`,
      };
    }
    const embedding = await ctx.runAction(
      internal.models.thoughts.helpers.generateEmbedding,
      { text: content },
    );

    const similarResults = await ctx.vectorSearch("thoughts", "by_embedding", {
      vector: embedding,
      limit: 256,
      filter: (q) => q.eq("userId", args.userId),
    });

    const candidates = similarResults
      .filter((r) => r._score >= SIMILARITY_THRESHOLD)
      .slice(0, MAX_CANDIDATES * 5);

    // One batched read rather than a query per candidate. The vector search is
    // already scoped to this account; the ownership check below is defence in
    // depth against an index that outlives a reassignment.
    const candidateDocs: Array<{
      _id: Id<"thoughts">;
      _creationTime: number;
      content: string;
      metadata: Infer<typeof thoughtMetadata>;
      userId: string;
      memoryStatus?: MemoryStatus;
      validFrom?: number;
      validTo?: number;
    }> = await ctx.runQuery(internal.models.thoughts.private.getByIds, {
      ids: candidates.map((r) => r._id),
    });
    const candidateById = new Map(
      candidateDocs.map((doc) => [doc._id as string, doc]),
    );

    // Preserve vector-search ranking; `getByIds` does not guarantee order.
    const validCandidates = candidates
      .map((r) => candidateById.get(r._id as string))
      .filter(
        (doc): doc is NonNullable<typeof doc> =>
          doc !== undefined &&
          doc.userId === args.userId &&
          isCurrentMemory(doc.memoryStatus),
      )
      .slice(0, MAX_CANDIDATES)
      .map((doc) => ({
        _id: doc._id as string,
        content: doc.content,
        metadata: {
          type: doc.metadata.type,
          topics: doc.metadata.topics,
          people: doc.metadata.people,
          summary: doc.metadata.summary,
        },
        createdAt: doc._creationTime,
        validFrom: doc.validFrom,
        validTo: doc.validTo,
      }));

    // Structured storage owns the predicates it records, so the gate has to see
    // covering facts before it can decide this content is new.
    const coveringFacts: Array<{ id: string; statement: string }> =
      await ctx.runQuery(internal.models.facts.private.searchCoveringFacts, {
        userId: args.userId,
        query: content,
      });

    let analysis: ThoughtAnalysis | null = null;
    try {
      analysis = await ctx.runAction(
        internal.models.thoughts.classify.analyzeThought,
        {
          newContent: content,
          sourceType,
          newValidFrom: args.validFrom,
          newValidTo: args.validTo,
          candidates: validCandidates,
          coveringFacts,
        },
      );
    } catch (error) {
      console.error(
        "[Smart Save] Memory analysis failed; declining automatic storage:",
        error,
      );
    }

    let classification = analysis?.classification ?? null;

    if (!classification) {
      const metadata = fallbackThoughtMetadata(content);
      return {
        metadata,
        disposition: "needs_confirmation" as const,
        operationSummary:
          "Memory was not stored because the admission check was unavailable",
      };
    }

    // Only a memory can be replaced here. Citing a fact means the content
    // contradicts it, and the transition would fail and store both.
    if (
      (classification.action === "SUPERSEDE" ||
        classification.action === "RETRACT") &&
      classification.relatedThoughtIds.some((id) =>
        coveringFacts.some((fact) => fact.id === id),
      )
    ) {
      classification = {
        ...classification,
        action: "ASK",
        contradictsFact: true,
      };
    }

    if (
      (classification?.action === "ASK" &&
        (!args.fallback || classification.contradictsFact)) ||
      classification?.action === "SKIP"
    ) {
      return {
        metadata: analysis?.metadata ?? fallbackThoughtMetadata(content),
        disposition:
          classification.action === "ASK"
            ? ("needs_confirmation" as const)
            : ("skipped" as const),
        operationSummary:
          classification.action === "ASK"
            ? `Memory was not stored: ${classification.reason}`
            : `Memory was skipped: ${classification.reason}`,
      };
    }

    if (classification?.action === "NOOP") {
      const citedId = classification.relatedThoughtIds[0];
      // The cited id may name a fact rather than a thought. Check before it
      // reaches a query validated as `v.id("thoughts")`.
      const coveringFact = coveringFacts.find((fact) => fact.id === citedId);
      if (coveringFact) {
        return {
          metadata: analysis?.metadata ?? fallbackThoughtMetadata(content),
          disposition: "duplicate" as const,
          operationSummary: `Already recorded as a structured fact: ${coveringFact.statement}`,
        };
      }

      const existingId = citedId as Id<"thoughts"> | undefined;
      const existing = existingId
        ? await ctx.runQuery(internal.models.thoughts.private.getById, {
            id: existingId,
          })
        : null;
      if (
        existing &&
        existing.userId === args.userId &&
        isCurrentMemory(existing.memoryStatus)
      ) {
        if (args.isCore !== undefined) {
          await ctx.runMutation(
            internal.models.thoughts.private.setCoreStatus,
            {
              userId: args.userId,
              id: existing._id,
              isCore: args.isCore,
            },
          );
        }
        return {
          thoughtId: existing._id,
          metadata: existing.metadata,
          disposition: "duplicate" as const,
          operationSummary:
            args.isCore === undefined
              ? "Thought already captured — no changes made"
              : "Thought already captured — core status updated",
        };
      }
      classification = null;
    }

    if (
      classification?.action === "SUPERSEDE" ||
      classification?.action === "RETRACT"
    ) {
      const replacementContent = classification.replacementContent;
      if (replacementContent) {
        try {
          const replacementMetadata =
            analysis?.metadata ?? fallbackThoughtMetadata(replacementContent);
          const replacementEmbedding: number[] = await ctx.runAction(
            internal.models.thoughts.helpers.generateEmbedding,
            {
              text: buildThoughtEmbeddingText(
                replacementContent,
                replacementMetadata,
              ),
            },
          );

          const thoughtId: Id<"thoughts"> = await ctx.runMutation(
            internal.models.thoughts.private.transitionMemory,
            {
              content: replacementContent,
              embedding: replacementEmbedding,
              embeddingModel: CURRENT_EMBEDDING_MODEL,
              metadata: replacementMetadata,
              userId: args.userId,
              previousIds: classification.relatedThoughtIds as Array<
                Id<"thoughts">
              >,
              previousStatus:
                classification.action === "SUPERSEDE"
                  ? "superseded"
                  : "retracted",
              reason: classification.reason,
              transitionedAt: Date.now(),
              validFrom: args.validFrom,
              validTo: args.validTo,
              isCore: args.isCore,
              sourceType,
              sourceRef: args.sourceRef?.trim(),
              observedAt: args.observedAt,
              batchId: args.batchId?.trim(),
              confidence: 1,
              domains: args.domains,
              reviewAt: args.reviewAt,
            },
          );
          const count = classification.relatedThoughtIds.length;
          const operationSummary =
            classification.action === "SUPERSEDE"
              ? "Stored the new current memory and preserved " +
                count +
                (count === 1
                  ? " previous memory as historical"
                  : " previous memories as historical")
              : "Stored the correction and marked " +
                count +
                (count === 1
                  ? " previous memory as inaccurate"
                  : " previous memories as inaccurate");

          return {
            thoughtId,
            metadata: replacementMetadata,
            disposition:
              classification.action === "SUPERSEDE"
                ? ("superseded" as const)
                : ("corrected" as const),
            operationSummary,
          };
        } catch (error) {
          console.error(
            "[Smart Save] Memory transition failed; falling back to ADD",
            error,
          );
        }
      }
    }

    const metadata: Infer<typeof thoughtMetadata> =
      (classification?.action === "ADD" || classification?.action === "ASK") &&
      analysis
        ? analysis.metadata
        : fallbackThoughtMetadata(content);
    const contextualEmbedding: number[] = await ctx.runAction(
      internal.models.thoughts.helpers.generateEmbedding,
      { text: buildThoughtEmbeddingText(content, metadata) },
    );
    const thoughtId: Id<"thoughts"> = await ctx.runMutation(
      internal.models.thoughts.private.insertOne,
      {
        content,
        embedding: contextualEmbedding,
        embeddingModel: CURRENT_EMBEDDING_MODEL,
        metadata,
        userId: args.userId,
        validFrom: args.validFrom,
        validTo: args.validTo,
        isCore: args.isCore,
        sourceType,
        sourceRef: args.sourceRef?.trim(),
        observedAt: args.observedAt,
        batchId: args.batchId?.trim(),
        confidence: 1,
        domains: args.domains,
        reviewAt: args.reviewAt,
      },
    );

    return { thoughtId, metadata, disposition: "stored" as const };
  },
});

export const hybridSearch = internalAction({
  args: {
    userId: v.id("users"),
    query: v.string(),
    type: v.optional(thoughtType),
    limit: v.optional(v.number()),
    includeHistorical: v.optional(v.boolean()),
    domains: v.optional(v.array(v.string())),
  },
  returns: v.array(
    v.object({
      _id: v.id("thoughts"),
      content: v.string(),
      metadata: thoughtMetadata,
      score: v.float64(),
      createdAt: v.number(),
      memoryStatus,
      isCore: v.optional(v.boolean()),
      validFrom: v.optional(v.number()),
      validTo: v.optional(v.number()),
      supersededAt: v.optional(v.number()),
      changeReason: v.optional(v.string()),
      domains: v.optional(v.array(v.string())),
      reviewAt: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, args) => {
    const limit = args.limit ?? 10;
    const candidateCap = 50;
    const K = HYBRID_RRF_K;
    const domainFilter = normalizeDomainFilter(args.domains);

    // Generate embedding once; run vector + text in parallel
    const embedding = await ctx.runAction(
      internal.models.thoughts.helpers.generateEmbedding,
      { text: args.query },
    );

    const activeAt = Date.now();
    const [vectorHits, textHits] = await Promise.all([
      ctx.vectorSearch("thoughts", "by_embedding", {
        vector: embedding,
        limit:
          args.includeHistorical && !domainFilter
            ? candidateCap
            : candidateCap * 4,
        filter: (q) => q.eq("userId", args.userId),
      }),
      ctx.runQuery(internal.models.thoughts.private.searchByText, {
        userId: args.userId,
        query: args.query,
        type: args.type,
        limit: candidateCap,
        includeHistorical: args.includeHistorical,
        activeAt,
        domains: domainFilter,
      }),
    ]);

    // Drop low-similarity vector tail hits before hydration so weak semantic
    // matches cannot combine with noisy keyword hits to bury true paraphrases.
    const qualifiedVectorHits = vectorHits.filter(
      (hit) => hit._score >= THOUGHT_VECTOR_MIN_SCORE,
    );

    // Vector indexes cannot filter optional lifecycle fields, so hydrate once
    // and post-filter historical results, then cap back to `candidateCap`
    // before RRF so over-fetching does not inflate tail ranks.
    const vectorIds = qualifiedVectorHits.map((hit) => hit._id);
    const fetchedDocs: Array<{
      _id: Id<"thoughts">;
      _creationTime: number;
      content: string;
      metadata: Infer<typeof thoughtMetadata>;
      userId: string;
      updatedAt?: number;
      memoryStatus?: MemoryStatus;
      isCore?: boolean;
      validFrom?: number;
      validTo?: number;
      supersededAt?: number;
      changeReason?: string;
      domains?: string[];
      reviewAt?: number;
    }> =
      vectorIds.length === 0
        ? []
        : await ctx.runQuery(internal.models.thoughts.private.getByIds, {
            ids: vectorIds,
          });
    const docById = new Map(fetchedDocs.map((doc) => [doc._id as string, doc]));
    const filteredVectorHits = qualifiedVectorHits
      .filter((hit) => {
        const doc = docById.get(hit._id);
        return (
          doc !== undefined &&
          (args.type === undefined || doc.metadata.type === args.type) &&
          isMemoryRetrievable(doc, args.includeHistorical, activeAt) &&
          matchesDomainFilter(doc.domains, domainFilter)
        );
      })
      .slice(0, candidateCap);

    // Score-aware Reciprocal Rank Fusion: vector hits are weighted by their
    // cosine similarity so weak tail matches (~0.32) that share a common word
    // cannot outscore a strong pure semantic paraphrase.
    const rrf = new Map<string, number>();
    filteredVectorHits.forEach((h, rank) => {
      rrf.set(h._id, (rrf.get(h._id) ?? 0) + h._score / (K + rank + 1));
    });
    // Cast narrows textHits to _id only; upstream `internal as any` collapses the runQuery return type.
    (textHits as Array<{ _id: string }>).forEach((h, rank) => {
      rrf.set(
        h._id,
        (rrf.get(h._id) ?? 0) + HYBRID_TEXT_RRF_WEIGHT / (K + rank + 1),
      );
    });

    const rankedIds = [...rrf.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id]) => id);

    // Hydrate final ranked results with a single batch query.
    const hydrated: Array<{
      _id: Id<"thoughts">;
      _creationTime: number;
      content: string;
      metadata: Infer<typeof thoughtMetadata>;
      userId: string;
      updatedAt?: number;
      memoryStatus?: MemoryStatus;
      isCore?: boolean;
      validFrom?: number;
      validTo?: number;
      supersededAt?: number;
      changeReason?: string;
      domains?: string[];
      reviewAt?: number;
    }> = await ctx.runQuery(internal.models.thoughts.private.getByIds, {
      ids: rankedIds as Array<Id<"thoughts">>,
    });
    const hydratedById = new Map(hydrated.map((d) => [d._id as string, d]));

    const rows = rankedIds
      .map((id) => {
        const doc = hydratedById.get(id);
        return doc
          ? {
              _id: doc._id,
              content: doc.content,
              metadata: doc.metadata,
              score: rrf.get(id)!,
              createdAt: doc._creationTime,
              memoryStatus: doc.memoryStatus ?? "current",
              isCore: doc.isCore,
              validFrom: doc.validFrom,
              validTo: doc.validTo,
              supersededAt: doc.supersededAt,
              changeReason: doc.changeReason,
              domains: doc.domains,
              reviewAt: doc.reviewAt,
            }
          : null;
      })
      .filter((d): d is NonNullable<typeof d> => d !== null);

    return sortDueLast(rows, (row) => row.reviewAt, activeAt);
  },
});

export type UserBrainStats = {
  totalThoughts: number;
  totalFacts: number;
  historicalThoughts: number;
  historicalFacts: number;
  retractedThoughts: number;
  retractedFacts: number;
  byType: Array<{ type: string; count: number }>;
  topTopics: Array<{ topic: string; count: number }>;
  topPeople: Array<{ person: string; count: number }>;
  dateRange?: { earliest: number; latest: number };
};

export const userBrainStatsValidator = v.object({
  totalThoughts: v.number(),
  totalFacts: v.number(),
  historicalThoughts: v.number(),
  historicalFacts: v.number(),
  retractedThoughts: v.number(),
  retractedFacts: v.number(),
  byType: v.array(v.object({ type: v.string(), count: v.number() })),
  topTopics: v.array(v.object({ topic: v.string(), count: v.number() })),
  topPeople: v.array(v.object({ person: v.string(), count: v.number() })),
  dateRange: v.optional(
    v.object({
      earliest: v.number(),
      latest: v.number(),
    }),
  ),
});

/**
 * Computes exact account statistics by paging through `thoughts` and `facts`
 * in bounded internal queries so large brains never exceed Convex's 16 MB
 * per-query read limit.
 */
export async function computeUserStats(
  ctx: ActionCtx,
  userId: Id<"users">,
  options: { pageSize?: number } = {},
): Promise<UserBrainStats> {
  const activeAt = Date.now();

  let totalThoughts = 0;
  let historicalThoughts = 0;
  let retractedThoughts = 0;
  let earliest: number | undefined;
  let latest: number | undefined;
  const typeCounts = new Map<string, number>();
  const topicCounts = new Map<string, number>();
  const peopleCounts = new Map<string, number>();

  let thoughtCursor: string | null = null;
  while (true) {
    const page: {
      totalThoughts: number;
      historicalThoughts: number;
      retractedThoughts: number;
      byType: Array<{ key: string; count: number }>;
      topics: Array<{ key: string; count: number }>;
      people: Array<{ key: string; count: number }>;
      earliest?: number;
      latest?: number;
      isDone: boolean;
      cursor: string | null;
    } = await ctx.runQuery(internal.models.thoughts.private.pageThoughtStats, {
      userId,
      activeAt,
      cursor: thoughtCursor,
      pageSize: options.pageSize,
    });

    totalThoughts += page.totalThoughts;
    historicalThoughts += page.historicalThoughts;
    retractedThoughts += page.retractedThoughts;
    if (
      page.earliest !== undefined &&
      (earliest === undefined || page.earliest < earliest)
    ) {
      earliest = page.earliest;
    }
    if (
      page.latest !== undefined &&
      (latest === undefined || page.latest > latest)
    ) {
      latest = page.latest;
    }
    for (const entry of page.byType) {
      typeCounts.set(entry.key, (typeCounts.get(entry.key) ?? 0) + entry.count);
    }
    for (const entry of page.topics) {
      topicCounts.set(
        entry.key,
        (topicCounts.get(entry.key) ?? 0) + entry.count,
      );
    }
    for (const entry of page.people) {
      peopleCounts.set(
        entry.key,
        (peopleCounts.get(entry.key) ?? 0) + entry.count,
      );
    }

    if (page.isDone || page.cursor === null || page.cursor === thoughtCursor) {
      break;
    }
    thoughtCursor = page.cursor;
  }

  let totalFacts = 0;
  let historicalFacts = 0;
  let retractedFacts = 0;
  let factCursor: string | null = null;
  while (true) {
    const page: {
      totalFacts: number;
      historicalFacts: number;
      retractedFacts: number;
      isDone: boolean;
      cursor: string | null;
    } = await ctx.runQuery(internal.models.thoughts.private.pageFactStats, {
      userId,
      activeAt,
      cursor: factCursor,
      pageSize: options.pageSize,
    });

    totalFacts += page.totalFacts;
    historicalFacts += page.historicalFacts;
    retractedFacts += page.retractedFacts;

    if (page.isDone || page.cursor === null || page.cursor === factCursor) {
      break;
    }
    factCursor = page.cursor;
  }

  return {
    totalThoughts,
    totalFacts,
    historicalThoughts,
    historicalFacts,
    retractedThoughts,
    retractedFacts,
    byType: [...typeCounts.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count),
    topTopics: [...topicCounts.entries()]
      .map(([topic, count]) => ({ topic, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
    topPeople: [...peopleCounts.entries()]
      .map(([person, count]) => ({ person, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
    dateRange:
      earliest !== undefined && latest !== undefined
        ? { earliest, latest }
        : undefined,
  };
}
