import { action, mutation } from "../../_generated/server";
import { internal as _internal } from "../../_generated/api";
import { ConvexError, v } from "convex/values";

import { requireMcpUserId } from "../../lib/mcpAuth";
import {
  describeSelfCandidates,
  findPeopleLike,
  getSelfEntity,
  isSelfWord,
  moveSelfLink,
  setSelfEntity,
  suggestSelfEntities,
  type SelfCandidate,
} from "../facts/identity";
import { findEntity, resolveEntity } from "../facts/model";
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

export type ManageIdentityResult = {
  status: "set" | "unset" | "needs_choice";
  me: SelfCandidate | null;
  /** People to choose from, or possible duplicates of the person just linked. */
  candidates: SelfCandidate[];
  message: string;
};

/**
 * Shows, links, or unlinks the person entity that is this account's owner.
 *
 * `set` takes a key, or a name. A name links only when it is unambiguous:
 * several exact matches, or no exact match but people who share part of the
 * name, come back as `needs_choice` with nothing changed.
 */
export const manageIdentity = mutation({
  args: {
    action: v.union(v.literal("show"), v.literal("set"), v.literal("clear")),
    key: v.optional(v.string()),
    name: v.optional(v.string()),
    createNew: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<ManageIdentityResult> => {
    const userId = await requireMcpUserId(ctx);

    if (args.action === "clear") {
      await moveSelfLink(ctx, userId, undefined, undefined);
      return {
        status: "unset",
        me: null,
        candidates: [],
        message: '"Me" is no longer linked to anyone. No facts were changed.',
      };
    }

    if (args.action === "show") {
      const self = await getSelfEntity(ctx, userId);
      if (self) {
        const [me] = await describeSelfCandidates(ctx, userId, [self]);
        return {
          status: "set",
          me: me!,
          candidates: [],
          message: `"Me" is ${self.canonicalName} (${self.key}).`,
        };
      }
      const candidates = await describeSelfCandidates(
        ctx,
        userId,
        await suggestSelfEntities(ctx, userId),
      );
      return {
        status: "unset",
        me: null,
        candidates,
        message:
          candidates.length > 0
            ? '"Me" is not linked yet. Ask the user which of these people is them, or their name if none is. Do not choose for them.'
            : '"Me" is not linked yet and no people are stored. Ask the user for their name.',
      };
    }

    const key = args.key?.trim();
    const name = args.name?.trim();
    if (Boolean(key) === Boolean(name)) {
      throw new ConvexError("Pass either key or name to set who the user is");
    }

    let chosen;
    if (key) {
      chosen = await findEntity(ctx, userId, { key });
      if (!chosen) throw new ConvexError(`No person has the key "${key}"`);
    } else {
      if (isSelfWord(name!)) {
        throw new ConvexError("Pass the user's actual name");
      }
      const { exact, similar } = await findPeopleLike(ctx, userId, name!);
      const unclear =
        exact.length > 1 ||
        (exact.length === 0 && similar.length > 0 && !args.createNew) ||
        (exact.length > 0 && args.createNew === true);
      if (unclear) {
        return {
          status: "needs_choice",
          me: null,
          candidates: await describeSelfCandidates(ctx, userId, [
            ...exact,
            ...similar,
          ]),
          message:
            exact.length > 0
              ? `${exact.length === 1 ? "Someone is" : "Several people are"} already stored as "${name}". Ask the user which record is them, then set it by key. Nothing was changed.`
              : `Nobody is stored as exactly "${name}", but these people have similar names. Ask the user whether one of them is them and set it by key, or pass createNew to start a new record. Nothing was changed.`,
        };
      }
      chosen =
        exact[0] ??
        (await resolveEntity(ctx, userId, { kind: "person", name: name! }));
    }

    const self = await setSelfEntity(ctx, userId, chosen._id);
    const { exact, similar } = await findPeopleLike(
      ctx,
      userId,
      self.canonicalName,
    );
    const others = [...exact, ...similar].filter((p) => p._id !== self._id);
    const [me] = await describeSelfCandidates(ctx, userId, [self]);
    return {
      status: "set",
      me: me!,
      candidates: await describeSelfCandidates(ctx, userId, others),
      message: `"Me" is now ${self.canonicalName} (${self.key}).${
        others.length > 0
          ? " The people listed have similar names; if any is a duplicate, the user can merge it in the web app under People & Entities."
          : ""
      }`,
    };
  },
});
