import { v } from "convex/values";

/**
 * Per-account memory configuration. Lazily initialized with
 * `DEFAULT_MEMORY_DOMAINS` when absent so existing accounts work immediately
 * without a backfill migration and can customize their domain list anytime.
 */
export const memorySettingsFields = {
  userId: v.id("users"),
  domains: v.array(v.string()),
  /**
   * The person entity that is the account owner ("me"). Absent until the user
   * chooses one; see `facts/identity.ts`.
   */
  selfEntityId: v.optional(v.id("entities")),
  updatedAt: v.number(),
};

/**
 * Explicit links between a narrative thought and canonical entities in
 * `entities`. Lets exact-entity recall surface linked narrative thoughts
 * alongside structured facts without relying solely on string overlap.
 */
export const thoughtLinkFields = {
  userId: v.id("users"),
  thoughtId: v.id("thoughts"),
  entityId: v.id("entities"),
  createdAt: v.number(),
};
