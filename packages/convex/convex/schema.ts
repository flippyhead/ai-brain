import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { authTables } from "@convex-dev/auth/server";
import { thoughtFields } from "./models/thoughts/validators";
import { apiKeyFields } from "./models/apiKeys/validators";
import { reportFields, insightFields } from "./models/reports/validators";
import { listFields, listItemFields } from "./models/lists/validators";
import { consumedOAuthCodeFields } from "./models/oauth/validators";
import { entityFields, factFields } from "./models/facts/validators";
import {
  memorySettingsFields,
  thoughtLinkFields,
} from "./models/memory/validators";

export default defineSchema({
  ...authTables,
  thoughts: defineTable(thoughtFields)
    .index("by_userId", ["userId"])
    .index("by_userId_and_isCore", ["userId", "isCore"])
    .index("by_userId_and_type", ["userId", "metadata.type"])
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 1536,
      filterFields: ["userId"],
    })
    .searchIndex("by_content", {
      searchField: "content",
      filterFields: ["userId", "metadata.type"],
    }),
  entities: defineTable(entityFields)
    .index("by_userId", ["userId"])
    .index("by_userId_and_key", ["userId", "key"])
    .index("by_userId_kind_normalizedName", [
      "userId",
      "kind",
      "normalizedName",
    ]),
  entityKeyRedirects: defineTable({
    userId: v.id("users"),
    key: v.string(),
    entityId: v.id("entities"),
  })
    .index("by_userId", ["userId"])
    .index("by_userId_and_key", ["userId", "key"])
    .index("by_userId_and_entityId", ["userId", "entityId"]),
  facts: defineTable(factFields)
    .index("by_userId", ["userId"])
    .index("by_userId_and_status", ["userId", "status"])
    .index("by_userId_subject_predicate_status", [
      "userId",
      "subjectEntityId",
      "predicate",
      "status",
    ])
    .index("by_userId_and_isCore", ["userId", "isCore"])
    .index("by_userId_isCore_status", ["userId", "isCore", "status"])
    // Entity-valued facts that point at a given entity. Only the entity
    // variant of `value` carries `entityId`; every other variant sorts as
    // undefined and is never matched by an equality lookup.
    .index("by_userId_and_valueEntityId", ["userId", "value.entityId"])
    // Mirrors the thoughts index: text-embedding-3-small dimensions and
    // account isolation at the index, so a vector search can never cross
    // accounts even before ownership is re-checked on hydration.
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 1536,
      filterFields: ["userId"],
    })
    .searchIndex("by_searchText", {
      searchField: "searchText",
      filterFields: ["userId", "status"],
    }),
  apiKeys: defineTable(apiKeyFields)
    .index("by_keyHash", ["keyHash"])
    .index("by_userId", ["userId"]),
  consumedOAuthCodes: defineTable(consumedOAuthCodeFields)
    .index("by_codeHash", ["codeHash"])
    .index("by_expiresAt", ["expiresAt"]),
  reports: defineTable(reportFields).index("by_userId", ["userId"]),
  insights: defineTable(insightFields)
    .index("by_reportId", ["reportId"])
    .index("by_userId", ["userId"])
    .index("by_userId_and_status", ["userId", "status"]),
  lists: defineTable(listFields)
    .index("by_userId", ["userId"])
    .index("by_userId_and_pinned", ["userId", "pinned"]),
  listItems: defineTable(listItemFields)
    .index("by_listId", ["listId"])
    .index("by_userId", ["userId"])
    .index("by_userId_and_status", ["userId", "status"]),
  memorySettings: defineTable(memorySettingsFields).index("by_userId", [
    "userId",
  ]),
  thoughtLinks: defineTable(thoughtLinkFields)
    .index("by_userId", ["userId"])
    .index("by_userId_and_entityId", ["userId", "entityId"])
    .index("by_userId_and_thoughtId", ["userId", "thoughtId"]),
});
