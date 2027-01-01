import type { Infer } from "convex/values";
import type { Expression, FilterBuilder, NamedTableInfo } from "convex/server";

import type { DataModel, Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  assertValidMemoryValidity,
  isMemoryRetrievable,
  normalizeForgetReason,
} from "../thoughts/memoryLifecycle";
import { extractEntityCandidates, normalizeEntityText } from "./entityMatch";
import { moveSelfLink, requireSelfEntity, selectsSelf } from "./identity";
import { CURRENT_EMBEDDING_MODEL } from "../thoughts/helpers";
import { matchesDomainFilter, normalizeDomainFilter } from "../memory/domains";
import {
  checkFactRules,
  MemoryRuleError,
  sortDueLast,
  splitPredicateYear,
} from "../memory/memoryRules";
import {
  entityKind,
  entitySelector,
  factSourceType,
  factValueInput,
} from "./validators";

export type EntityKind = Infer<typeof entityKind>;
export type EntitySelector = Infer<typeof entitySelector>;
export type FactValueInput = Infer<typeof factValueInput>;
export type FactSourceType = Infer<typeof factSourceType>;

export const MAX_FACT_SEARCH_LIMIT = 50;
export const DEFAULT_FACT_SEARCH_LIMIT = 10;
const ENTITY_NAME_MAX_CHARS = 200;
const ENTITY_KEY_MAX_CHARS = 160;
const FACT_TEXT_MAX_CHARS = 1_000;
const SOURCE_REF_MAX_CHARS = 500;
const BATCH_ID_MAX_CHARS = 160;
const PREDICATE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DERIVED_PREDICATES = new Set(["age", "current_age", "years_old"]);
// A secret's name anywhere in the predicate, except in names for things that
// are not themselves secret.
const SECRET_PREDICATE =
  /(?:^|_)(?:passwords?|api_?keys?|access_?tokens?|refresh_?tokens?|secrets?)(?!_(?:manager|policy|santa)(?:_|$))(?:_|$)/;

function boundedText(value: string, label: string, maxChars: number): string {
  const normalized = value.trim();
  if (!normalized || Array.from(normalized).length > maxChars) {
    throw new Error(`${label} must contain 1-${maxChars} characters`);
  }
  return normalized;
}

export function normalizeEntityDisplayName(name: string): string {
  return boundedText(name, "Entity name", ENTITY_NAME_MAX_CHARS);
}

export function normalizeEntityName(name: string): string {
  return normalizeEntityText(normalizeEntityDisplayName(name));
}

function slugifyEntityName(name: string): string {
  return normalizeEntityName(name)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

export function normalizeEntityKey(
  key: string | undefined,
  kind: EntityKind,
  name: string,
): string {
  const normalized = (key ?? `${kind}:${slugifyEntityName(name)}`)
    .trim()
    .normalize("NFKC")
    .toLocaleLowerCase("en-US");
  if (
    !normalized ||
    normalized.length > ENTITY_KEY_MAX_CHARS ||
    !/^[a-z][a-z0-9_-]*:[a-z0-9][a-z0-9._-]*$/.test(normalized)
  ) {
    throw new Error(
      "Entity key must look like person:zevin or organization:openai",
    );
  }
  // A generated key always carries its kind. A supplied one has to agree, or
  // the entity is stored under an identity that contradicts its own kind and
  // every later lookup for that key resolves confusingly.
  if (!normalized.startsWith(`${kind}:`)) {
    throw new Error(`Entity key must begin with its kind, like ${kind}:name`);
  }
  return normalized;
}

/** Why a predicate is never stored whatever its value, if it is not. */
export function forbiddenPredicate(
  raw: string,
): { kind: "derived" | "secret"; message: string } | undefined {
  // Judged by its words alone: "api-key", "apiKey" and "password_2025_2026" are
  // malformed predicates, but they still name a secret.
  const predicate = raw
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLocaleLowerCase("en-US")
    .replace(/\d+/g, "_")
    .replace(/[^a-z]+/g, "_")
    .replace(/^_|_$/g, "");
  if (DERIVED_PREDICATES.has(predicate)) {
    return {
      kind: "derived",
      message:
        "Do not store a derived age. Store date_of_birth only when the exact date was explicitly stated or confirmed.",
    };
  }
  if (SECRET_PREDICATE.test(predicate)) {
    return {
      kind: "secret",
      message: "Credentials and secrets must not be stored as facts",
    };
  }
  return undefined;
}

export function normalizePredicate(predicate: string): string {
  const normalized = predicate.trim().toLocaleLowerCase("en-US");
  if (!PREDICATE_PATTERN.test(normalized)) {
    throw new Error(
      "Predicate must be 2-64 lowercase letters, numbers, or underscores",
    );
  }
  const forbidden = forbiddenPredicate(predicate);
  if (forbidden) throw new Error(forbidden.message);
  return normalized;
}

export function normalizeIsoDate(value: string): string {
  const match = ISO_DATE_PATTERN.exec(value.trim());
  if (!match) throw new Error("Date facts must use YYYY-MM-DD");
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error("Date fact is not a real calendar date");
  }
  return `${yearText}-${monthText}-${dayText}`;
}

export function normalizeAliases(
  aliases: string[] | undefined,
  canonicalName: string,
): { aliases: string[]; normalizedAliases: string[] } {
  const byNormalized = new Map<string, string>();
  const canonicalNormalized = normalizeEntityName(canonicalName);
  for (const alias of aliases ?? []) {
    const cleaned = boundedText(alias, "Entity alias", ENTITY_NAME_MAX_CHARS);
    const normalized = normalizeEntityName(cleaned);
    if (normalized !== canonicalNormalized)
      byNormalized.set(normalized, cleaned);
  }
  return {
    aliases: [...byNormalized.values()].slice(0, 20),
    normalizedAliases: [...byNormalized.keys()].slice(0, 20),
  };
}

export async function resolveEntity(
  ctx: MutationCtx,
  userId: Id<"users">,
  selector: EntitySelector,
): Promise<Doc<"entities">> {
  // "me" is the account's linked person, never an entity named "Me".
  if (selectsSelf(selector)) return await requireSelfEntity(ctx, userId);
  const canonicalName = boundedText(
    selector.name,
    "Entity name",
    ENTITY_NAME_MAX_CHARS,
  );
  const normalizedName = normalizeEntityName(canonicalName);
  const key = normalizeEntityKey(selector.key, selector.kind, canonicalName);
  const incomingAliases = normalizeAliases(selector.aliases, canonicalName);
  const keyed = await findEntity(ctx, userId, { key });
  let existing = keyed;
  const nameDerived =
    key.replaceAll("_", "-") ===
    `${selector.kind}:${slugifyEntityName(canonicalName)}`;
  if (!selector.key || (!keyed && nameDerived)) {
    const candidates = await ctx.db
      .query("entities")
      .withIndex("by_userId_kind_normalizedName", (query) =>
        query.eq("userId", userId).eq("kind", selector.kind),
      )
      .take(ENTITY_ALIAS_SCAN_LIMIT + 1);
    if (candidates.length > ENTITY_ALIAS_SCAN_LIMIT) {
      throw new Error(
        "Too many profiles to check aliases safely; supply an explicit key",
      );
    }
    const matches = candidates.filter(
      (candidate) =>
        candidate.normalizedName === normalizedName ||
        candidate.normalizedAliases.includes(normalizedName),
    );
    if (
      matches.length > 1 ||
      (keyed && matches[0] && keyed._id !== matches[0]._id)
    ) {
      throw new Error(
        `Several entities match "${canonicalName}"; supply an explicit key`,
      );
    }
    if (keyed && !matches.length) {
      throw new Error(
        `The generated key for "${canonicalName}" is already in use; supply an explicit key`,
      );
    }
    existing = matches[0] ?? keyed;
    if (
      !existing &&
      candidates.some((candidate) =>
        incomingAliases.normalizedAliases.includes(candidate.normalizedName),
      )
    ) {
      throw new Error(
        `An alias for "${canonicalName}" names another profile; supply its explicit key or a distinct key for a namesake`,
      );
    }
  }

  if (existing) {
    if (existing.kind !== selector.kind) {
      throw new Error("Entity key is already assigned to a different kind");
    }
    const aliasMap = new Map<string, string>();
    existing.normalizedAliases.forEach((alias, index) =>
      aliasMap.set(alias, existing.aliases[index] ?? alias),
    );
    incomingAliases.normalizedAliases.forEach((alias, index) =>
      aliasMap.set(alias, incomingAliases.aliases[index] ?? alias),
    );
    aliasMap.delete(existing.normalizedName);
    if (
      existing.normalizedName !== normalizedName &&
      !aliasMap.has(normalizedName)
    ) {
      aliasMap.set(normalizedName, canonicalName);
    }
    const updatedAt = Date.now();
    await ctx.db.patch(existing._id, {
      aliases: [...aliasMap.values()].slice(0, 20),
      normalizedAliases: [...aliasMap.keys()].slice(0, 20),
      updatedAt,
    });
    return (await ctx.db.get(existing._id))!;
  }

  const entityId = await ctx.db.insert("entities", {
    userId,
    key,
    kind: selector.kind,
    canonicalName,
    normalizedName,
    ...incomingAliases,
  });
  return (await ctx.db.get(entityId))!;
}

// Written out so the compiler rejects the list when a kind is added to the
// validator without being added here.
const ENTITY_KINDS = Object.keys({
  person: true,
  organization: true,
  project: true,
  place: true,
  other: true,
} satisfies Record<EntityKind, true>) as EntityKind[];

// Alias matching scans the account's entities because normalizedAliases is an
// array field. Free at tens of entities. Above ~5,000, replace this with an
// entityAliases join table (one indexed row per alias).
const ENTITY_ALIAS_SCAN_LIMIT = 5_000;

export type EntityLookup =
  { name: string; kind?: EntityKind } | { key: string };

export type EntityMention = {
  /** The normalized text that matched, as it appeared among the candidates. */
  mention: string;
  entity: Doc<"entities">;
};

/**
 * Resolves the entities a list of names refers to, in the order the names
 * were given, one row per entity. Reads only.
 *
 * Canonical names go through `by_userId_kind_normalizedName`, one probe per
 * kind; names that miss are then matched against aliases with one bounded
 * scan shared by every miss. A name that matches nothing is simply absent
 * from the result — it is never created.
 *
 * A name can belong to several entities — a person and a project both called
 * Atlas, or an alias two people share — and every one of them is returned,
 * in kind order for canonical names. The read path has no way to tell which
 * one a query meant, so it serves all of them rather than guessing by kind.
 */
export async function findEntitiesNamed(
  ctx: QueryCtx,
  userId: Id<"users">,
  names: readonly string[],
): Promise<EntityMention[]> {
  const normalized = [
    ...new Set(
      names
        .map((name) => name.trim())
        .filter(
          (name) =>
            name.length > 0 && Array.from(name).length <= ENTITY_NAME_MAX_CHARS,
        )
        .map(normalizeEntityText)
        .filter((name) => name.length > 0),
    ),
  ];
  if (normalized.length === 0) return [];

  const found = new Map<string, Doc<"entities">[]>();
  await Promise.all(
    normalized.map(async (name) => {
      const byKind = await Promise.all(
        ENTITY_KINDS.map((kind) =>
          ctx.db
            .query("entities")
            .withIndex("by_userId_kind_normalizedName", (q) =>
              q
                .eq("userId", userId)
                .eq("kind", kind)
                .eq("normalizedName", name),
            )
            .collect(),
        ),
      );
      const hits = byKind.flat();
      if (hits.length > 0) found.set(name, hits);
    }),
  );

  const missing = new Set(normalized.filter((name) => !found.has(name)));
  if (missing.size > 0) {
    const entities = await ctx.db
      .query("entities")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .take(ENTITY_ALIAS_SCAN_LIMIT + 1);
    if (entities.length > ENTITY_ALIAS_SCAN_LIMIT) {
      // The bounded scan is a documented trade-off, not a silent one: past
      // the threshold an alias can go unresolved, and that is the trigger
      // for the join table described above.
      console.warn(
        `Entity alias scan truncated at ${ENTITY_ALIAS_SCAN_LIMIT} entities for one account; aliases beyond it will not resolve. Replace the scan with an entityAliases join table.`,
      );
      entities.length = ENTITY_ALIAS_SCAN_LIMIT;
    }
    for (const entity of entities) {
      for (const alias of entity.normalizedAliases) {
        if (!missing.has(alias)) continue;
        const hits = found.get(alias) ?? [];
        if (!hits.some((hit) => hit._id === entity._id)) hits.push(entity);
        found.set(alias, hits);
      }
    }
  }

  const seen = new Set<Id<"entities">>();
  const mentions: EntityMention[] = [];
  for (const name of normalized) {
    for (const entity of found.get(name) ?? []) {
      if (seen.has(entity._id)) continue;
      seen.add(entity._id);
      mentions.push({ mention: name, entity });
    }
  }
  return mentions;
}

/**
 * Read-only entity lookup by canonical name, alias, or key, scoped to one
 * account. Returns null on a miss and never writes.
 *
 * A name lookup must be unambiguous: when several entities answer to the
 * name, pass `kind` to pick one, or look up by key. Silently picking one
 * would hand a caller the wrong entity's facts, so the ambiguity is thrown.
 * `findEntitiesNamed` is the call for callers that want every match.
 *
 * This is the read path's resolver. `resolveEntity` is the write path's: it
 * inserts on a miss and patches aliases on a hit, so a read that used it would
 * create an entity for every unrecognised proper noun in a user's message.
 */
export async function findEntity(
  ctx: QueryCtx,
  userId: Id<"users">,
  lookup: EntityLookup,
): Promise<Doc<"entities"> | null> {
  if ("key" in lookup) {
    const key = lookup.key.trim().normalize("NFKC").toLocaleLowerCase("en-US");
    if (!key) return null;
    const direct = await ctx.db
      .query("entities")
      .withIndex("by_userId_and_key", (q) =>
        q.eq("userId", userId).eq("key", key),
      )
      .unique();
    if (direct) return direct;
    const redirect = await ctx.db
      .query("entityKeyRedirects")
      .withIndex("by_userId_and_key", (query) =>
        query.eq("userId", userId).eq("key", key),
      )
      .unique();
    if (!redirect) return null;
    const target = await ctx.db.get(redirect.entityId);
    return target?.userId === userId ? target : null;
  }
  const mentions = await findEntitiesNamed(ctx, userId, [lookup.name]);
  const hits = mentions
    .map((mention) => mention.entity)
    .filter(
      (entity) => lookup.kind === undefined || entity.kind === lookup.kind,
    );
  if (hits.length > 1) {
    throw new Error(
      `Several entities are named "${lookup.name.trim()}"; look up by key or kind`,
    );
  }
  return hits[0] ?? null;
}

function normalizeOptionalText(
  value: string | undefined,
  label: string,
  maxChars: number,
): string | undefined {
  return value === undefined ? undefined : boundedText(value, label, maxChars);
}

async function normalizeFactValue(
  ctx: MutationCtx,
  userId: Id<"users">,
  value: FactValueInput,
): Promise<Doc<"facts">["value"]> {
  switch (value.type) {
    case "text":
      return {
        type: "text",
        value: boundedText(value.value, "Fact value", FACT_TEXT_MAX_CHARS),
      };
    case "date":
      return { type: "date", value: normalizeIsoDate(value.value) };
    case "datetime":
      if (!Number.isFinite(value.value)) {
        throw new Error("Datetime fact must be a finite Unix timestamp");
      }
      return value;
    case "number":
      if (!Number.isFinite(value.value)) {
        throw new Error("Number fact must be finite");
      }
      return {
        ...value,
        unit: normalizeOptionalText(value.unit, "Fact unit", 80),
      };
    case "boolean":
      return value;
    case "entity": {
      const entity = await resolveEntity(ctx, userId, value.entity);
      return { type: "entity", entityId: entity._id };
    }
  }
}

export function factValueKey(value: Doc<"facts">["value"]): string {
  switch (value.type) {
    case "entity":
      return `entity:${value.entityId}`;
    case "number":
      return `number:${value.value}:${value.unit ?? ""}`;
    default:
      return `${value.type}:${String(value.value).normalize("NFKC").toLocaleLowerCase("en-US")}`;
  }
}

export function displayFactValue(
  value: Doc<"facts">["value"],
  objectEntity: Doc<"entities"> | null,
): string {
  switch (value.type) {
    case "entity":
      return objectEntity?.canonicalName ?? "Unknown entity";
    case "datetime":
      return new Date(value.value).toISOString();
    case "number":
      return `${value.value}${value.unit ? ` ${value.unit}` : ""}`;
    case "boolean":
      return value.value ? "yes" : "no";
    default:
      return value.value;
  }
}

export function predicateLabel(predicate: string): string {
  return predicate.replaceAll("_", " ");
}

export function buildFactText(
  subject: Pick<Doc<"entities">, "key" | "canonicalName" | "aliases">,
  predicate: string,
  value: Doc<"facts">["value"],
  objectEntity: Pick<Doc<"entities">, "key" | "canonicalName" | "aliases"> | null,
  period?: string,
): { statement: string; searchText: string } {
  const displayedValue = `${displayFactValue(value, objectEntity as Doc<"entities"> | null)}${period ? ` (${period})` : ""}`;
  const statement = `${subject.canonicalName} — ${predicateLabel(predicate)}: ${displayedValue}.`;
  const searchText = [
    subject.key,
    subject.canonicalName,
    ...subject.aliases,
    predicate,
    predicateLabel(predicate),
    displayedValue,
    objectEntity?.key,
    ...(objectEntity?.aliases ?? []),
  ]
    .filter((item): item is string => Boolean(item))
    .join(" ");
  return { statement, searchText };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The last instant of the UTC day `ms` falls on. Validity windows exclude
 * `validTo`, so an end date stored as midnight would drop the fact a day early
 * and one stored as the next midnight would read back as the wrong date.
 */
export function endOfDay(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS + DAY_MS - 1;
}

/**
 * What an ending is about to overwrite. A second ending of the same fact (a
 * new end date, or ended early) keeps the first record, so undo returns to the
 * fact as it was before either.
 */
export function endingRecord(
  fact: Doc<"facts">,
  kind: "ended" | "retracted",
  recordedAt: number,
): NonNullable<Doc<"facts">["ending"]> {
  const original = fact.ending ?? {
    previousValidFrom: fact.validFrom,
    previousValidTo: fact.validTo,
    previousChangeReason: fact.changeReason,
  };
  return { ...original, kind, recordedAt };
}

export function isFactActive(fact: Doc<"facts">, at = Date.now()): boolean {
  return (
    fact.status === "current" &&
    (fact.validFrom === undefined || fact.validFrom <= at) &&
    (fact.validTo === undefined || at < fact.validTo)
  );
}

/**
 * Returns whether a fact may be returned by a read.
 *
 * Structured facts and narrative memories share one retrievability rule, so
 * this adapts the fact shape onto `isMemoryRetrievable` rather than restating
 * it. Keeping two copies is what allowed the same retracted-as-history defect
 * to ship in both paths independently.
 */
export function isFactRetrievable(
  fact: Doc<"facts">,
  includeHistorical: boolean | undefined,
  at = Date.now(),
): boolean {
  return isMemoryRetrievable(
    {
      memoryStatus: fact.status,
      validFrom: fact.validFrom,
      validTo: fact.validTo,
    },
    includeHistorical,
    at,
  );
}

type FactFilterBuilder = FilterBuilder<NamedTableInfo<DataModel, "facts">>;

/**
 * Express current business-time validity inside the Convex query so `take`
 * counts retrievable rows rather than candidates later discarded in memory.
 */
function currentFactValidityFilter(
  q: FactFilterBuilder,
  activeAt: number,
): Expression<boolean> {
  const validFrom = q.field("validFrom");
  const validTo = q.field("validTo");
  return q.and(
    q.or(
      q.eq(validFrom, undefined),
      q.lte(validFrom as Expression<number>, activeAt),
    ),
    q.or(
      q.eq(validTo, undefined),
      q.gt(validTo as Expression<number>, activeAt),
    ),
  );
}

export type RememberFactArgs = {
  subject: EntitySelector;
  predicate: string;
  value: FactValueInput;
  sourceType: FactSourceType;
  sourceRef?: string;
  observedAt?: number;
  batchId?: string;
  isCore?: boolean;
  validFrom?: number;
  validTo?: number;
  cardinality?: "single" | "multiple";
  changeKind?: "changed" | "corrected";
  changeReason?: string;
  domains?: string[];
  reviewAt?: number;
};

/**
 * Drops validity dates that only restate the period. Kept, they would hide a
 * yearly total from recall the day the year ended.
 */
function withoutPeriodWindow(
  args: RememberFactArgs,
  period: string,
): RememberFactArgs {
  const start = Date.UTC(Number(period), 0, 1);
  const end = Date.UTC(Number(period) + 1, 0, 1);
  const within = (at: number | undefined) =>
    at === undefined || (at >= start && at <= end);
  return within(args.validFrom) && within(args.validTo)
    ? { ...args, validFrom: undefined, validTo: undefined }
    : args;
}

export async function rememberFact(
  ctx: MutationCtx,
  userId: Id<"users">,
  input: RememberFactArgs,
) {
  assertValidMemoryValidity(input);
  const { predicate: basePredicate, period } = splitPredicateYear(
    input.predicate,
  );
  const args = period ? withoutPeriodWindow(input, period) : input;
  if (args.observedAt !== undefined && !Number.isFinite(args.observedAt)) {
    throw new Error("observedAt must be a finite timestamp");
  }
  if (args.reviewAt !== undefined && !Number.isFinite(args.reviewAt)) {
    throw new Error("reviewAt must be a finite timestamp");
  }
  const subject = await resolveEntity(ctx, userId, args.subject);
  const predicate = normalizePredicate(basePredicate);
  const ruleViolation = checkFactRules(
    {
      predicate,
      value:
        args.value.type === "entity" ? { type: "entity" } : args.value,
    },
    { credentials: false },
  );
  if (ruleViolation) {
    throw new MemoryRuleError(ruleViolation);
  }
  if (predicate === "date_of_birth" && args.value.type !== "date") {
    throw new Error("date_of_birth must use an exact date value");
  }
  const normalizedDomains = normalizeDomainFilter(args.domains);
  const value = await normalizeFactValue(ctx, userId, args.value);
  const objectEntity =
    value.type === "entity" ? await ctx.db.get(value.entityId) : null;
  if (objectEntity && objectEntity.userId !== userId) {
    throw new Error("Fact value entity is unavailable");
  }
  const { statement, searchText } = buildFactText(
    subject,
    predicate,
    value,
    objectEntity,
    period,
  );
  const sourceRef = normalizeOptionalText(
    args.sourceRef,
    "Source reference",
    SOURCE_REF_MAX_CHARS,
  );
  const batchId = normalizeOptionalText(
    args.batchId,
    "Batch id",
    BATCH_ID_MAX_CHARS,
  );
  const changeReason = normalizeOptionalText(
    args.changeReason,
    "Change reason",
    500,
  );

  const current = (
    await ctx.db
      .query("facts")
      .withIndex("by_userId_subject_predicate_status", (q) =>
        q
          .eq("userId", userId)
          .eq("subjectEntityId", subject._id)
          .eq("predicate", predicate)
          .eq("status", "current"),
      )
      .collect()
  ).filter((fact) => fact.period === period);
  const valueKey = factValueKey(value);
  const duplicate = current.find(
    (fact) =>
      factValueKey(fact.value) === valueKey &&
      (isFactActive(fact) ||
        (fact.validFrom === args.validFrom && fact.validTo === args.validTo)),
  );
  if (duplicate) {
    // "My lease ends June 30" about a lease already stored: the value is not
    // new, but the end date is. The fact stays current until then.
    // A plain date arrives as midnight and means that whole day; any other time
    // is a cutoff the caller chose, and is kept exactly.
    const statedEnd =
      args.validTo !== undefined && args.validTo % DAY_MS === 0
        ? endOfDay(args.validTo)
        : args.validTo;
    const endsAt =
      statedEnd !== undefined &&
      statedEnd > Date.now() &&
      isFactActive(duplicate) &&
      statedEnd !== duplicate.validTo &&
      args.validTo !== duplicate.validTo
        ? statedEnd
        : undefined;
    await ctx.db.patch(duplicate._id, {
      ...(endsAt === undefined
        ? {}
        : {
            validTo: endsAt,
            changeReason: changeReason ?? duplicate.changeReason,
            ending: endingRecord(duplicate, "ended", Date.now()),
          }),
      isCore: args.isCore ?? duplicate.isCore,
      sourceType: args.sourceType,
      sourceRef: sourceRef ?? duplicate.sourceRef,
      observedAt: args.observedAt ?? duplicate.observedAt,
      batchId: batchId ?? duplicate.batchId,
      confidence: 1,
      statement,
      searchText,
      domains: normalizedDomains ?? duplicate.domains,
      reviewAt: args.reviewAt ?? duplicate.reviewAt,
      updatedAt: Date.now(),
    });
    return {
      factId: duplicate._id,
      statement,
      operation:
        endsAt === undefined ? ("noop" as const) : ("end_scheduled" as const),
      searchText,
      // A repeat write can widen the subject's aliases, and a fact stored while
      // the embedding provider was down has no vector yet. Either way the stored
      // embedding no longer describes `searchText`.
      needsEmbedding:
        duplicate.embedding === undefined ||
        duplicate.embeddingModel !== CURRENT_EMBEDDING_MODEL ||
        duplicate.searchText !== searchText,
    };
  }

  const cardinality = args.cardinality ?? "single";
  const now = Date.now();
  // A fact whose stated end date has passed was retired by that date, not by
  // this value, and keeps its own reason.
  const affected =
    cardinality === "single"
      ? current.filter(
          (fact) =>
            !(fact.ending && fact.validTo !== undefined && fact.validTo <= now),
        )
      : [];
  const factId = await ctx.db.insert("facts", {
    userId,
    subjectEntityId: subject._id,
    predicate,
    period,
    value,
    statement,
    searchText,
    sourceType: args.sourceType,
    sourceRef,
    observedAt: args.observedAt,
    batchId,
    confidence: 1,
    isCore: args.isCore,
    validFrom: args.validFrom,
    validTo: args.validTo,
    cardinality,
    status: "current",
    supersedes:
      affected.length > 0 ? affected.map((fact) => fact._id) : undefined,
    changeReason,
    domains: normalizedDomains,
    reviewAt: args.reviewAt,
  });

  for (const prior of affected) {
    const corrected = args.changeKind === "corrected";
    const validTo =
      !corrected &&
      args.validFrom !== undefined &&
      prior.validTo === undefined &&
      (prior.validFrom === undefined || prior.validFrom < args.validFrom)
        ? args.validFrom
        : prior.validTo;
    await ctx.db.patch(prior._id, {
      status: corrected ? "retracted" : "superseded",
      supersededAt: now,
      supersededBy: factId,
      ending: undefined,
      changeReason:
        changeReason ??
        (corrected ? "Earlier fact was corrected" : "Fact changed"),
      ...(corrected
        ? { validFrom: undefined, validTo: undefined }
        : validTo === undefined
          ? {}
          : { validTo }),
    });
  }

  return {
    factId,
    statement,
    operation:
      affected.length === 0
        ? ("stored" as const)
        : args.changeKind === "corrected"
          ? ("corrected" as const)
          : ("superseded" as const),
    searchText,
    needsEmbedding: true,
  };
}

export type RememberFactResult = Awaited<ReturnType<typeof rememberFact>>;

/**
 * Attaches the embedding of `searchText` to a fact, but only while that is
 * still the text the fact carries. Embedding happens in an action after the
 * fact has committed, so a rewrite of the same fact in between would otherwise
 * end up tagged with a vector describing text it no longer holds. A superseded
 * or retracted fact keeps its embedding: historical recall needs it, and at
 * this volume dropping it saves nothing.
 */
export async function setFactEmbedding(
  ctx: MutationCtx,
  factId: Id<"facts">,
  searchText: string,
  embedding: number[],
  embeddingModel?: string,
): Promise<boolean> {
  const fact = await ctx.db.get(factId);
  if (fact === null || fact.searchText !== searchText) return false;
  await ctx.db.patch(factId, {
    embedding,
    ...(embeddingModel !== undefined ? { embeddingModel } : {}),
  });
  return true;
}

export async function hydrateFact(ctx: QueryCtx, fact: Doc<"facts">) {
  const [subject, objectEntity] = await Promise.all([
    ctx.db.get(fact.subjectEntityId),
    fact.value.type === "entity" ? ctx.db.get(fact.value.entityId) : null,
  ]);
  return {
    id: fact._id,
    statement: fact.statement,
    subject:
      subject === null
        ? null
        : {
            id: subject._id,
            key: subject.key,
            kind: subject.kind,
            name: subject.canonicalName,
            aliases: subject.aliases,
          },
    predicate: fact.predicate,
    period: fact.period,
    value:
      fact.value.type === "entity"
        ? {
            type: "entity" as const,
            entity:
              objectEntity === null
                ? null
                : {
                    id: objectEntity._id,
                    key: objectEntity.key,
                    kind: objectEntity.kind,
                    name: objectEntity.canonicalName,
                    aliases: objectEntity.aliases,
                  },
          }
        : fact.value,
    sourceType: fact.sourceType,
    sourceRef: fact.sourceRef,
    observedAt: fact.observedAt,
    batchId: fact.batchId,
    confidence: fact.confidence,
    isCore: fact.isCore ?? false,
    validFrom: fact.validFrom,
    validTo: fact.validTo,
    cardinality: fact.cardinality,
    status: fact.status,
    supersededAt: fact.supersededAt,
    supersededBy: fact.supersededBy,
    supersedes: fact.supersedes,
    changeReason: fact.changeReason,
    // Set when the fact was ended, or given an end date, with no replacement.
    ...(fact.ending?.kind === "ended" ? { ended: true as const } : {}),
    domains: fact.domains,
    reviewAt: fact.reviewAt,
    createdAt: fact._creationTime,
    updatedAt: fact.updatedAt,
  };
}

export type HydratedFact = Awaited<ReturnType<typeof hydrateFact>>;

/**
 * Hydrates the facts among `ids` that belong to `userId` and that a read may
 * return, preserving the order of `ids`. This is the post-filter behind the
 * vector path: a vector index can filter on `userId` but not on the optional
 * lifecycle fields, so ownership is re-checked and lifecycle applied here.
 */
export async function getRetrievableFacts(
  ctx: QueryCtx,
  userId: Id<"users">,
  ids: Id<"facts">[],
  options: {
    includeHistorical?: boolean;
    activeAt?: number;
    domains?: readonly string[];
  } = {},
) {
  const activeAt = options.activeAt ?? Date.now();
  const domainFilter = normalizeDomainFilter(options.domains);
  const docs = await Promise.all(ids.map((id) => ctx.db.get(id)));
  const retrievable = docs.filter(
    (fact): fact is Doc<"facts"> =>
      fact !== null &&
      fact.userId === userId &&
      isFactRetrievable(fact, options.includeHistorical, activeAt) &&
      matchesDomainFilter(fact.domains, domainFilter),
  );
  return await Promise.all(retrievable.map((fact) => hydrateFact(ctx, fact)));
}

export async function listFacts(
  ctx: QueryCtx,
  userId: Id<"users">,
  options: {
    limit?: number;
    includeHistorical?: boolean;
    coreOnly?: boolean;
  } = {},
) {
  const requested = options.limit ?? DEFAULT_FACT_SEARCH_LIMIT;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error("Fact limit must be a positive integer");
  }
  const limit = Math.min(requested, MAX_FACT_SEARCH_LIMIT);
  const activeAt = Date.now();
  let selected: Doc<"facts">[];
  if (options.includeHistorical) {
    selected = options.coreOnly
      ? await ctx.db
          .query("facts")
          .withIndex("by_userId_and_isCore", (q) =>
            q.eq("userId", userId).eq("isCore", true),
          )
          .order("desc")
          .filter((q) => q.neq(q.field("status"), "retracted"))
          .take(limit)
      : await ctx.db
          .query("facts")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .order("desc")
          .filter((q) => q.neq(q.field("status"), "retracted"))
          .take(limit);
  } else {
    selected = options.coreOnly
      ? await ctx.db
          .query("facts")
          .withIndex("by_userId_isCore_status", (q) =>
            q.eq("userId", userId).eq("isCore", true).eq("status", "current"),
          )
          .order("desc")
          .filter((q) => currentFactValidityFilter(q, activeAt))
          .take(limit)
      : await ctx.db
          .query("facts")
          .withIndex("by_userId_and_status", (q) =>
            q.eq("userId", userId).eq("status", "current"),
          )
          .order("desc")
          .filter((q) => currentFactValidityFilter(q, activeAt))
          .take(limit);
  }
  return await Promise.all(selected.map((fact) => hydrateFact(ctx, fact)));
}

/** Current facts loaded per named entity before ranking; more is ignored. */
const EXACT_FACTS_PER_ENTITY = 50;
const RECALL_QUERY_MAX_CHARS = 12_000;

export function termsOf(text: string): Set<string> {
  return new Set(
    text
      .normalize("NFKC")
      .toLocaleLowerCase("en-US")
      .split(/[^\p{L}\p{N}]+/u)
      .filter((term) => term.length >= 2),
  );
}

/**
 * How many of a fact's own terms the query mentions. A prefix counts once
 * both sides are four characters long, so "directly" reaches "direct line"
 * and "payments" reaches "payment". The subject's name is in every one of its
 * facts, so it cannot separate them; the predicate and value can.
 */
export function queryOverlap(
  fact: Doc<"facts">,
  queryTerms: Set<string>,
): number {
  let overlap = 0;
  for (const term of termsOf(fact.searchText)) {
    for (const queryTerm of queryTerms) {
      if (
        term === queryTerm ||
        (term.length >= 4 &&
          queryTerm.length >= 4 &&
          (term.startsWith(queryTerm) || queryTerm.startsWith(term)))
      ) {
        overlap += 1;
        break;
      }
    }
  }
  return overlap;
}

export type ExactFactResult = Awaited<ReturnType<typeof hydrateFact>> & {
  /** The entity the query named, and the text it named it by. */
  matchedEntity: { name: string; mention: string };
};

/**
 * Current facts about the entities a query names by exact name or alias.
 *
 * This is the exact tier of `recall_context`: a query that names a known
 * thing gets that thing's facts ahead of whatever ranked highest. Names are
 * extracted without a model call (`extractEntityCandidates`), resolved
 * without writing (`findEntitiesNamed`), and each entity's current facts
 * are ordered by how much of their wording the query mentions, core first
 * among ties, newest last of all. Several named entities share the limit in
 * turn, so one entity with many facts cannot crowd out another.
 *
 * Only current facts are served here, whatever the caller's historical
 * setting: history reaches the window through the relevance tier, as before.
 */
export async function recallExactFacts(
  ctx: QueryCtx,
  userId: Id<"users">,
  query: string,
  options: { limit?: number; domains?: readonly string[] } = {},
): Promise<ExactFactResult[]> {
  const cleanedQuery = boundedText(
    query,
    "Recall query",
    RECALL_QUERY_MAX_CHARS,
  );
  const requested = options.limit ?? DEFAULT_FACT_SEARCH_LIMIT;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error("Exact recall limit must be a positive integer");
  }
  const limit = Math.min(requested, MAX_FACT_SEARCH_LIMIT);
  const domainFilter = normalizeDomainFilter(options.domains);
  const activeAt = Date.now();

  const mentions = await findEntitiesNamed(
    ctx,
    userId,
    extractEntityCandidates(cleanedQuery),
  );
  if (mentions.length === 0) return [];

  const queryTerms = termsOf(cleanedQuery);
  const rankedPerEntity = await Promise.all(
    mentions.map(async ({ mention, entity }) => {
      const facts = await ctx.db
        .query("facts")
        .withIndex("by_userId_subject_predicate_status", (q) =>
          q.eq("userId", userId).eq("subjectEntityId", entity._id),
        )
        // Status sits behind predicate in the index, so it is filtered here
        // rather than probed: the window must hold current facts, not
        // whatever history happens to sort first.
        .filter((q) => q.eq(q.field("status"), "current"))
        .take(EXACT_FACTS_PER_ENTITY);
      const ranked = facts
        .filter(
          (fact) =>
            isFactRetrievable(fact, false, activeAt) &&
            matchesDomainFilter(fact.domains, domainFilter),
        )
        .map((fact) => ({
          fact,
          overlap: queryOverlap(fact, queryTerms),
          matchedEntity: { name: entity.canonicalName, mention },
        }))
        .sort(
          (a, b) =>
            b.overlap - a.overlap ||
            Number(b.fact.isCore ?? false) - Number(a.fact.isCore ?? false) ||
            b.fact._creationTime - a.fact._creationTime,
        );
      return sortDueLast(ranked, (item) => item.fact.reviewAt, activeAt);
    }),
  );

  const selected: (typeof rankedPerEntity)[number] = [];
  for (
    let round = 0;
    selected.length < limit &&
    rankedPerEntity.some((ranked) => round < ranked.length);
    round += 1
  ) {
    for (const ranked of rankedPerEntity) {
      if (selected.length >= limit) break;
      const next = ranked[round];
      if (next) selected.push(next);
    }
  }

  return await Promise.all(
    selected.map(async ({ fact, matchedEntity }) => ({
      ...(await hydrateFact(ctx, fact)),
      matchedEntity,
    })),
  );
}

/**
 * Validates and bounds a fact search request. Shared by the keyword query and
 * the fused action so both reject the same input the same way, before an
 * embedding call is spent on it.
 */
export function normalizeFactSearch(
  query: string,
  limit: number | undefined,
): { query: string; limit: number } {
  const cleanedQuery = boundedText(query, "Fact search query", 12_000);
  const requested = limit ?? DEFAULT_FACT_SEARCH_LIMIT;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error("Fact search limit must be a positive integer");
  }
  return {
    query: cleanedQuery,
    limit: Math.min(requested, MAX_FACT_SEARCH_LIMIT),
  };
}

/**
 * Keyword search over `searchText`. Semantic recall lives in `actions.ts`
 * (`hybridSearchFacts`), which fuses this with a vector search. This remains
 * the path for callers that cannot spend an embedding call, and the fallback
 * when the embedding provider is unavailable.
 */
export async function searchFacts(
  ctx: QueryCtx,
  userId: Id<"users">,
  query: string,
  options: {
    limit?: number;
    includeHistorical?: boolean;
    activeAt?: number;
    domains?: readonly string[];
  } = {},
) {
  const { query: cleanedQuery, limit } = normalizeFactSearch(
    query,
    options.limit,
  );
  const activeAt = options.activeAt ?? Date.now();
  const domainFilter = normalizeDomainFilter(options.domains);
  const takeLimit = domainFilter ? Math.min(limit * 4, 200) : limit;
  const raw = await ctx.db
    .query("facts")
    .withSearchIndex("by_searchText", (q) => {
      const search = q.search("searchText", cleanedQuery).eq("userId", userId);
      return options.includeHistorical
        ? search
        : search.eq("status", "current");
    })
    .filter((q) =>
      options.includeHistorical
        ? q.neq(q.field("status"), "retracted")
        : currentFactValidityFilter(q, activeAt),
    )
    .take(takeLimit);
  const selected = raw
    .filter((fact) => matchesDomainFilter(fact.domains, domainFilter))
    .slice(0, limit);
  const hydrated = await Promise.all(
    selected.map((fact) => hydrateFact(ctx, fact)),
  );
  return sortDueLast(hydrated, (fact) => fact.reviewAt, activeAt);
}

/**
 * Deletes a set of facts in one mutation and repairs the supersession links
 * that would otherwise point at a missing id. Supersession only ever happens
 * within one subject and predicate, so the links declared on each row are the
 * complete set of neighbours to repair; links between two facts in the same
 * doomed set need nothing.
 *
 * As with thoughts, a predecessor keeps its retired status and only loses its
 * `supersededBy` pointer: forgetting a successor is not an undo of the change
 * it recorded. A successor drops the forgotten id from `supersedes`.
 */
async function deleteFactsWithLinkRepair(
  ctx: MutationCtx,
  userId: Id<"users">,
  facts: Array<Doc<"facts">>,
) {
  const doomed = new Set<Id<"facts">>(facts.map((fact) => fact._id));
  const detachedPredecessors = new Set<Id<"facts">>();
  const detachedSuccessors = new Set<Id<"facts">>();

  for (const fact of facts) {
    for (const previousId of fact.supersedes ?? []) {
      if (doomed.has(previousId)) continue;
      const previous = await ctx.db.get(previousId);
      if (
        previous &&
        previous.userId === userId &&
        previous.supersededBy === fact._id
      ) {
        await ctx.db.patch(previousId, { supersededBy: undefined });
        detachedPredecessors.add(previousId);
      }
    }
    if (fact.supersededBy !== undefined && !doomed.has(fact.supersededBy)) {
      // Re-read each time: two doomed facts can share one successor, and the
      // second repair must see the first's patch.
      const successor = await ctx.db.get(fact.supersededBy);
      if (
        successor &&
        successor.userId === userId &&
        successor.supersedes?.includes(fact._id)
      ) {
        const remaining = successor.supersedes.filter(
          (other) => other !== fact._id,
        );
        await ctx.db.patch(successor._id, {
          supersedes: remaining.length > 0 ? remaining : undefined,
        });
        detachedSuccessors.add(successor._id);
      }
    }
  }

  for (const fact of facts) {
    await ctx.db.delete(fact._id);
  }

  return {
    detachedPredecessors: [...detachedPredecessors],
    detachedSuccessors: [...detachedSuccessors],
  };
}

/**
 * Hard-deletes one fact. Retraction marks a fact never-true and keeps it;
 * forgetting is for a fact that should not be in storage at all, so the row
 * goes and the reason is echoed back rather than recorded. Any status can be
 * forgotten. The subject entity is left in place: it may anchor other facts,
 * and an entity is an identity rather than a claim — use `forgetEntity` when
 * the entity itself is what should never have been stored.
 */
export async function forgetFact(
  ctx: MutationCtx,
  userId: Id<"users">,
  factId: Id<"facts">,
  reason: string,
) {
  const fact = await ctx.db.get(factId);
  if (!fact || fact.userId !== userId) {
    throw new Error("Fact not found");
  }
  const normalizedReason = normalizeForgetReason(reason);
  const { detachedPredecessors, detachedSuccessors } =
    await deleteFactsWithLinkRepair(ctx, userId, [fact]);
  return {
    factId,
    reason: normalizedReason,
    detachedPredecessors,
    detachedSuccessor: detachedSuccessors[0],
  };
}

/** Upper bound on facts one `forgetEntity` mutation deletes. */
export const FORGET_ENTITY_BATCH_LIMIT = 100;

/**
 * Hard-deletes an entity together with every fact that mentions it, up to
 * `batchSize` facts per call. The caller loops until `done`.
 *
 * Facts whose subject is the entity go with it: they are claims about
 * something that must not remain in storage. Entity-valued facts on other
 * subjects that point at the entity are deleted too, not detached. Their
 * `statement` and `searchText` are generated from the entity's name and
 * aliases, so a detached fact would keep the forgotten name searchable, and a
 * relationship fact whose object is gone states nothing. The subject and
 * predicate of each such fact are returned so the caller can restate the
 * relationship against a different object if that is what the user wants.
 *
 * Both fact sets come from indexes (`by_userId_subject_predicate_status` and
 * `by_userId_and_valueEntityId`), so a call reads only what it deletes plus
 * one probe per index, and its write count is bounded by `batchSize` plus the
 * link repairs those rows need. The entity row itself is deleted only in the
 * batch that finds nothing left.
 *
 * Forgetting the account's own person leaves "me" unset: later first-person
 * facts ask who the user is instead of recreating the record.
 */
export async function forgetEntity(
  ctx: MutationCtx,
  userId: Id<"users">,
  entityId: Id<"entities">,
  reason: string,
  batchSize: number = FORGET_ENTITY_BATCH_LIMIT,
) {
  const entity = await ctx.db.get(entityId);
  if (!entity || entity.userId !== userId) {
    throw new Error("Entity not found");
  }
  const normalizedReason = normalizeForgetReason(reason);
  if (
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > FORGET_ENTITY_BATCH_LIMIT
  ) {
    throw new Error(
      `Forget batch size must be an integer from 1 to ${FORGET_ENTITY_BATCH_LIMIT}`,
    );
  }

  // Unlinked in the first batch, not the last, so a "my ..." fact written while
  // a long forget is still running cannot land back on the entity.
  await moveSelfLink(ctx, userId, entityId, undefined);

  const subjectQuery = () =>
    ctx.db
      .query("facts")
      .withIndex("by_userId_subject_predicate_status", (q) =>
        q.eq("userId", userId).eq("subjectEntityId", entityId),
      );
  const referencingQuery = () =>
    ctx.db
      .query("facts")
      .withIndex("by_userId_and_valueEntityId", (q) =>
        q.eq("userId", userId).eq("value.entityId", entityId),
      );

  const subjectFacts = await subjectQuery().take(batchSize);
  const subjectFactIds = new Set(subjectFacts.map((fact) => fact._id));
  const remaining = batchSize - subjectFacts.length;
  // A self-referential fact sits in both indexes; it is counted once, as a
  // subject fact. Anything the filter drops here is still deleted, since it
  // was already fetched under the subject index or will be next batch.
  const referencingFacts =
    remaining > 0
      ? (await referencingQuery().take(remaining)).filter(
          (fact) => !subjectFactIds.has(fact._id),
        )
      : [];

  const { detachedPredecessors, detachedSuccessors } =
    await deleteFactsWithLinkRepair(ctx, userId, [
      ...subjectFacts,
      ...referencingFacts,
    ]);

  // Reads inside a mutation see its own writes, so this is the post-delete
  // state. The entity row goes only once nothing references it: an
  // interrupted run leaves a findable entity a later call can finish, never a
  // headless set of facts.
  const [moreSubject, moreReferencing] = await Promise.all([
    subjectQuery().first(),
    referencingQuery().first(),
  ]);
  const done = moreSubject === null && moreReferencing === null;
  if (done) {
    const links = await ctx.db
      .query("thoughtLinks")
      .withIndex("by_userId_and_entityId", (q) =>
        q.eq("userId", userId).eq("entityId", entityId),
      )
      .collect();
    for (const link of links) {
      await ctx.db.delete(link._id);
    }
    const redirects = await ctx.db
      .query("entityKeyRedirects")
      .withIndex("by_userId_and_entityId", (query) =>
        query.eq("userId", userId).eq("entityId", entityId),
      )
      .collect();
    for (const redirect of redirects) await ctx.db.delete(redirect._id);
    await ctx.db.delete(entityId);
  }

  return {
    done,
    entityId,
    key: entity.key,
    reason: normalizedReason,
    deletedSubjectFactIds: subjectFacts.map((fact) => fact._id),
    deletedReferencingFacts: referencingFacts.map((fact) => ({
      factId: fact._id,
      subjectEntityId: fact.subjectEntityId,
      predicate: fact.predicate,
    })),
    detachedPredecessors,
    detachedSuccessors,
  };
}
