import { query } from "../../_generated/server";
import { v } from "convex/values";

import { requireMcpUserId } from "../../lib/mcpAuth";
import { DEFAULT_MEMORY_DOMAINS } from "./domains";
import { recallLinkedThoughtsForQuery } from "./private";

export const getDomains = query({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx) => {
    const userId = await requireMcpUserId(ctx);
    const settings = await ctx.db
      .query("memorySettings")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();
    return settings ? settings.domains : [...DEFAULT_MEMORY_DOMAINS];
  },
});

/**
 * Entity-linked narrative thoughts for entities explicitly named in `query`.
 * Called alongside `facts.mcpQueries.recallExact` inside `recall_context`.
 */
export const recallLinkedThoughts = query({
  args: {
    query: v.string(),
    limit: v.optional(v.number()),
    includeHistorical: v.optional(v.boolean()),
    domains: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await requireMcpUserId(ctx);
    return await recallLinkedThoughtsForQuery(ctx, userId, args.query, {
      limit: args.limit,
      includeHistorical: args.includeHistorical,
      domains: args.domains,
    });
  },
});
