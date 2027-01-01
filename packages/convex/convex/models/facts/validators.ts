import { v } from "convex/values";

export const entityKind = v.union(
  v.literal("person"),
  v.literal("organization"),
  v.literal("project"),
  v.literal("place"),
  v.literal("other"),
);

export const entitySelector = v.object({
  key: v.optional(v.string()),
  kind: entityKind,
  name: v.string(),
  aliases: v.optional(v.array(v.string())),
});

export const factValueInput = v.union(
  v.object({ type: v.literal("text"), value: v.string() }),
  v.object({ type: v.literal("date"), value: v.string() }),
  v.object({ type: v.literal("datetime"), value: v.number() }),
  v.object({
    type: v.literal("number"),
    value: v.number(),
    unit: v.optional(v.string()),
  }),
  v.object({ type: v.literal("boolean"), value: v.boolean() }),
  v.object({ type: v.literal("entity"), entity: entitySelector }),
);

export const factSourceType = v.union(
  v.literal("user_stated"),
  v.literal("user_confirmed"),
);

/** Arguments of a fact write, shared by the MCP action and internal callers. */
export const rememberFactArgs = {
  subject: entitySelector,
  predicate: v.string(),
  value: factValueInput,
  sourceType: factSourceType,
  sourceRef: v.optional(v.string()),
  observedAt: v.optional(v.number()),
  batchId: v.optional(v.string()),
  isCore: v.optional(v.boolean()),
  validFrom: v.optional(v.number()),
  validTo: v.optional(v.number()),
  cardinality: v.optional(v.union(v.literal("single"), v.literal("multiple"))),
  changeKind: v.optional(v.union(v.literal("changed"), v.literal("corrected"))),
  changeReason: v.optional(v.string()),
  domains: v.optional(v.array(v.string())),
  reviewAt: v.optional(v.number()),
};

export const factOperation = v.union(
  v.literal("stored"),
  v.literal("noop"),
  v.literal("superseded"),
  v.literal("corrected"),
  v.literal("end_scheduled"),
);

export const factValue = v.union(
  v.object({ type: v.literal("text"), value: v.string() }),
  v.object({ type: v.literal("date"), value: v.string() }),
  v.object({ type: v.literal("datetime"), value: v.number() }),
  v.object({
    type: v.literal("number"),
    value: v.number(),
    unit: v.optional(v.string()),
  }),
  v.object({ type: v.literal("boolean"), value: v.boolean() }),
  v.object({ type: v.literal("entity"), entityId: v.id("entities") }),
);

export const factStatus = v.union(
  v.literal("current"),
  v.literal("superseded"),
  v.literal("retracted"),
);

/**
 * How a fact was ended or retracted with no replacement, and the fields that
 * overwrote, so it can be undone. Absent on every other fact.
 */
export const factEnding = v.object({
  kind: v.union(v.literal("ended"), v.literal("retracted")),
  recordedAt: v.number(),
  previousValidFrom: v.optional(v.number()),
  previousValidTo: v.optional(v.number()),
  previousChangeReason: v.optional(v.string()),
});

/** Result of `endFact` and `retractFact`. */
export const factEndingResult = v.object({
  factId: v.id("facts"),
  statement: v.string(),
  outcome: v.union(
    v.literal("ended"),
    v.literal("end_scheduled"),
    v.literal("retracted"),
  ),
  endsOn: v.optional(v.string()),
});

export const entityFields = {
  userId: v.id("users"),
  key: v.string(),
  kind: entityKind,
  canonicalName: v.string(),
  normalizedName: v.string(),
  aliases: v.array(v.string()),
  normalizedAliases: v.array(v.string()),
  updatedAt: v.optional(v.number()),
};

export const factFields = {
  userId: v.id("users"),
  subjectEntityId: v.id("entities"),
  predicate: v.string(),
  /**
   * The year this value is for ("2026"), when the predicate has one per year.
   * Values for different periods stand side by side; each is replaced only by
   * a value for the same period. Not a validity window: a 2025 total is still
   * the 2025 total after 2025 ends.
   */
  period: v.optional(v.string()),
  value: factValue,
  statement: v.string(),
  searchText: v.string(),
  /**
   * Embedding of `searchText`. Optional: facts written before semantic recall
   * existed have none until the backfill runs, and a fact written while the
   * embedding provider is down is stored without one rather than lost.
   */
  embedding: v.optional(v.array(v.float64())),
  embeddingModel: v.optional(v.string()),
  sourceType: factSourceType,
  sourceRef: v.optional(v.string()),
  observedAt: v.optional(v.number()),
  batchId: v.optional(v.string()),
  confidence: v.number(),
  isCore: v.optional(v.boolean()),
  validFrom: v.optional(v.number()),
  validTo: v.optional(v.number()),
  /**
   * How the write path treated this fact's subject and predicate: `single`
   * supersedes any prior current value, `multiple` lets values coexist.
   * Absent on facts stored before it was recorded.
   */
  cardinality: v.optional(v.union(v.literal("single"), v.literal("multiple"))),
  status: factStatus,
  supersededAt: v.optional(v.number()),
  supersededBy: v.optional(v.id("facts")),
  supersedes: v.optional(v.array(v.id("facts"))),
  changeReason: v.optional(v.string()),
  ending: v.optional(factEnding),
  domains: v.optional(v.array(v.string())),
  reviewAt: v.optional(v.number()),
  updatedAt: v.optional(v.number()),
};
