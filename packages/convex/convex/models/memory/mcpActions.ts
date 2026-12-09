import { action, mutation } from "../../_generated/server";
import { internal as _internal } from "../../_generated/api";
import { v } from "convex/values";

import { requireMcpUserId } from "../../lib/mcpAuth";
import { memorySourceType } from "../thoughts/validators";
import {
  DEFAULT_MEMORY_DOMAINS,
  normalizeAccountDomains,
  normalizeDomainSlug,
} from "./domains";
import type { RememberOutcome } from "./router";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const internal = _internal as any;

/**
 * Unified `remember` MCP action: routes plain-language notes into atomic
 * structured facts and/or narrative thoughts with domains, entity links,
 * coreference/date resolution, and deterministic write rules.
 */
export const remember = action({
  args: {
    content: v.string(),
    about: v.optional(v.string()),
    sourceType: memorySourceType,
    isCore: v.optional(v.boolean()),
    sourceRef: v.optional(v.string()),
    observedAt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<RememberOutcome> => {
    const userId = await requireMcpUserId(ctx);
    return await ctx.runAction(internal.models.memory.actions.remember, {
      userId,
      content: args.content,
      about: args.about,
      sourceType: args.sourceType,
      isCore: args.isCore,
      sourceRef: args.sourceRef,
      observedAt: args.observedAt,
    });
  },
});

/**
 * Manage this account's editable memory domain list (`list`, `add`, `remove`,
 * `set`) without requiring a schema change or deployment.
 */
export const manageDomains = mutation({
  args: {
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
    const userId = await requireMcpUserId(ctx);
    const existing = await ctx.db
      .query("memorySettings")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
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
        userId,
        domains: next,
        updatedAt: now,
      });
    }

    return { domains: next, added, removed };
  },
});
