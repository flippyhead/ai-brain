/**
 * Which person entity is the account owner ("me").
 *
 * The link is one id on the account's `memorySettings` row. It is only ever
 * written by an explicit choice (`manage_identity`, or "This is me" on a
 * profile), never inferred from a name: an account can hold several records
 * that look like its owner, and a wrong guess would file every "my ..." fact
 * under somebody else.
 *
 * "me" is resolved through that link, not through the entities table, so an
 * entity that merely happens to be named "Me" is never picked up by accident.
 */
import { ConvexError } from "convex/values";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { DEFAULT_MEMORY_DOMAINS } from "../memory/domains";
import { normalizeEntityText } from "./entityMatch";

const SELF_KEYS = new Set(["me", "person:me"]);
const SELF_NAMES = new Set(["me", "myself", "i"]);

export const ME_NOT_SET_MESSAGE =
  '"Me" is not linked to a person in this account yet. Ask the user which person record is them, link it with manage_identity, then send this again.';

/** True for the words that stand for the account owner rather than name someone. */
export function isSelfWord(name: string): boolean {
  return SELF_NAMES.has(normalizeEntityText(name));
}

/**
 * Whether a selector means the account owner. An explicit key for someone
 * else always wins over the name.
 */
export function selectsSelf(selector: {
  key?: string;
  kind: string;
  name: string;
}): boolean {
  if (selector.kind !== "person") return false;
  const key = selector.key?.trim().normalize("NFKC").toLocaleLowerCase("en-US");
  return key ? SELF_KEYS.has(key) : isSelfWord(selector.name);
}

async function readSettings(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("memorySettings")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();
}

/**
 * The account's own person entity, or null when none is linked. A link that no
 * longer points at a person this account owns reads as unset.
 */
export async function getSelfEntity(
  ctx: QueryCtx,
  userId: Id<"users">,
): Promise<Doc<"entities"> | null> {
  const settings = await readSettings(ctx, userId);
  if (!settings?.selfEntityId) return null;
  const entity = await ctx.db.get(settings.selfEntityId);
  return entity && entity.userId === userId && entity.kind === "person"
    ? entity
    : null;
}

export async function requireSelfEntity(
  ctx: QueryCtx,
  userId: Id<"users">,
): Promise<Doc<"entities">> {
  const self = await getSelfEntity(ctx, userId);
  // ConvexError, because production redacts the message of a plain Error and
  // the caller needs to know what to do next.
  if (!self) throw new ConvexError(ME_NOT_SET_MESSAGE);
  return self;
}

export async function setSelfEntity(
  ctx: MutationCtx,
  userId: Id<"users">,
  entityId: Id<"entities">,
): Promise<Doc<"entities">> {
  const entity = await ctx.db.get(entityId);
  if (!entity || entity.userId !== userId) {
    throw new ConvexError("Person not found");
  }
  if (entity.kind !== "person") {
    throw new ConvexError('Only a person can be "me"');
  }
  const settings = await readSettings(ctx, userId);
  const updatedAt = Date.now();
  if (settings) {
    await ctx.db.patch(settings._id, { selfEntityId: entityId, updatedAt });
  } else {
    await ctx.db.insert("memorySettings", {
      userId,
      domains: [...DEFAULT_MEMORY_DOMAINS],
      selfEntityId: entityId,
      updatedAt,
    });
  }
  return entity;
}

/**
 * Moves the link when `from` stops existing: to the surviving profile on a
 * merge, or to nothing when the entity is forgotten. A no-op unless `from` is
 * the linked entity (or is omitted, which clears whatever is linked).
 */
export async function moveSelfLink(
  ctx: MutationCtx,
  userId: Id<"users">,
  from: Id<"entities"> | undefined,
  to: Id<"entities"> | undefined,
): Promise<boolean> {
  const settings = await readSettings(ctx, userId);
  if (!settings?.selfEntityId) return false;
  if (from !== undefined && settings.selfEntityId !== from) return false;
  await ctx.db.patch(settings._id, {
    selfEntityId: to,
    updatedAt: Date.now(),
  });
  return true;
}

export type SelfCandidate = {
  id: Id<"entities">;
  key: string;
  name: string;
  aliases: string[];
  /** A few current facts, so the user can tell duplicates apart. */
  facts: string[];
};

const MAX_SELF_CANDIDATES = 8;
const CANDIDATE_FACTS = 3;
const CANDIDATE_PERSON_SCAN = 500;
const CANDIDATE_FACT_SCAN = 200;

export async function describeSelfCandidates(
  ctx: QueryCtx,
  userId: Id<"users">,
  entities: readonly Doc<"entities">[],
): Promise<SelfCandidate[]> {
  return await Promise.all(
    entities.slice(0, MAX_SELF_CANDIDATES).map(async (entity) => {
      const facts = await ctx.db
        .query("facts")
        .withIndex("by_userId_subject_predicate_status", (q) =>
          q.eq("userId", userId).eq("subjectEntityId", entity._id),
        )
        .filter((q) => q.eq(q.field("status"), "current"))
        .take(CANDIDATE_FACTS);
      return {
        id: entity._id,
        key: entity.key,
        name: entity.canonicalName,
        aliases: entity.aliases,
        facts: facts.map((fact) => fact.statement),
      };
    }),
  );
}

function namesOf(entity: Doc<"entities">): string[] {
  return [entity.normalizedName, ...entity.normalizedAliases];
}

async function listPeople(ctx: QueryCtx, userId: Id<"users">) {
  return await ctx.db
    .query("entities")
    .withIndex("by_userId_kind_normalizedName", (q) =>
      q.eq("userId", userId).eq("kind", "person"),
    )
    .take(CANDIDATE_PERSON_SCAN);
}

/**
 * People the user might be, best first, for them to choose from: anyone
 * carrying the account's own name, then anyone literally called "me", then
 * whoever recent facts are mostly about. Suggestions only; nothing is linked.
 */
export async function suggestSelfEntities(
  ctx: QueryCtx,
  userId: Id<"users">,
): Promise<Doc<"entities">[]> {
  const [account, people, recentFacts] = await Promise.all([
    ctx.db.get(userId),
    listPeople(ctx, userId),
    ctx.db
      .query("facts")
      .withIndex("by_userId_and_status", (q) =>
        q.eq("userId", userId).eq("status", "current"),
      )
      .order("desc")
      .take(CANDIDATE_FACT_SCAN),
  ]);
  const accountName = account?.name ? normalizeEntityText(account.name) : "";
  const factCounts = new Map<Id<"entities">, number>();
  for (const fact of recentFacts) {
    factCounts.set(
      fact.subjectEntityId,
      (factCounts.get(fact.subjectEntityId) ?? 0) + 1,
    );
  }
  const rank = (entity: Doc<"entities">) =>
    (accountName && namesOf(entity).includes(accountName) ? 2 : 0) +
    (namesOf(entity).some((name) => SELF_NAMES.has(name)) ? 1 : 0);
  return people
    .sort(
      (a, b) =>
        rank(b) - rank(a) ||
        (factCounts.get(b._id) ?? 0) - (factCounts.get(a._id) ?? 0) ||
        a.canonicalName.localeCompare(b.canonicalName),
    )
    .slice(0, MAX_SELF_CANDIDATES);
}

/** People whose name matches exactly, and others who share part of the name. */
export async function findPeopleLike(
  ctx: QueryCtx,
  userId: Id<"users">,
  name: string,
): Promise<{ exact: Doc<"entities">[]; similar: Doc<"entities">[] }> {
  const wanted = normalizeEntityText(name);
  const wantedWords = new Set(wanted.split(" ").filter((w) => w.length > 1));
  const people = await listPeople(ctx, userId);
  const exact = people.filter((person) => namesOf(person).includes(wanted));
  const similar = people.filter(
    (person) =>
      !exact.includes(person) &&
      namesOf(person).some((candidate) =>
        candidate.split(" ").some((word) => wantedWords.has(word)),
      ),
  );
  return { exact, similar };
}
