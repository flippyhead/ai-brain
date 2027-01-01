import { internalMutation, internalQuery } from "../../_generated/server";
import type { Id } from "../../_generated/dataModel";
import { v } from "convex/values";

import {
  DEFAULT_MEMORY_DOMAINS,
  matchesDomainFilter,
  normalizeAccountDomains,
  normalizeDomainFilter,
  normalizeDomainSlug,
} from "./domains";
import {
  buildOfferedPredicates,
  MAX_ROUTE_ENTITIES,
  MAX_ROUTE_FACTS,
  MAX_ROUTE_THOUGHTS,
  type RouterEntity,
  type RouterFact,
  type RouterThought,
} from "./router";
import { sortDueLast } from "./memoryRules";
import {
  findEntitiesNamed,
  hydrateFact,
  isFactRetrievable,
  queryOverlap,
  resolveEntity,
  searchFacts,
  termsOf,
  type EntityKind,
} from "../facts/model";
import { extractEntityCandidates } from "../facts/entityMatch";
import { getSelfEntity, suggestSelfEntities } from "../facts/identity";
import { entitySelector } from "../facts/validators";
import { isMemoryRetrievable } from "../thoughts/memoryLifecycle";
import { truncateRerankSnippet } from "../../lib/rerank";

/** Lowercased, NFKC, punctuation to spaces, single-spaced, padded for substring entity matching. */
function matchText(value: string): string {
  return ` ${value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
}

/** Current facts read about the user before the most relevant are picked. */
const SELF_FACT_SCAN = 150;
const FACTS_PER_ENTITY = 10;

/** Whether a note talks about its author. Only widens what the router sees. */
function isFirstPerson(text: string): boolean {
  return /\b(i|me|my|mine|myself|we|us|our|ours)\b/i.test(text);
}

/** Sibling values looked up per fact offered to the router. */
const MAX_SIBLINGS = 20;

export async function readAccountDomains(
  ctx: {
    db: {
      query: (table: "memorySettings") => {
        withIndex: (
          index: "by_userId",
          fn: (q: { eq: (field: "userId", val: Id<"users">) => unknown }) => unknown,
        ) => { unique: () => Promise<{ domains: string[] } | null> };
      };
    };
  },
  userId: Id<"users">,
): Promise<string[]> {
  const settings = await ctx.db
    .query("memorySettings")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();
  return settings ? settings.domains : [...DEFAULT_MEMORY_DOMAINS];
}

export const getAccountDomains = internalQuery({
  args: { userId: v.id("users") },
  returns: v.array(v.string()),
  handler: async (ctx, args) => {
    const settings = await ctx.db
      .query("memorySettings")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .unique();
    return settings ? settings.domains : [...DEFAULT_MEMORY_DOMAINS];
  },
});

export const updateAccountDomains = internalMutation({
  args: {
    userId: v.id("users"),
    action: v.union(
      v.literal("list"),
      v.literal("add"),
      v.literal("remove"),
      v.literal("set"),
    ),
    domains: v.optional(v.array(v.string())),
  },
  returns: v.object({
    domains: v.array(v.string()),
    added: v.array(v.string()),
    removed: v.array(v.string()),
  }),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("memorySettings")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .unique();
    const current = existing ? existing.domains : [...DEFAULT_MEMORY_DOMAINS];

    if (args.action === "list") {
      return { domains: current, added: [], removed: [] };
    }

    const incoming = args.domains ?? [];
    if (incoming.length === 0) {
      throw new Error(`domains is required for action "${args.action}"`);
    }

    let next: string[];
    let added: string[] = [];
    let removed: string[] = [];

    if (args.action === "add") {
      const currentSet = new Set(current);
      const toAdd = incoming.map(normalizeDomainSlug);
      added = [...new Set(toAdd.filter((slug) => !currentSet.has(slug)))];
      next = normalizeAccountDomains([...current, ...added]);
    } else if (args.action === "remove") {
      const toRemove = new Set(incoming.map(normalizeDomainSlug));
      removed = current.filter((slug) => toRemove.has(slug));
      next = normalizeAccountDomains(
        current.filter((slug) => !toRemove.has(slug)),
      );
    } else {
      next = normalizeAccountDomains(incoming);
      const nextSet = new Set(next);
      const currentSet = new Set(current);
      added = next.filter((slug) => !currentSet.has(slug));
      removed = current.filter((slug) => !nextSet.has(slug));
    }

    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, { domains: next, updatedAt: now });
    } else {
      await ctx.db.insert("memorySettings", {
        userId: args.userId,
        domains: next,
        updatedAt: now,
      });
    }

    return { domains: next, added, removed };
  },
});

/**
 * The stored facts the router is shown: up to `maxSimilar` of `similarIds`,
 * then `ids`, keeping only this account's facts that are in effect. Each
 * carries the other values current for its subject and predicate, so ending one
 * of several can be checked even when the rest were not shown.
 */
export const describeRouterFacts = internalQuery({
  args: {
    userId: v.id("users"),
    similarIds: v.array(v.id("facts")),
    maxSimilar: v.number(),
    ids: v.array(v.id("facts")),
    activeAt: v.number(),
  },
  handler: async (ctx, args): Promise<RouterFact[]> => {
    const shown: RouterFact[] = [];
    const candidates = [
      ...args.similarIds.map((id) => ({ id, max: args.maxSimilar })),
      ...args.ids.map((id) => ({ id, max: MAX_ROUTE_FACTS })),
    ];
    for (const { id, max } of candidates) {
      if (shown.length >= max || shown.some((fact) => fact.id === id)) continue;
      const fact = await ctx.db.get(id);
      if (
        !fact ||
        fact.userId !== args.userId ||
        !isFactRetrievable(fact, false, args.activeAt)
      ) {
        continue;
      }
      const [subject, sameKind] = await Promise.all([
        ctx.db.get(fact.subjectEntityId),
        ctx.db
          .query("facts")
          .withIndex("by_userId_subject_predicate_status", (q) =>
            q
              .eq("userId", args.userId)
              .eq("subjectEntityId", fact.subjectEntityId)
              .eq("predicate", fact.predicate)
              .eq("status", "current"),
          )
          .take(MAX_SIBLINGS),
      ]);
      shown.push({
        id: fact._id as string,
        statement: fact.statement,
        subjectEntityId: fact.subjectEntityId as string,
        subjectKind: subject?.kind ?? "other",
        predicate: fact.predicate,
        period: fact.period,
        domains: fact.domains ?? [],
        ...(fact.validTo === undefined
          ? {}
          : { endsOn: new Date(fact.validTo).toISOString().slice(0, 10) }),
        siblings: sameKind
          .filter(
            (other) =>
              other._id !== fact._id &&
              isFactRetrievable(other, false, args.activeAt),
          )
          .map((other) => ({
            id: other._id as string,
            statement: other.statement,
            period: other.period,
          })),
      });
    }
    return shown;
  },
});

/**
 * Step 2 of `remember`: read-only gather of account domains, matching entities,
 * covering facts, predicates already in use, and entity-linked thoughts.
 */
export const gatherRouterContext = internalQuery({
  args: {
    userId: v.id("users"),
    content: v.string(),
    about: v.optional(v.string()),
    activeAt: v.number(),
  },
  handler: async (ctx, args) => {
    const text = args.about ? `${args.content}\n${args.about}` : args.content;
    const haystack = matchText(text);

    const [settings, allEntities, self] = await Promise.all([
      ctx.db
        .query("memorySettings")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .unique(),
      ctx.db
        .query("entities")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .take(500),
      getSelfEntity(ctx, args.userId),
    ]);
    const firstPerson = isFirstPerson(text);

    const allowedDomains = settings
      ? settings.domains
      : [...DEFAULT_MEMORY_DOMAINS];

    // Match entities whose canonical name or alias appears in content/about,
    // longest name first so specific names win over short substrings.
    const candidates: Array<{ len: number; entity: (typeof allEntities)[number] }> =
      [];
    for (const entity of allEntities) {
      const names = [entity.canonicalName, ...entity.aliases];
      let bestLen = 0;
      for (const name of names) {
        const padded = matchText(name);
        if (padded.trim().length >= 2 && haystack.includes(padded)) {
          bestLen = Math.max(bestLen, padded.length);
        }
      }
      if (bestLen > 0) {
        candidates.push({ len: bestLen, entity });
      }
    }
    candidates.sort((a, b) => b.len - a.len);

    const matchedEntities: RouterEntity[] = [];
    const matchedEntityIds = new Set<Id<"entities">>();
    // The user always comes first and is always offered, named or not, so
    // "my ..." has somewhere to go.
    if (self) {
      matchedEntities.push({
        id: self._id as string,
        key: self.key,
        kind: self.kind,
        name: self.canonicalName,
        aliases: self.aliases.slice(0, 5),
        isMe: true,
      });
    }
    for (const { entity } of candidates) {
      if (matchedEntities.length >= MAX_ROUTE_ENTITIES) break;
      if (matchedEntityIds.has(entity._id)) continue;
      matchedEntityIds.add(entity._id);
      if (entity._id === self?._id) continue;
      matchedEntities.push({
        id: entity._id as string,
        key: entity.key,
        kind: entity.kind,
        name: entity.canonicalName,
        aliases: entity.aliases.slice(0, 5),
      });
    }

    // Gather current facts for matched entities + keyword-matching facts.
    const factMap = new Map<string, RouterFact>();
    const entityKindById = new Map<string, EntityKind>(
      allEntities.map((e) => [e._id as string, e.kind]),
    );
    if (self) entityKindById.set(self._id as string, self.kind);

    // The user's own facts matter only when the note is about them. They can
    // be many, so the ones sharing words with the note are kept.
    const factSubjects = new Set(matchedEntityIds);
    if (self && firstPerson) factSubjects.add(self._id);
    const noteTerms = termsOf(text);
    const entityFactBatches = await Promise.all(
      [...factSubjects].map(async (entityId) => {
        const isSelf = entityId === self?._id;
        const facts = await ctx.db
          .query("facts")
          .withIndex("by_userId_subject_predicate_status", (q) =>
            q.eq("userId", args.userId).eq("subjectEntityId", entityId),
          )
          .filter((q) => q.eq(q.field("status"), "current"))
          .take(isSelf ? SELF_FACT_SCAN : FACTS_PER_ENTITY);
        if (!isSelf) return facts;
        return facts
          .map((fact) => ({ fact, overlap: queryOverlap(fact, noteTerms) }))
          .sort(
            (a, b) =>
              b.overlap - a.overlap ||
              b.fact._creationTime - a.fact._creationTime,
          )
          .slice(0, FACTS_PER_ENTITY)
          .map(({ fact }) => fact);
      }),
    );
    for (const batch of entityFactBatches) {
      for (const fact of batch) {
        if (factMap.size >= MAX_ROUTE_FACTS) break;
        if (!isFactRetrievable(fact, false, args.activeAt)) continue;
        factMap.set(fact._id as string, {
          id: fact._id as string,
          statement: fact.statement,
          subjectEntityId: fact.subjectEntityId as string,
          subjectKind: entityKindById.get(fact.subjectEntityId as string) ?? "other",
          predicate: fact.predicate,
          domains: fact.domains ?? [],
        });
      }
    }

    if (factMap.size < MAX_ROUTE_FACTS) {
      const textFacts = await searchFacts(ctx, args.userId, text, {
        limit: MAX_ROUTE_FACTS - factMap.size,
        activeAt: args.activeAt,
      });
      for (const fact of textFacts) {
        if (factMap.has(fact.id as string)) continue;
        factMap.set(fact.id as string, {
          id: fact.id as string,
          statement: fact.statement,
          subjectEntityId: (fact.subject?.id as string | undefined) ?? "",
          subjectKind: fact.subject?.kind ?? "other",
          predicate: fact.predicate,
          domains: fact.domains ?? [],
        });
      }
    }

    // Collect distinct predicates already in use per entity kind.
    const recentFacts = await ctx.db
      .query("facts")
      .withIndex("by_userId_and_status", (q) =>
        q.eq("userId", args.userId).eq("status", "current"),
      )
      .order("desc")
      .take(250);
    const inUseSets = new Map<EntityKind, Set<string>>();
    for (const fact of recentFacts) {
      const kind = entityKindById.get(fact.subjectEntityId as string) ?? "other";
      const set = inUseSets.get(kind) ?? new Set<string>();
      set.add(fact.predicate);
      inUseSets.set(kind, set);
    }
    const inUseByKind = new Map<EntityKind, string[]>(
      [...inUseSets.entries()].map(([kind, set]) => [kind, [...set]]),
    );

    // Gather recent thoughts linked to matched entities.
    const linkedThoughtMap = new Map<string, RouterThought>();
    if (matchedEntityIds.size > 0) {
      const linkBatches = await Promise.all(
        [...matchedEntityIds].map((entityId) =>
          ctx.db
            .query("thoughtLinks")
            .withIndex("by_userId_and_entityId", (q) =>
              q.eq("userId", args.userId).eq("entityId", entityId),
            )
            .order("desc")
            .take(5),
        ),
      );
      const linkedIds = [
        ...new Set(linkBatches.flat().map((link) => link.thoughtId)),
      ].slice(0, MAX_ROUTE_THOUGHTS);
      const linkedDocs = await Promise.all(
        linkedIds.map((id) => ctx.db.get(id)),
      );
      for (const doc of linkedDocs) {
        if (!doc || doc.userId !== args.userId) continue;
        if (!isMemoryRetrievable(doc, false, args.activeAt)) continue;
        linkedThoughtMap.set(doc._id as string, {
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

    const selfCandidates =
      self || !firstPerson
        ? []
        : (await suggestSelfEntities(ctx, args.userId))
            .slice(0, 5)
            .map((entity) => ({
              key: entity.key,
              name: entity.canonicalName,
            }));

    return {
      allowedDomains,
      entities: matchedEntities,
      selfCandidates,
      facts: [...factMap.values()],
      linkedThoughts: [...linkedThoughtMap.values()],
      predicates: buildOfferedPredicates(matchedEntities, inUseByKind),
    };
  },
});

/**
 * Resolves entity selectors and idempotently links them to a thought in
 * `thoughtLinks`. Verifies thought ownership first.
 */
export const linkThoughtEntities = internalMutation({
  args: {
    userId: v.id("users"),
    thoughtId: v.id("thoughts"),
    entities: v.array(entitySelector),
  },
  returns: v.array(
    v.object({
      entityId: v.id("entities"),
      key: v.string(),
      name: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    const thought = await ctx.db.get(args.thoughtId);
    if (!thought || thought.userId !== args.userId) {
      throw new Error("Thought not found");
    }
    if (args.entities.length === 0) return [];

    const existingLinks = await ctx.db
      .query("thoughtLinks")
      .withIndex("by_userId_and_thoughtId", (q) =>
        q.eq("userId", args.userId).eq("thoughtId", args.thoughtId),
      )
      .collect();
    const linkedEntityIds = new Set(existingLinks.map((l) => l.entityId));

    const results: Array<{
      entityId: Id<"entities">;
      key: string;
      name: string;
    }> = [];
    const now = Date.now();
    for (const selector of args.entities) {
      const entity = await resolveEntity(ctx, args.userId, selector);
      if (!linkedEntityIds.has(entity._id)) {
        linkedEntityIds.add(entity._id);
        await ctx.db.insert("thoughtLinks", {
          userId: args.userId,
          thoughtId: args.thoughtId,
          entityId: entity._id,
          createdAt: now,
        });
      }
      results.push({
        entityId: entity._id,
        key: entity.key,
        name: entity.canonicalName,
      });
    }
    return results;
  },
});

/**
 * Surfaces thoughts explicitly linked via `thoughtLinks` to any entities named
 * in `query`. Used by `recall_context` alongside exact-entity fact lookup so
 * entity-linked narrative context joins the Stage-1 candidate pool.
 */
export async function recallLinkedThoughtsForQuery(
  ctx: Parameters<typeof findEntitiesNamed>[0],
  userId: Id<"users">,
  query: string,
  options: {
    limit?: number;
    includeHistorical?: boolean;
    domains?: readonly string[];
  } = {},
) {
  const limit = Math.min(Math.max(options.limit ?? 6, 1), 15);
  const domainFilter = normalizeDomainFilter(options.domains);
  const activeAt = Date.now();
  const mentions = await findEntitiesNamed(
    ctx,
    userId,
    extractEntityCandidates(query),
  );
  if (mentions.length === 0) return [];

  const linkBatches = await Promise.all(
    mentions.map(async ({ mention, entity }) => {
      const links = await ctx.db
        .query("thoughtLinks")
        .withIndex("by_userId_and_entityId", (q) =>
          q.eq("userId", userId).eq("entityId", entity._id),
        )
        .order("desc")
        .take(limit * 2);
      return links.map((link) => ({
        thoughtId: link.thoughtId,
        matchedEntity: { name: entity.canonicalName, mention },
      }));
    }),
  );

  const seen = new Set<Id<"thoughts">>();
  const ordered: Array<{
    thoughtId: Id<"thoughts">;
    matchedEntity: { name: string; mention: string };
  }> = [];
  for (const batch of linkBatches) {
    for (const item of batch) {
      if (seen.has(item.thoughtId)) continue;
      seen.add(item.thoughtId);
      ordered.push(item);
    }
  }

  const docs = await Promise.all(
    ordered.map(async ({ thoughtId, matchedEntity }) => {
      const doc = await ctx.db.get(thoughtId);
      if (
        !doc ||
        doc.userId !== userId ||
        !isMemoryRetrievable(doc, options.includeHistorical, activeAt) ||
        !matchesDomainFilter(doc.domains, domainFilter)
      ) {
        return null;
      }
      return {
        _id: doc._id,
        summary: doc.metadata.summary,
        snippet: truncateRerankSnippet(doc.content),
        type: doc.metadata.type,
        topics: doc.metadata.topics,
        score: 0.05,
        createdAt: doc._creationTime,
        memoryStatus: doc.memoryStatus ?? ("current" as const),
        isCore: doc.isCore,
        validFrom: doc.validFrom,
        validTo: doc.validTo,
        supersededAt: doc.supersededAt,
        changeReason: doc.changeReason,
        domains: doc.domains,
        reviewAt: doc.reviewAt,
        matchedEntity,
      };
    }),
  );

  const valid = docs.filter((row): row is NonNullable<typeof row> => row !== null);
  return sortDueLast(valid, (row) => row.reviewAt, activeAt).slice(0, limit);
}

/**
 * Operator helper used by `scripts/classify-existing-memories.mjs --apply` to
 * attach `domains`, optional `reviewAt`, and `thoughtLinks` to an existing
 * thought without altering its content or lifecycle history.
 */
export const patchThoughtClassification = internalMutation({
  args: {
    userId: v.id("users"),
    thoughtId: v.id("thoughts"),
    domains: v.optional(v.array(v.string())),
    reviewAt: v.optional(v.number()),
    linkedEntities: v.optional(v.array(entitySelector)),
  },
  returns: v.object({
    patched: v.boolean(),
    linksAdded: v.number(),
  }),
  handler: async (ctx, args) => {
    const thought = await ctx.db.get(args.thoughtId);
    if (!thought || thought.userId !== args.userId) {
      return { patched: false, linksAdded: 0 };
    }
    const patch: { domains?: string[]; reviewAt?: number } = {};
    if (args.domains && args.domains.length > 0) {
      patch.domains = args.domains.map(normalizeDomainSlug).slice(0, 2);
    }
    if (args.reviewAt !== undefined && Number.isFinite(args.reviewAt)) {
      patch.reviewAt = args.reviewAt;
    }
    if (Object.keys(patch).length > 0) {
      await ctx.db.patch(args.thoughtId, patch);
    }

    let linksAdded = 0;
    if (args.linkedEntities && args.linkedEntities.length > 0) {
      const existing = await ctx.db
        .query("thoughtLinks")
        .withIndex("by_userId_and_thoughtId", (q) =>
          q.eq("userId", args.userId).eq("thoughtId", args.thoughtId),
        )
        .collect();
      const existingIds = new Set(existing.map((l) => l.entityId));
      const now = Date.now();
      for (const selector of args.linkedEntities) {
        const entity = await resolveEntity(ctx, args.userId, selector);
        if (!existingIds.has(entity._id)) {
          existingIds.add(entity._id);
          await ctx.db.insert("thoughtLinks", {
            userId: args.userId,
            thoughtId: args.thoughtId,
            entityId: entity._id,
            createdAt: now,
          });
          linksAdded += 1;
        }
      }
    }

    return { patched: Object.keys(patch).length > 0, linksAdded };
  },
});

export const hydrateFactIds = internalQuery({
  args: {
    userId: v.id("users"),
    ids: v.array(v.id("facts")),
  },
  handler: async (ctx, args) => {
    const docs = await Promise.all(args.ids.map((id) => ctx.db.get(id)));
    const owned = docs.filter(
      (doc): doc is NonNullable<typeof doc> =>
        doc !== null && doc.userId === args.userId,
    );
    return await Promise.all(owned.map((fact) => hydrateFact(ctx, fact)));
  },
});
