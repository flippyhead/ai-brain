import { mutation, query } from "../../_generated/server";
import { internal as _internal } from "../../_generated/api";
import { v } from "convex/values";

import { requireWebUserId } from "../../lib/webAuth";
import {
  getEntityProfile as getEntityProfileModel,
  listEntitiesForWeb,
  mergeEntitiesModel,
  updateEntityDetails,
} from "./entities";
import { moveSelfLink, setSelfEntity } from "./identity";
import { listFacts, resolveEntity } from "./model";
import { entityKind } from "./validators";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const internal = _internal as any;

export const listRecent = query({
  args: {
    limit: v.optional(v.number()),
    includeHistorical: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await requireWebUserId(ctx);
    return await listFacts(ctx, userId, args);
  },
});

export const listEntities = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireWebUserId(ctx);
    return await listEntitiesForWeb(ctx, userId);
  },
});

export const getEntityProfile = query({
  args: {
    entityId: v.optional(v.id("entities")),
    name: v.optional(v.string()),
    includeHistorical: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await requireWebUserId(ctx);
    return await getEntityProfileModel(ctx, userId, args);
  },
});

export const createEntity = mutation({
  args: {
    kind: entityKind,
    name: v.string(),
    aliases: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await requireWebUserId(ctx);
    const entity = await resolveEntity(ctx, userId, {
      kind: args.kind,
      name: args.name,
      aliases: args.aliases,
    });
    return {
      id: entity._id,
      key: entity.key,
      kind: entity.kind,
      canonicalName: entity.canonicalName,
      aliases: entity.aliases,
    };
  },
});

export const updateEntity = mutation({
  args: {
    entityId: v.id("entities"),
    canonicalName: v.string(),
    aliases: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireWebUserId(ctx);
    const result = await updateEntityDetails(ctx, userId, args);
    if (result.factsToReembed.length > 0) {
      await ctx.scheduler.runAfter(
        0,
        internal.models.facts.actions.reembedFacts,
        { items: result.factsToReembed },
      );
    }
    return {
      entity: result.entity,
      updatedFacts: result.updatedFacts,
    };
  },
});

export const mergeEntities = mutation({
  args: {
    sourceEntityId: v.id("entities"),
    targetEntityId: v.id("entities"),
  },
  handler: async (ctx, args) => {
    const userId = await requireWebUserId(ctx);
    const result = await mergeEntitiesModel(ctx, userId, args);
    if (result.factsToReembed.length > 0) {
      await ctx.scheduler.runAfter(
        0,
        internal.models.facts.actions.reembedFacts,
        { items: result.factsToReembed },
      );
    }
    return {
      targetEntityId: result.targetEntityId,
      targetName: result.targetName,
      movedSubjectFacts: result.movedSubjectFacts,
      deduplicatedFacts: result.deduplicatedFacts,
      movedReferencingFacts: result.movedReferencingFacts,
      movedThoughtLinks: result.movedThoughtLinks,
    };
  },
});

/** Links a person as the account owner ("me"), or unlinks with `isMe: false`. */
export const setIsMe = mutation({
  args: { entityId: v.id("entities"), isMe: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await requireWebUserId(ctx);
    if (args.isMe) {
      await setSelfEntity(ctx, userId, args.entityId);
    } else {
      await moveSelfLink(ctx, userId, args.entityId, undefined);
    }
    return null;
  },
});
