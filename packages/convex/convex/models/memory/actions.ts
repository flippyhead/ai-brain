import { internalAction } from "../../_generated/server";
import { internal as _internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { ConvexError, v } from "convex/values";

import { rememberFactWithEmbedding } from "../facts/actions";
import type { FactEndingResult } from "../facts/endings";
import { FACT_VECTOR_MIN_SCORE } from "../recallBlend";
import { memorySourceType } from "../thoughts/validators";
import { isMemoryRetrievable } from "../thoughts/memoryLifecycle";
import {
  buildRememberSummary,
  isRememberOutcome,
  MAX_ROUTE_THOUGHTS,
  preflightRemember,
  requestMemoryRoute,
  routerUnavailableOutcome,
  verifyMemoryRoute,
  type MemoryRouterContext,
  type RememberOutcome,
  type RememberOutcomeItem,
  type RouterThought,
} from "./router";

// Break circular type inference, matching thoughts/actions.ts and facts/actions.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const internal = _internal as any;

/** Facts drawn by meaning, so "I quit my job" reaches an employer fact. */
const ROUTE_VECTOR_FACTS = 10;

/** A ConvexError's own text; its `message` is redacted in production. */
function describeError(error: unknown): string {
  if (error instanceof ConvexError && typeof error.data === "string") {
    return error.data;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Unified `remember` write pipeline:
 *   preflight -> read-only gather (+ vector similar thoughts) -> single Haiku route
 *   -> pure deterministic verification -> single-writer commits + thoughtLinks -> receipt.
 */
export const remember = internalAction({
  args: {
    userId: v.id("users"),
    content: v.string(),
    about: v.optional(v.string()),
    sourceType: memorySourceType,
    isCore: v.optional(v.boolean()),
    sourceRef: v.optional(v.string()),
    observedAt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<RememberOutcome> => {
    // Step 1: pure preflight (bounds + credential check before any I/O or LLM call)
    const preflight = preflightRemember({
      content: args.content,
      about: args.about,
    });
    if (isRememberOutcome(preflight)) {
      return preflight;
    }

    const now = Date.now();
    // Step 2: read-only gather + vector search for similar current thoughts
    const [gathered, queryEmbedding]: [
      {
        allowedDomains: string[];
        entities: MemoryRouterContext["entities"];
        selfCandidates: MemoryRouterContext["selfCandidates"];
        facts: MemoryRouterContext["facts"];
        linkedThoughts: RouterThought[];
        predicates: MemoryRouterContext["predicates"];
      },
      number[] | null,
    ] = await Promise.all([
      ctx.runQuery(internal.models.memory.private.gatherRouterContext, {
        userId: args.userId,
        content: preflight.content,
        about: preflight.about,
        activeAt: now,
      }),
      ctx
        .runAction(internal.models.thoughts.helpers.generateEmbedding, {
          text: preflight.about
            ? `${preflight.about}: ${preflight.content}`
            : preflight.content,
        })
        .catch(() => null),
    ]);

    const thoughtMap = new Map<string, RouterThought>();
    for (const t of gathered.linkedThoughts) {
      thoughtMap.set(t.id, t);
    }

    if (queryEmbedding && thoughtMap.size < MAX_ROUTE_THOUGHTS) {
      const vectorHits = await ctx.vectorSearch("thoughts", "by_embedding", {
        vector: queryEmbedding,
        limit: MAX_ROUTE_THOUGHTS * 2,
        filter: (q) => q.eq("userId", args.userId),
      });
      const candidateIds = vectorHits
        .filter((h) => h._score >= 0.45 && !thoughtMap.has(h._id as string))
        .slice(0, MAX_ROUTE_THOUGHTS)
        .map((h) => h._id);
      if (candidateIds.length > 0) {
        const docs: Array<{
          _id: Id<"thoughts">;
          _creationTime: number;
          content: string;
          metadata: {
            type: string;
            summary: string;
            topics: string[];
          };
          userId: string;
          memoryStatus?: "current" | "superseded" | "retracted";
          validFrom?: number;
          validTo?: number;
          domains?: string[];
          reviewAt?: number;
        }> = await ctx.runQuery(internal.models.thoughts.private.getByIds, {
          ids: candidateIds,
        });
        for (const doc of docs) {
          if (thoughtMap.size >= MAX_ROUTE_THOUGHTS) break;
          if (
            doc.userId !== args.userId ||
            !isMemoryRetrievable(doc, false, now)
          ) {
            continue;
          }
          thoughtMap.set(doc._id as string, {
            id: doc._id as string,
            content: doc.content,
            type: doc.metadata.type,
            summary: doc.metadata.summary,
            topics: doc.metadata.topics,
            domains: doc.domains ?? [],
            createdAt: doc._creationTime,
            reviewAt: doc.reviewAt,
          });
        }
      }
    }

    const factHits = queryEmbedding
      ? await ctx.vectorSearch("facts", "by_embedding", {
          vector: queryEmbedding,
          // Retired facts share the index and are dropped below.
          limit: ROUTE_VECTOR_FACTS * 4,
          filter: (q) => q.eq("userId", args.userId),
        })
      : [];
    const facts: MemoryRouterContext["facts"] = await ctx.runQuery(
      internal.models.memory.private.describeRouterFacts,
      {
        userId: args.userId,
        similarIds: factHits
          .filter((hit) => hit._score >= FACT_VECTOR_MIN_SCORE)
          .map((hit) => hit._id),
        maxSimilar: ROUTE_VECTOR_FACTS,
        ids: gathered.facts.map((fact) => fact.id),
        activeAt: now,
      },
    );

    const routerContext: MemoryRouterContext = {
      content: preflight.content,
      about: preflight.about,
      sourceType: args.sourceType,
      isCore: args.isCore,
      now,
      allowedDomains: gathered.allowedDomains,
      entities: gathered.entities,
      selfCandidates: gathered.selfCandidates,
      facts,
      thoughts: [...thoughtMap.values()],
      predicates: gathered.predicates,
    };

    // Step 3: single schema-constrained Haiku call
    const rawRoute = await requestMemoryRoute(routerContext, {
      apiKey: process.env.ANTHROPIC_API_KEY,
    });
    if (!rawRoute) {
      return routerUnavailableOutcome();
    }

    // Step 4: pure deterministic verification
    const verifiedSteps = verifyMemoryRoute(rawRoute, routerContext);
    if (!verifiedSteps) {
      return routerUnavailableOutcome();
    }

    // Step 5: commit each verified item through the existing single writers
    const outcomes: RememberOutcomeItem[] = [];
    for (const step of verifiedSteps) {
      if (step.status === "outcome") {
        outcomes.push(step.outcome);
        continue;
      }

      const plan = step.plan;
      if (plan.kind === "end" || plan.kind === "retract") {
        try {
          const result: FactEndingResult = await ctx.runMutation(
            internal.models.facts.private.retireFact,
            {
              userId: args.userId,
              factId: plan.factId,
              kind: plan.kind,
              reason: plan.reason,
              endsOn: plan.endsOn,
              alreadyOver: plan.alreadyOver,
            },
          );
          outcomes.push({
            kind: "fact",
            disposition: result.outcome,
            id: result.factId as string,
            citation: `fact:${result.factId}`,
            statement: result.statement,
            domains: [],
            links: [],
            reason: plan.reason,
            ...(result.endsOn ? { endsOn: result.endsOn } : {}),
          });
        } catch (error) {
          outcomes.push({
            kind: "fact",
            disposition: "needs_confirmation",
            id: plan.factId,
            citation: `fact:${plan.factId}`,
            domains: [],
            links: [],
            reason: describeError(error),
          });
        }
        continue;
      }
      if (plan.kind === "fact") {
        try {
          const result = await rememberFactWithEmbedding(ctx, args.userId, {
            subject: plan.subject,
            // The fact store owns the split, and takes the year back out.
            predicate: plan.period
              ? `${plan.predicate}_${plan.period}`
              : plan.predicate,
            value: plan.value,
            sourceType:
              args.sourceType === "user_confirmed"
                ? "user_confirmed"
                : "user_stated",
            sourceRef: args.sourceRef,
            observedAt: args.observedAt,
            isCore: args.isCore,
            validFrom: plan.validFrom,
            validTo: plan.validTo,
            cardinality: plan.cardinality,
            changeKind: plan.changeKind,
            changeReason: plan.changeReason,
            domains: plan.domains.length > 0 ? plan.domains : undefined,
            reviewAt: plan.reviewAt,
          });
          outcomes.push({
            kind: "fact",
            disposition:
              result.operation === "noop" ? "duplicate" : result.operation,
            id: result.factId as string,
            citation: `fact:${result.factId}`,
            statement: result.statement,
            predicate: plan.predicate,
            ...(plan.period ? { period: plan.period } : {}),
            ...(plan.note ? { reason: plan.note } : {}),
            ...(plan.newPredicate ? { newPredicate: true } : {}),
            domains: plan.domains,
            links: [],
            ...(plan.reviewAt !== undefined
              ? { reviewAt: new Date(plan.reviewAt).toISOString().slice(0, 10) }
              : {}),
          });
        } catch (error) {
          outcomes.push({
            kind: "fact",
            disposition: "needs_confirmation",
            predicate: plan.predicate,
            domains: plan.domains,
            links: [],
            reason: describeError(error),
          });
        }
        continue;
      }

      // plan.kind === "thought"
      try {
        const result: {
          thoughtId?: Id<"thoughts">;
          metadata: { summary: string };
          disposition:
            | "stored"
            | "duplicate"
            | "superseded"
            | "corrected"
            | "needs_confirmation"
            | "skipped";
          operationSummary?: string;
        } = await ctx.runAction(
          internal.models.thoughts.actions.captureThought,
          {
            userId: args.userId,
            content: plan.content,
            validFrom: plan.validFrom,
            validTo: plan.validTo,
            isCore: args.isCore,
            sourceType: args.sourceType,
            sourceRef: args.sourceRef,
            observedAt: args.observedAt,
            domains: plan.domains.length > 0 ? plan.domains : undefined,
            reviewAt: plan.reviewAt,
            fallback: plan.fallback,
          },
        );

        if (
          result.disposition === "duplicate" &&
          result.thoughtId &&
          (plan.domains.length > 0 || plan.reviewAt !== undefined)
        ) {
          await ctx.runMutation(
            internal.models.memory.private.patchThoughtClassification,
            {
              userId: args.userId,
              thoughtId: result.thoughtId,
              ...(plan.domains.length > 0 ? { domains: plan.domains } : {}),
              ...(plan.reviewAt !== undefined ? { reviewAt: plan.reviewAt } : {}),
            },
          );
        }

        let links: RememberOutcomeItem["links"] = [];
        if (
          result.thoughtId &&
          plan.linkedEntities.length > 0 &&
          (result.disposition === "stored" ||
            result.disposition === "superseded" ||
            result.disposition === "corrected" ||
            result.disposition === "duplicate")
        ) {
          const linked: Array<{
            entityId: Id<"entities">;
            key: string;
            name: string;
          }> = await ctx.runMutation(
            internal.models.memory.private.linkThoughtEntities,
            {
              userId: args.userId,
              thoughtId: result.thoughtId,
              entities: plan.linkedEntities,
            },
          );
          links = linked.map((l) => ({
            entityId: l.entityId as string,
            key: l.key,
            name: l.name,
          }));
        }

        const reason = [
          result.operationSummary,
          // The note says the statement was saved, so only when it was.
          result.thoughtId ? plan.note : undefined,
        ]
          .filter(Boolean)
          .join(". ");
        outcomes.push({
          kind: "thought",
          disposition: result.disposition,
          ...(result.thoughtId
            ? {
                id: result.thoughtId as string,
                citation: `thought:${result.thoughtId}`,
              }
            : {}),
          statement: result.metadata.summary,
          domains: plan.domains,
          links,
          ...(plan.reviewAt !== undefined
            ? { reviewAt: new Date(plan.reviewAt).toISOString().slice(0, 10) }
            : {}),
          ...(plan.fallback ? { fallback: true as const } : {}),
          ...(reason ? { reason } : {}),
        });
      } catch (error) {
        outcomes.push({
          kind: "thought",
          disposition: "needs_confirmation",
          domains: plan.domains,
          links: [],
          reason: describeError(error),
        });
      }
    }

    // Step 6: structured receipt + plain summary
    return {
      items: outcomes,
      summary: buildRememberSummary(outcomes),
    };
  },
});
