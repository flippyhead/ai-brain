import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  isMemoryActive,
  isMemoryRetrievable,
} from "../thoughts/memoryLifecycle";
import { normalizeEntityText } from "./entityMatch";
import { getSelfEntity, moveSelfLink } from "./identity";
import {
  buildFactText,
  factValueKey,
  findEntitiesNamed,
  hydrateFact,
  isFactActive,
  isFactRetrievable,
  normalizeAliases,
  normalizeEntityDisplayName,
  normalizeEntityName,
  type EntityKind,
  type HydratedFact,
} from "./model";

const MAX_DIRECTORY_ENTITIES = 500;
const MAX_DIRECTORY_FACTS = 500;
const MAX_DIRECTORY_THOUGHT_LINKS = 2_000;
const MAX_DIRECTORY_PERSON_NOTES = 100;
const MAX_DIRECTORY_RECENT_THOUGHTS = 100;
const MAX_PROFILE_THOUGHT_LINKS = 100;
const MAX_PROFILE_SEARCH_HITS = 40;
const MAX_PROFILE_SEARCH_TERMS = 4;
const MAX_PROFILE_PERSON_NOTES = 100;
const MAX_PROFILE_RECENT_THOUGHTS = 100;
const MIN_CONTENT_SEARCH_CHARS = 3;

export type EntityDirectoryEntry = {
  id: Id<"entities">;
  key: string;
  kind: EntityKind;
  canonicalName: string;
  normalizedName: string;
  aliases: string[];
  factCount: number;
  referencingFactCount: number;
  linkedThoughtCount: number;
  mentionCount: number;
  lastActivityAt: number;
};

export type UntrackedPersonEntry = {
  name: string;
  normalizedName: string;
  mentionCount: number;
  lastActivityAt: number;
};

export type EntityDirectory = {
  entities: EntityDirectoryEntry[];
  untrackedPeople: UntrackedPersonEntry[];
};

export type ProfileThoughtMatchReason = "linked" | "tagged" | "mentioned";

export type ProfileThought = {
  _id: Id<"thoughts">;
  _creationTime: number;
  content: string;
  metadata: Doc<"thoughts">["metadata"];
  memoryStatus?: Doc<"thoughts">["memoryStatus"];
  isCore?: boolean;
  domains?: string[];
  validFrom?: number;
  validTo?: number;
  reviewAt?: number;
  matchReason: ProfileThoughtMatchReason;
};

export type EntitySummary = {
  id: Id<"entities">;
  key: string;
  kind: EntityKind;
  canonicalName: string;
  aliases: string[];
};

export type EntityProfile = {
  entity: EntitySummary | null;
  /** Whether this is the person linked as the account owner. */
  isMe: boolean;
  lookupName: string;
  subjectFacts: HydratedFact[];
  referencingFacts: HydratedFact[];
  thoughts: ProfileThought[];
  alternateMatches: EntitySummary[];
};

export type FactReembedItem = {
  factId: Id<"facts">;
  searchText: string;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWholeTerm(content: string, term: string): boolean {
  const normalizedTerm = normalizeEntityText(term);
  if (normalizedTerm.length < MIN_CONTENT_SEARCH_CHARS) return false;
  const normalizedContent = normalizeEntityText(content);
  const pattern = new RegExp(
    `(?:^|[^a-z0-9])${escapeRegExp(normalizedTerm)}(?:$|[^a-z0-9])`,
  );
  return pattern.test(normalizedContent);
}

function toEntitySummary(entity: Doc<"entities">): EntitySummary {
  return {
    id: entity._id,
    key: entity.key,
    kind: entity.kind,
    canonicalName: entity.canonicalName,
    aliases: entity.aliases,
  };
}

function sortProfileFacts(facts: HydratedFact[]): HydratedFact[] {
  return [...facts].sort((a, b) => {
    const aCurrent = a.status === "current" ? 1 : 0;
    const bCurrent = b.status === "current" ? 1 : 0;
    if (aCurrent !== bCurrent) return bCurrent - aCurrent;
    const aCore = a.isCore ? 1 : 0;
    const bCore = b.isCore ? 1 : 0;
    if (aCore !== bCore) return bCore - aCore;
    return b.createdAt - a.createdAt;
  });
}

const MATCH_REASON_RANK: Record<ProfileThoughtMatchReason, number> = {
  linked: 3,
  tagged: 2,
  mentioned: 1,
};

/**
 * Lists all canonical entities for the web People / Entities directory along
 * with activity counts and untracked people discovered in recent person notes.
 * Every read is strictly bounded to stay well below Convex's query read limit.
 */
export async function listEntitiesForWeb(
  ctx: QueryCtx,
  userId: Id<"users">,
): Promise<EntityDirectory> {
  const activeAt = Date.now();
  const [entities, facts, thoughtLinks, personNotes, recentThoughts] =
    await Promise.all([
      ctx.db
        .query("entities")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(MAX_DIRECTORY_ENTITIES),
      ctx.db
        .query("facts")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(MAX_DIRECTORY_FACTS),
      ctx.db
        .query("thoughtLinks")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(MAX_DIRECTORY_THOUGHT_LINKS),
      ctx.db
        .query("thoughts")
        .withIndex("by_userId_and_type", (q) =>
          q.eq("userId", userId).eq("metadata.type", "person_note"),
        )
        .order("desc")
        .take(MAX_DIRECTORY_PERSON_NOTES),
      ctx.db
        .query("thoughts")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .order("desc")
        .take(MAX_DIRECTORY_RECENT_THOUGHTS),
    ]);

  const entryById = new Map<Id<"entities">, EntityDirectoryEntry>();
  const personIdsByNormalizedName = new Map<string, Set<Id<"entities">>>();
  const linkedThoughtsByEntity = new Map<Id<"entities">, Set<Id<"thoughts">>>();
  const mentionedThoughtsByEntity = new Map<
    Id<"entities">,
    Set<Id<"thoughts">>
  >();

  for (const entity of entities) {
    entryById.set(entity._id, {
      id: entity._id,
      key: entity.key,
      kind: entity.kind,
      canonicalName: entity.canonicalName,
      normalizedName: entity.normalizedName,
      aliases: entity.aliases,
      factCount: 0,
      referencingFactCount: 0,
      linkedThoughtCount: 0,
      mentionCount: 0,
      lastActivityAt: entity.updatedAt ?? entity._creationTime,
    });
    if (entity.kind === "person") {
      for (const normalized of [
        entity.normalizedName,
        ...entity.normalizedAliases,
      ]) {
        const set = personIdsByNormalizedName.get(normalized) ?? new Set();
        set.add(entity._id);
        personIdsByNormalizedName.set(normalized, set);
      }
    }
  }

  for (const fact of facts) {
    if (!isFactActive(fact, activeAt)) continue;
    const activityAt = fact.updatedAt ?? fact._creationTime;
    const subjectEntry = entryById.get(fact.subjectEntityId);
    if (subjectEntry) {
      subjectEntry.factCount += 1;
      subjectEntry.lastActivityAt = Math.max(
        subjectEntry.lastActivityAt,
        activityAt,
      );
    }
    if (
      fact.value.type === "entity" &&
      fact.value.entityId !== fact.subjectEntityId
    ) {
      const objectEntry = entryById.get(fact.value.entityId);
      if (objectEntry) {
        objectEntry.referencingFactCount += 1;
        objectEntry.lastActivityAt = Math.max(
          objectEntry.lastActivityAt,
          activityAt,
        );
      }
    }
  }

  for (const link of thoughtLinks) {
    const entry = entryById.get(link.entityId);
    if (!entry) continue;
    const seen = linkedThoughtsByEntity.get(link.entityId) ?? new Set();
    if (!seen.has(link.thoughtId)) {
      seen.add(link.thoughtId);
      linkedThoughtsByEntity.set(link.entityId, seen);
      entry.linkedThoughtCount += 1;
    }
    entry.lastActivityAt = Math.max(entry.lastActivityAt, link.createdAt);
  }

  const sampledThoughts = new Map<Id<"thoughts">, Doc<"thoughts">>();
  for (const thought of [...personNotes, ...recentThoughts]) {
    sampledThoughts.set(thought._id, thought);
  }

  const untrackedByNormalized = new Map<string, UntrackedPersonEntry>();
  for (const thought of sampledThoughts.values()) {
    if (!isMemoryActive(thought, activeAt)) continue;
    const activityAt = thought.updatedAt ?? thought._creationTime;
    const seenUntrackedInThought = new Set<string>();
    for (const rawPerson of thought.metadata.people) {
      const displayName = rawPerson.trim();
      const normalized = normalizeEntityText(displayName);
      if (!normalized) continue;
      const matchedEntityIds = personIdsByNormalizedName.get(normalized);
      if (matchedEntityIds && matchedEntityIds.size > 0) {
        for (const entityId of matchedEntityIds) {
          const entry = entryById.get(entityId);
          if (!entry) continue;
          const linked = linkedThoughtsByEntity.get(entityId);
          if (linked?.has(thought._id)) continue;
          const seen = mentionedThoughtsByEntity.get(entityId) ?? new Set();
          if (!seen.has(thought._id)) {
            seen.add(thought._id);
            mentionedThoughtsByEntity.set(entityId, seen);
            entry.mentionCount += 1;
            entry.lastActivityAt = Math.max(entry.lastActivityAt, activityAt);
          }
        }
        continue;
      }
      if (seenUntrackedInThought.has(normalized)) continue;
      seenUntrackedInThought.add(normalized);
      const existing = untrackedByNormalized.get(normalized);
      if (existing) {
        existing.mentionCount += 1;
        existing.lastActivityAt = Math.max(existing.lastActivityAt, activityAt);
      } else {
        untrackedByNormalized.set(normalized, {
          name: displayName,
          normalizedName: normalized,
          mentionCount: 1,
          lastActivityAt: activityAt,
        });
      }
    }
  }

  const sortedEntities = [...entryById.values()].sort((a, b) => {
    const aTotal =
      a.factCount +
      a.referencingFactCount +
      a.linkedThoughtCount +
      a.mentionCount;
    const bTotal =
      b.factCount +
      b.referencingFactCount +
      b.linkedThoughtCount +
      b.mentionCount;
    if (aTotal !== bTotal) return bTotal - aTotal;
    return a.canonicalName.localeCompare(b.canonicalName);
  });

  const sortedUntracked = [...untrackedByNormalized.values()].sort((a, b) => {
    if (a.mentionCount !== b.mentionCount) {
      return b.mentionCount - a.mentionCount;
    }
    return a.name.localeCompare(b.name);
  });

  return {
    entities: sortedEntities,
    untrackedPeople: sortedUntracked,
  };
}

/**
 * Loads everything known about an entity (by id or name): structured facts
 * about it, facts on other entities that point to it, and all connected
 * thoughts (explicitly linked, tagged in `metadata.people`, or mentioned by
 * whole name/alias in thought content).
 */
export async function getEntityProfile(
  ctx: QueryCtx,
  userId: Id<"users">,
  args: {
    entityId?: Id<"entities">;
    name?: string;
    includeHistorical?: boolean;
  },
): Promise<EntityProfile | null> {
  const activeAt = Date.now();
  const includeHistorical = args.includeHistorical ?? false;

  let entity: Doc<"entities"> | null = null;
  let alternateMatches: Doc<"entities">[] = [];
  let lookupName = args.name?.trim() ?? "";

  if (args.entityId) {
    const doc = await ctx.db.get(args.entityId);
    if (!doc || doc.userId !== userId) return null;
    entity = doc;
    lookupName = doc.canonicalName;
  } else if (lookupName) {
    const mentions = await findEntitiesNamed(ctx, userId, [lookupName]);
    const matched = mentions.map((m) => m.entity);
    if (matched.length > 0) {
      const people = matched.filter((e) => e.kind === "person");
      entity = people.length === 1 ? people[0]! : matched[0]!;
      alternateMatches = matched.filter((e) => e._id !== entity!._id);
      lookupName = entity.canonicalName;
    }
  } else {
    return null;
  }

  let subjectFacts: HydratedFact[] = [];
  let referencingFacts: HydratedFact[] = [];
  const thoughtById = new Map<Id<"thoughts">, Doc<"thoughts">>();
  const reasonByThoughtId = new Map<
    Id<"thoughts">,
    ProfileThoughtMatchReason
  >();

  const recordThought = (
    thought: Doc<"thoughts"> | null,
    reason: ProfileThoughtMatchReason,
  ) => {
    if (!thought || thought.userId !== userId) return;
    if (!isMemoryRetrievable(thought, includeHistorical, activeAt)) return;
    const existingReason = reasonByThoughtId.get(thought._id);
    if (
      !existingReason ||
      MATCH_REASON_RANK[reason] > MATCH_REASON_RANK[existingReason]
    ) {
      reasonByThoughtId.set(thought._id, reason);
    }
    thoughtById.set(thought._id, thought);
  };

  if (entity) {
    const targetEntity = entity;
    const [rawSubjectFacts, rawReferencingFacts, links] = await Promise.all([
      ctx.db
        .query("facts")
        .withIndex("by_userId_subject_predicate_status", (q) =>
          q.eq("userId", userId).eq("subjectEntityId", targetEntity._id),
        )
        .collect(),
      ctx.db
        .query("facts")
        .withIndex("by_userId_and_valueEntityId", (q) =>
          q.eq("userId", userId).eq("value.entityId", targetEntity._id),
        )
        .collect(),
      ctx.db
        .query("thoughtLinks")
        .withIndex("by_userId_and_entityId", (q) =>
          q.eq("userId", userId).eq("entityId", targetEntity._id),
        )
        .order("desc")
        .take(MAX_PROFILE_THOUGHT_LINKS),
    ]);

    const subjectFactIds = new Set(rawSubjectFacts.map((fact) => fact._id));
    const retrievableSubject = rawSubjectFacts.filter((fact) =>
      isFactRetrievable(fact, includeHistorical, activeAt),
    );
    const retrievableReferencing = rawReferencingFacts.filter(
      (fact) =>
        !subjectFactIds.has(fact._id) &&
        isFactRetrievable(fact, includeHistorical, activeAt),
    );

    const [hydratedSubject, hydratedReferencing, linkedThoughts] =
      await Promise.all([
        Promise.all(retrievableSubject.map((fact) => hydrateFact(ctx, fact))),
        Promise.all(
          retrievableReferencing.map((fact) => hydrateFact(ctx, fact)),
        ),
        Promise.all(links.map((link) => ctx.db.get(link.thoughtId))),
      ]);

    subjectFacts = sortProfileFacts(hydratedSubject);
    referencingFacts = sortProfileFacts(hydratedReferencing);
    for (const thought of linkedThoughts) {
      recordThought(thought, "linked");
    }
  }

  const normalizedNameSet = new Set<string>();
  const searchTerms: string[] = [];
  const addTerm = (raw: string) => {
    const cleaned = raw.trim();
    const normalized = normalizeEntityText(cleaned);
    if (!normalized) return;
    if (!normalizedNameSet.has(normalized)) {
      normalizedNameSet.add(normalized);
      if (
        normalized.length >= MIN_CONTENT_SEARCH_CHARS &&
        searchTerms.length < MAX_PROFILE_SEARCH_TERMS
      ) {
        searchTerms.push(cleaned);
      }
    }
  };

  if (entity) {
    addTerm(entity.canonicalName);
    for (const alias of entity.aliases) addTerm(alias);
  } else {
    addTerm(lookupName);
  }

  const shouldScanPersonNotes = !entity || entity.kind === "person";
  const [searchBatches, personNotes, recentThoughts] = await Promise.all([
    Promise.all(
      searchTerms.map((term) =>
        ctx.db
          .query("thoughts")
          .withSearchIndex("by_content", (q) =>
            q.search("content", term).eq("userId", userId),
          )
          .take(MAX_PROFILE_SEARCH_HITS),
      ),
    ),
    shouldScanPersonNotes
      ? ctx.db
          .query("thoughts")
          .withIndex("by_userId_and_type", (q) =>
            q.eq("userId", userId).eq("metadata.type", "person_note"),
          )
          .order("desc")
          .take(MAX_PROFILE_PERSON_NOTES)
      : Promise.resolve([]),
    shouldScanPersonNotes
      ? ctx.db
          .query("thoughts")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .order("desc")
          .take(MAX_PROFILE_RECENT_THOUGHTS)
      : Promise.resolve([]),
  ]);

  const isTaggedInPeople = (thought: Doc<"thoughts">): boolean =>
    thought.metadata.people.some((p) =>
      normalizedNameSet.has(normalizeEntityText(p)),
    );

  for (const batch of searchBatches) {
    for (const thought of batch) {
      if (isTaggedInPeople(thought)) {
        recordThought(thought, "tagged");
      } else if (
        searchTerms.some((term) => containsWholeTerm(thought.content, term))
      ) {
        recordThought(thought, "mentioned");
      }
    }
  }

  for (const thought of [...personNotes, ...recentThoughts]) {
    if (isTaggedInPeople(thought)) {
      recordThought(thought, "tagged");
    }
  }

  const thoughts: ProfileThought[] = [...thoughtById.values()]
    .sort((a, b) => b._creationTime - a._creationTime)
    .map((thought) => ({
      _id: thought._id,
      _creationTime: thought._creationTime,
      content: thought.content,
      metadata: thought.metadata,
      memoryStatus: thought.memoryStatus,
      isCore: thought.isCore,
      domains: thought.domains,
      validFrom: thought.validFrom,
      validTo: thought.validTo,
      reviewAt: thought.reviewAt,
      matchReason: reasonByThoughtId.get(thought._id) ?? "mentioned",
    }));

  const self = entity ? await getSelfEntity(ctx, userId) : null;
  return {
    entity: entity ? toEntitySummary(entity) : null,
    isMe: self !== null && self._id === entity?._id,
    lookupName,
    subjectFacts,
    referencingFacts,
    thoughts,
    alternateMatches: alternateMatches.map(toEntitySummary),
  };
}

/**
 * Updates an entity's canonical name and aliases, and refreshes `statement`
 * and `searchText` on all facts that reference it.
 */
export async function updateEntityDetails(
  ctx: MutationCtx,
  userId: Id<"users">,
  args: {
    entityId: Id<"entities">;
    canonicalName: string;
    aliases: string[];
  },
): Promise<{
  entity: EntitySummary;
  updatedFacts: number;
  factsToReembed: FactReembedItem[];
}> {
  const existing = await ctx.db.get(args.entityId);
  if (!existing || existing.userId !== userId) {
    throw new Error("Entity not found");
  }

  const canonicalName = normalizeEntityDisplayName(args.canonicalName);
  const normalizedName = normalizeEntityName(canonicalName);
  const { aliases, normalizedAliases } = normalizeAliases(
    args.aliases,
    canonicalName,
  );
  const now = Date.now();

  await ctx.db.patch(existing._id, {
    canonicalName,
    normalizedName,
    aliases,
    normalizedAliases,
    updatedAt: now,
  });
  const updated = (await ctx.db.get(existing._id))!;

  const [subjectFacts, referencingFacts] = await Promise.all([
    ctx.db
      .query("facts")
      .withIndex("by_userId_subject_predicate_status", (q) =>
        q.eq("userId", userId).eq("subjectEntityId", existing._id),
      )
      .collect(),
    ctx.db
      .query("facts")
      .withIndex("by_userId_and_valueEntityId", (q) =>
        q.eq("userId", userId).eq("value.entityId", existing._id),
      )
      .collect(),
  ]);

  const seenFactIds = new Set<Id<"facts">>();
  const factsToReembed: FactReembedItem[] = [];
  let updatedFacts = 0;

  for (const fact of [...subjectFacts, ...referencingFacts]) {
    if (seenFactIds.has(fact._id)) continue;
    seenFactIds.add(fact._id);

    const subject =
      fact.subjectEntityId === updated._id
        ? updated
        : await ctx.db.get(fact.subjectEntityId);
    if (!subject) continue;

    const objectEntity =
      fact.value.type === "entity"
        ? fact.value.entityId === updated._id
          ? updated
          : await ctx.db.get(fact.value.entityId)
        : null;

    const { statement, searchText } = buildFactText(
      subject,
      fact.predicate,
      fact.value,
      objectEntity,
      fact.period,
    );
    const searchTextChanged = fact.searchText !== searchText;
    if (fact.statement !== statement || searchTextChanged) {
      await ctx.db.patch(fact._id, {
        statement,
        searchText,
        ...(searchTextChanged
          ? { embedding: undefined, embeddingModel: undefined }
          : {}),
        updatedAt: now,
      });
      updatedFacts += 1;
      if (searchTextChanged) {
        factsToReembed.push({ factId: fact._id, searchText });
      }
    }
  }

  return {
    entity: toEntitySummary(updated),
    updatedFacts,
    factsToReembed,
  };
}

/**
 * Merges a duplicate `sourceEntityId` into `targetEntityId`:
 * - Adds source's canonical name and aliases onto target
 * - Re-points all subject facts, referencing facts, and thoughtLinks to target
 * - Marks identical current facts as superseded rather than duplicating them
 * - Rebuilds `statement` and `searchText` on affected facts
 * - Moves the account's "me" link to target when it pointed at source
 * - Deletes the source entity row
 */
export async function mergeEntitiesModel(
  ctx: MutationCtx,
  userId: Id<"users">,
  args: {
    sourceEntityId: Id<"entities">;
    targetEntityId: Id<"entities">;
  },
): Promise<{
  targetEntityId: Id<"entities">;
  targetName: string;
  movedSubjectFacts: number;
  deduplicatedFacts: number;
  movedReferencingFacts: number;
  movedThoughtLinks: number;
  factsToReembed: FactReembedItem[];
}> {
  if (args.sourceEntityId === args.targetEntityId) {
    throw new Error("Cannot merge an entity into itself");
  }
  const [source, target] = await Promise.all([
    ctx.db.get(args.sourceEntityId),
    ctx.db.get(args.targetEntityId),
  ]);
  if (!source || source.userId !== userId) {
    throw new Error("Source entity not found");
  }
  if (!target || target.userId !== userId) {
    throw new Error("Target entity not found");
  }
  if (source.kind !== target.kind) {
    throw new Error("Only entities of the same kind can be merged");
  }

  const now = Date.now();
  const mergedAliases = normalizeAliases(
    [...target.aliases, source.canonicalName, ...source.aliases],
    target.canonicalName,
  );
  await ctx.db.patch(target._id, {
    aliases: mergedAliases.aliases,
    normalizedAliases: mergedAliases.normalizedAliases,
    updatedAt: now,
  });
  const updatedTarget = (await ctx.db.get(target._id))!;

  const [
    targetSubjectFacts,
    targetReferencingFacts,
    sourceSubjectFacts,
    sourceReferencingFacts,
    sourceLinks,
    targetLinks,
  ] = await Promise.all([
    ctx.db
      .query("facts")
      .withIndex("by_userId_subject_predicate_status", (q) =>
        q.eq("userId", userId).eq("subjectEntityId", target._id),
      )
      .collect(),
    ctx.db
      .query("facts")
      .withIndex("by_userId_and_valueEntityId", (q) =>
        q.eq("userId", userId).eq("value.entityId", target._id),
      )
      .collect(),
    ctx.db
      .query("facts")
      .withIndex("by_userId_subject_predicate_status", (q) =>
        q.eq("userId", userId).eq("subjectEntityId", source._id),
      )
      .collect(),
    ctx.db
      .query("facts")
      .withIndex("by_userId_and_valueEntityId", (q) =>
        q.eq("userId", userId).eq("value.entityId", source._id),
      )
      .collect(),
    ctx.db
      .query("thoughtLinks")
      .withIndex("by_userId_and_entityId", (q) =>
        q.eq("userId", userId).eq("entityId", source._id),
      )
      .collect(),
    ctx.db
      .query("thoughtLinks")
      .withIndex("by_userId_and_entityId", (q) =>
        q.eq("userId", userId).eq("entityId", target._id),
      )
      .collect(),
  ]);

  const factsToReembed: FactReembedItem[] = [];
  const reembedSet = new Set<Id<"facts">>();
  const queueReembed = (factId: Id<"facts">, searchText: string) => {
    if (reembedSet.has(factId)) return;
    reembedSet.add(factId);
    factsToReembed.push({ factId, searchText });
  };

  // Refresh searchText on target's pre-existing facts so searching the merged
  // entity's name finds them immediately.
  const processedFactIds = new Set<Id<"facts">>();
  for (const fact of [...targetSubjectFacts, ...targetReferencingFacts]) {
    if (processedFactIds.has(fact._id)) continue;
    processedFactIds.add(fact._id);
    const updatedValue =
      fact.value.type === "entity" && fact.value.entityId === source._id
        ? ({ type: "entity", entityId: target._id } as const)
        : fact.value;
    const subject =
      fact.subjectEntityId === target._id
        ? updatedTarget
        : await ctx.db.get(fact.subjectEntityId);
    if (!subject) continue;
    const objectEntity =
      updatedValue.type === "entity"
        ? updatedValue.entityId === target._id
          ? updatedTarget
          : await ctx.db.get(updatedValue.entityId)
        : null;
    const { statement, searchText } = buildFactText(
      subject,
      fact.predicate,
      updatedValue,
      objectEntity,
      fact.period,
    );
    const valueChanged =
      fact.value.type === "entity" && fact.value.entityId === source._id;
    const searchTextChanged = fact.searchText !== searchText;
    if (valueChanged || fact.statement !== statement || searchTextChanged) {
      await ctx.db.patch(fact._id, {
        ...(valueChanged ? { value: updatedValue } : {}),
        statement,
        searchText,
        ...(searchTextChanged
          ? { embedding: undefined, embeddingModel: undefined }
          : {}),
        updatedAt: now,
      });
      if (searchTextChanged) {
        queueReembed(fact._id, searchText);
      }
    }
  }

  // Track current subject facts on target to avoid duplicating claims whose
  // validity window is already covered by a target fact.
  const validityWindowCovers = (
    outer: { validFrom?: number; validTo?: number },
    inner: { validFrom?: number; validTo?: number },
  ): boolean => {
    const startCovered =
      outer.validFrom === undefined ||
      (inner.validFrom !== undefined && outer.validFrom <= inner.validFrom);
    const endCovered =
      outer.validTo === undefined ||
      (inner.validTo !== undefined && outer.validTo >= inner.validTo);
    return startCovered && endCovered;
  };

  const targetCurrentFacts = targetSubjectFacts
    .filter((fact) => fact.status === "current")
    .map((fact) => ({
      id: fact._id,
      predicate: fact.predicate,
      period: fact.period,
      valueKey: factValueKey(
        fact.value.type === "entity" && fact.value.entityId === source._id
          ? { type: "entity", entityId: target._id }
          : fact.value,
      ),
      validFrom: fact.validFrom,
      validTo: fact.validTo,
    }));

  let movedSubjectFacts = 0;
  let deduplicatedFacts = 0;

  for (const fact of sourceSubjectFacts) {
    processedFactIds.add(fact._id);
    const updatedValue =
      fact.value.type === "entity" && fact.value.entityId === source._id
        ? ({ type: "entity", entityId: target._id } as const)
        : fact.value;
    const objectEntity =
      updatedValue.type === "entity"
        ? updatedValue.entityId === target._id
          ? updatedTarget
          : await ctx.db.get(updatedValue.entityId)
        : null;
    const { statement, searchText } = buildFactText(
      updatedTarget,
      fact.predicate,
      updatedValue,
      objectEntity,
      fact.period,
    );

    const valueKey = factValueKey(updatedValue);
    const searchTextChanged = fact.searchText !== searchText;
    const staleEmbeddingPatch = searchTextChanged
      ? { embedding: undefined, embeddingModel: undefined }
      : {};
    const duplicateTarget =
      fact.status === "current"
        ? targetCurrentFacts.find(
            (existing) =>
              existing.predicate === fact.predicate &&
              existing.period === fact.period &&
              existing.valueKey === valueKey &&
              validityWindowCovers(existing, fact),
          )
        : undefined;

    if (duplicateTarget) {
      await ctx.db.patch(fact._id, {
        subjectEntityId: target._id,
        value: updatedValue,
        statement,
        searchText,
        ...staleEmbeddingPatch,
        status: "superseded",
        supersededAt: now,
        supersededBy: duplicateTarget.id,
        changeReason: "Merged from duplicate entity",
        updatedAt: now,
      });
      deduplicatedFacts += 1;
    } else {
      await ctx.db.patch(fact._id, {
        subjectEntityId: target._id,
        value: updatedValue,
        statement,
        searchText,
        ...staleEmbeddingPatch,
        updatedAt: now,
      });
      movedSubjectFacts += 1;
      if (fact.status === "current") {
        targetCurrentFacts.push({
          id: fact._id,
          predicate: fact.predicate,
          period: fact.period,
          valueKey,
          validFrom: fact.validFrom,
          validTo: fact.validTo,
        });
      }
    }
    if (searchTextChanged) {
      queueReembed(fact._id, searchText);
    }
  }

  let movedReferencingFacts = 0;
  for (const fact of sourceReferencingFacts) {
    if (processedFactIds.has(fact._id)) continue;
    processedFactIds.add(fact._id);
    const subject =
      fact.subjectEntityId === target._id
        ? updatedTarget
        : await ctx.db.get(fact.subjectEntityId);
    if (!subject) continue;
    const updatedValue = { type: "entity" as const, entityId: target._id };
    const { statement, searchText } = buildFactText(
      subject,
      fact.predicate,
      updatedValue,
      updatedTarget,
      fact.period,
    );
    const searchTextChanged = fact.searchText !== searchText;
    await ctx.db.patch(fact._id, {
      value: updatedValue,
      statement,
      searchText,
      ...(searchTextChanged
        ? { embedding: undefined, embeddingModel: undefined }
        : {}),
      updatedAt: now,
    });
    movedReferencingFacts += 1;
    if (searchTextChanged) {
      queueReembed(fact._id, searchText);
    }
  }

  const existingTargetThoughtIds = new Set(
    targetLinks.map((link) => link.thoughtId),
  );
  let movedThoughtLinks = 0;
  for (const link of sourceLinks) {
    if (existingTargetThoughtIds.has(link.thoughtId)) {
      await ctx.db.delete(link._id);
    } else {
      existingTargetThoughtIds.add(link.thoughtId);
      await ctx.db.patch(link._id, { entityId: target._id });
      movedThoughtLinks += 1;
    }
  }

  const redirects = await ctx.db
    .query("entityKeyRedirects")
    .withIndex("by_userId_and_entityId", (query) =>
      query.eq("userId", userId).eq("entityId", source._id),
    )
    .collect();
  for (const redirect of redirects) {
    await ctx.db.patch(redirect._id, { entityId: target._id });
  }
  await ctx.db.insert("entityKeyRedirects", {
    userId,
    key: source.key,
    entityId: target._id,
  });
  await moveSelfLink(ctx, userId, source._id, target._id);
  await ctx.db.delete(source._id);

  return {
    targetEntityId: target._id,
    targetName: updatedTarget.canonicalName,
    movedSubjectFacts,
    deduplicatedFacts,
    movedReferencingFacts,
    movedThoughtLinks,
    factsToReembed,
  };
}
