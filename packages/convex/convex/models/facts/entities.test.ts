import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { api } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import schema from "../../schema";
import { modules } from "../../test.setup";
import { findEntity, forgetEntity, rememberFact, resolveEntity } from "./model";

const sessionIssuer = "https://auth.example.test";
const mcpIssuer = "https://mcp.example.test";

const ZERO_EMBEDDING = Array.from({ length: 1536 }, () => 0);

describe("people and entities web queries and mutations", () => {
  const originalMcpIssuer = process.env.MCP_JWT_ISSUER;

  beforeEach(() => {
    process.env.MCP_JWT_ISSUER = mcpIssuer;
  });

  afterEach(() => {
    if (originalMcpIssuer === undefined) delete process.env.MCP_JWT_ISSUER;
    else process.env.MCP_JWT_ISSUER = originalMcpIssuer;
  });

  async function seedThought(
    t: ReturnType<typeof convexTest>,
    userId: Id<"users">,
    overrides: {
      content: string;
      type?:
        | "decision"
        | "person_note"
        | "idea"
        | "meeting_note"
        | "task"
        | "reference"
        | "procedural";
      people?: string[];
      memoryStatus?: "current" | "superseded" | "retracted";
    },
  ) {
    return await t.run((ctx) =>
      ctx.db.insert("thoughts", {
        userId,
        content: overrides.content,
        embedding: ZERO_EMBEDDING,
        metadata: {
          type: overrides.type ?? "person_note",
          topics: [],
          people: overrides.people ?? [],
          actionItems: [],
          summary: overrides.content.slice(0, 80),
        },
        memoryStatus: overrides.memoryStatus,
      }),
    );
  }

  test("keeps merged keys working through later merges until forgotten", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const otherId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: userId });
    const person = { kind: "person", name: "Sam Lee" } as const;
    const resolve = (key?: string) =>
      t.run((ctx) => resolveEntity(ctx, userId, { ...person, key }));
    const original = await resolve("person:sam");
    const second = await resolve("person:sam-office");
    const survivor = await resolve("person:sam-home");
    for (const [source, target] of [
      [original, second],
      [second, survivor],
    ] as const) {
      await owner.mutation(api.models.facts.public.mergeEntities, {
        sourceEntityId: source._id,
        targetEntityId: target._id,
      });
    }
    for (const key of [original.key, second.key]) {
      expect(
        (await t.run((ctx) => findEntity(ctx, userId, { key })))?._id,
      ).toBe(survivor._id);
      expect((await resolve(key))._id).toBe(survivor._id);
      expect(
        await t.run((ctx) => findEntity(ctx, otherId, { key })),
      ).toBeNull();
    }
    expect((await resolve())._id).toBe(survivor._id);
    await t.run((ctx) => forgetEntity(ctx, userId, survivor._id, "Remove Sam"));
    expect(
      await t.run((ctx) => ctx.db.query("entityKeyRedirects").collect()),
    ).toEqual([]);
    expect((await resolve(original.key)).key).toBe(original.key);
  });

  test("keyless writes reuse a unique canonical name without conflating explicit namesakes", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const resolve = (key?: string) =>
      t.run((ctx) =>
        resolveEntity(ctx, userId, {
          kind: "person",
          name: "Sam Lee",
          key,
        }),
      );
    const first = await resolve("person:sam_lee");
    expect((await resolve())._id).toBe(first._id);
    expect((await resolve("person:sam-school"))._id).not.toBe(first._id);
    await expect(resolve()).rejects.toThrow("Several entities");
  });

  test.each(["person", "organization", "project", "place", "other"] as const)(
    "reuses a unique %s alias or normalized name, scoped to account and kind",
    async (kind) => {
      const brain = convexTest(schema, modules);
      const userId = await brain.run((ctx) => ctx.db.insert("users", {}));
      const otherId = await brain.run((ctx) => ctx.db.insert("users", {}));
      const original = await brain.run((ctx) =>
        resolveEntity(ctx, userId, {
          kind,
          name: "North Star",
          key: `${kind}:legacy`,
          aliases: ["Polaris"],
        }),
      );
      for (const selector of [
        { name: "POLARIS" },
        { name: "Polaris", key: `${kind}:polaris` },
        { name: "North Star", key: `${kind}:north_star` },
      ]) {
        const resolved = await brain.run((ctx) =>
          resolveEntity(ctx, userId, { kind, ...selector }),
        );
        expect(resolved._id).toBe(original._id);
      }
      const other = await brain.run((ctx) =>
        resolveEntity(ctx, otherId, { kind, name: "Polaris" }),
      );
      expect(other._id).not.toBe(original._id);
      const different = await brain.run((ctx) =>
        resolveEntity(ctx, userId, {
          kind: kind === "person" ? "place" : "person",
          name: "Polaris",
        }),
      );
      expect(different._id).not.toBe(original._id);
    },
  );

  test("does not guess when an incoming alias names a profile or a nickname is shared", async () => {
    const brain = convexTest(schema, modules);
    const userId = await brain.run((ctx) => ctx.db.insert("users", {}));
    const resolve = (name: string, aliases: string[] = [], key?: string) =>
      brain.run((ctx) =>
        resolveEntity(ctx, userId, { name, aliases, key, kind: "person" }),
      );
    await resolve("Julia");
    await expect(
      resolve("Julia Allen", ["Julia"], "person:julia_allen"),
    ).rejects.toThrow(/explicit key/);
    const first = await resolve("Alex West", ["Alex"]);
    await resolve("Alex East", ["Alex"]);
    await expect(resolve("Alex")).rejects.toThrow(/explicit key/);
    expect((await resolve("Alex", [], first.key))._id).toBe(first._id);
    expect(
      await brain.run((ctx) => ctx.db.query("entities").collect()),
    ).toHaveLength(3);
  });

  test("a generated key alone cannot override an unrelated name", async () => {
    const brain = convexTest(schema, modules);
    const userId = await brain.run((ctx) => ctx.db.insert("users", {}));
    const resolve = (name: string) =>
      brain.run((ctx) => resolveEntity(ctx, userId, { kind: "project", name }));
    await resolve("A+B");
    await expect(resolve("A B")).rejects.toThrow(/explicit key/);
  });

  test("lists entities with activity counts and discovers untracked people", async () => {
    const t = convexTest(schema, modules);
    const [ownerId, otherId] = await t.run(async (ctx) => [
      await ctx.db.insert("users", {}),
      await ctx.db.insert("users", {}),
    ]);
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: ownerId });

    await t.run(async (ctx) => {
      await rememberFact(ctx, ownerId, {
        subject: {
          key: "person:odin",
          kind: "person",
          name: "Odin Brown",
          aliases: ["Odin"],
        },
        predicate: "school",
        value: { type: "text", value: "Friday Harbor High" },
        sourceType: "user_stated",
        isCore: true,
      });
      await rememberFact(ctx, ownerId, {
        subject: {
          key: "person:peter",
          kind: "person",
          name: "Peter Brown",
        },
        predicate: "son",
        value: {
          type: "entity",
          entity: {
            key: "person:odin",
            kind: "person",
            name: "Odin Brown",
          },
        },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, otherId, {
        subject: { key: "person:stranger", kind: "person", name: "Stranger" },
        predicate: "role",
        value: { type: "text", value: "Other user data" },
        sourceType: "user_stated",
      });
    });

    const linkedThoughtId = await seedThought(t, ownerId, {
      content: "Odin passed his driving test today.",
      people: ["Odin"],
    });
    await seedThought(t, ownerId, {
      content: "Met Sarah at the marina to talk about boat slips.",
      people: ["Sarah", "Odin"],
    });
    await seedThought(t, ownerId, {
      content: "Sarah recommended a good marine mechanic.",
      type: "meeting_note",
      people: ["Sarah"],
    });

    const odinEntity = await t.run((ctx) =>
      ctx.db
        .query("entities")
        .withIndex("by_userId_and_key", (q) =>
          q.eq("userId", ownerId).eq("key", "person:odin"),
        )
        .unique(),
    );
    await t.run((ctx) =>
      ctx.db.insert("thoughtLinks", {
        userId: ownerId,
        thoughtId: linkedThoughtId,
        entityId: odinEntity!._id,
        createdAt: Date.now(),
      }),
    );

    const directory = await owner.query(
      api.models.facts.public.listEntities,
      {},
    );
    expect(directory.entities.map((e) => e.key)).toEqual([
      "person:odin",
      "person:peter",
    ]);

    const odinRow = directory.entities.find((e) => e.key === "person:odin")!;
    expect(odinRow).toMatchObject({
      canonicalName: "Odin Brown",
      factCount: 1,
      referencingFactCount: 1,
      linkedThoughtCount: 1,
      mentionCount: 1, // second thought wasn't in thoughtLinks, first one was deduplicated
    });

    expect(directory.untrackedPeople).toHaveLength(1);
    expect(directory.untrackedPeople[0]).toMatchObject({
      name: "Sarah",
      normalizedName: "sarah",
      mentionCount: 2,
    });
  });

  test("builds a complete entity profile with subject facts, referencing facts, linked/tagged/mentioned thoughts, and history toggle", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: userId });

    await t.run(async (ctx) => {
      await rememberFact(ctx, userId, {
        subject: {
          key: "person:jordan",
          kind: "person",
          name: "Jordan Schwartz",
          aliases: ["Jordan"],
        },
        predicate: "home_city",
        value: { type: "text", value: "Portland" },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, userId, {
        subject: {
          key: "person:jordan",
          kind: "person",
          name: "Jordan Schwartz",
        },
        predicate: "home_city",
        value: { type: "text", value: "Seattle" },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, userId, {
        subject: {
          key: "project:kithmind",
          kind: "project",
          name: "Kithmind",
        },
        predicate: "founder",
        value: {
          type: "entity",
          entity: {
            key: "person:jordan",
            kind: "person",
            name: "Jordan Schwartz",
          },
        },
        sourceType: "user_stated",
      });
    });

    const jordan = await t.run((ctx) =>
      ctx.db
        .query("entities")
        .withIndex("by_userId_and_key", (q) =>
          q.eq("userId", userId).eq("key", "person:jordan"),
        )
        .unique(),
    );

    const linkedThoughtId = await seedThought(t, userId, {
      content: "Discussed memory router design with Jordan.",
      type: "meeting_note",
      people: ["Jordan"],
    });
    const taggedThoughtId = await seedThought(t, userId, {
      content: "He prefers clean markdown artifacts.",
      type: "person_note",
      people: ["Jordan"],
    });
    const mentionedThoughtId = await seedThought(t, userId, {
      content: "Jordan's new search pipeline uses hybrid RRF.",
      type: "reference",
      people: [],
    });
    // Superseded thought should be hidden unless includeHistorical is true.
    await seedThought(t, userId, {
      content: "Old note about Jordan before migration.",
      type: "person_note",
      people: ["Jordan"],
      memoryStatus: "superseded",
    });

    await t.run((ctx) =>
      ctx.db.insert("thoughtLinks", {
        userId,
        thoughtId: linkedThoughtId,
        entityId: jordan!._id,
        createdAt: Date.now(),
      }),
    );

    const profile = await owner.query(
      api.models.facts.public.getEntityProfile,
      { entityId: jordan!._id },
    );
    expect(profile).not.toBeNull();
    expect(profile!.entity?.canonicalName).toBe("Jordan Schwartz");
    expect(profile!.subjectFacts).toHaveLength(1);
    expect(profile!.subjectFacts[0]?.statement).toContain("Seattle");
    expect(profile!.referencingFacts).toHaveLength(1);
    expect(profile!.referencingFacts[0]?.subject?.name).toBe("Kithmind");

    const byId = new Map(
      profile!.thoughts.map((th) => [th._id, th.matchReason]),
    );
    expect(byId.get(linkedThoughtId)).toBe("linked");
    expect(byId.get(taggedThoughtId)).toBe("tagged");
    expect(byId.get(mentionedThoughtId)).toBe("mentioned");
    expect(profile!.thoughts).toHaveLength(3);

    const withHistory = await owner.query(
      api.models.facts.public.getEntityProfile,
      { entityId: jordan!._id, includeHistorical: true },
    );
    expect(withHistory!.subjectFacts).toHaveLength(2);
    expect(withHistory!.thoughts).toHaveLength(4);

    // Lookup by alias name resolves the same canonical entity.
    const byName = await owner.query(api.models.facts.public.getEntityProfile, {
      name: "Jordan",
    });
    expect(byName!.entity?.id).toBe(jordan!._id);
  });

  test("looks up an untracked person by name and can promote them to a canonical entity", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: userId });

    await seedThought(t, userId, {
      content: "Elena sent the architectural drawings for the dock.",
      type: "meeting_note",
      people: ["Elena"],
    });

    const untrackedProfile = await owner.query(
      api.models.facts.public.getEntityProfile,
      { name: "Elena" },
    );
    expect(untrackedProfile).not.toBeNull();
    expect(untrackedProfile!.entity).toBeNull();
    expect(untrackedProfile!.lookupName).toBe("Elena");
    expect(untrackedProfile!.thoughts).toHaveLength(1);

    const created = await owner.mutation(api.models.facts.public.createEntity, {
      kind: "person",
      name: "Elena",
    });
    expect(created.key).toBe("person:elena");

    const trackedProfile = await owner.query(
      api.models.facts.public.getEntityProfile,
      { entityId: created.id },
    );
    expect(trackedProfile!.entity?.canonicalName).toBe("Elena");
    expect(trackedProfile!.thoughts).toHaveLength(1);
  });

  test("updates entity name and aliases and refreshes fact statements", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: userId });

    await t.run(async (ctx) => {
      await rememberFact(ctx, userId, {
        subject: { key: "person:odin", kind: "person", name: "Odin" },
        predicate: "school",
        value: { type: "text", value: "Friday Harbor High" },
        sourceType: "user_stated",
      });
    });

    const odin = await t.run((ctx) =>
      ctx.db
        .query("entities")
        .withIndex("by_userId_and_key", (q) =>
          q.eq("userId", userId).eq("key", "person:odin"),
        )
        .unique(),
    );

    const updated = await owner.mutation(api.models.facts.public.updateEntity, {
      entityId: odin!._id,
      canonicalName: "Odin Brown",
      aliases: ["Odin", "Odin B."],
    });
    expect(updated.entity.canonicalName).toBe("Odin Brown");
    expect(updated.entity.aliases).toEqual(["Odin", "Odin B."]);
    expect(updated.updatedFacts).toBe(1);

    const profile = await owner.query(
      api.models.facts.public.getEntityProfile,
      { entityId: odin!._id },
    );
    expect(profile!.subjectFacts[0]?.statement).toBe(
      "Odin Brown — school: Friday Harbor High.",
    );
  });

  test("merges duplicate entities, deduplicates identical facts and links, and repoints references", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: userId });

    await t.run(async (ctx) => {
      await rememberFact(ctx, userId, {
        subject: { key: "person:odin", kind: "person", name: "Odin" },
        predicate: "school",
        value: { type: "text", value: "Friday Harbor High" },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, userId, {
        subject: { key: "person:odin", kind: "person", name: "Odin" },
        predicate: "favorite_sport",
        value: { type: "text", value: "Sailing" },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, userId, {
        subject: {
          key: "person:odin_brown",
          kind: "person",
          name: "Odin Brown",
        },
        predicate: "school",
        value: { type: "text", value: "Friday Harbor High" },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, userId, {
        subject: {
          key: "person:peter",
          kind: "person",
          name: "Peter Brown",
        },
        predicate: "son",
        value: {
          type: "entity",
          entity: { key: "person:odin", kind: "person", name: "Odin" },
        },
        sourceType: "user_stated",
      });
    });

    const [source, target] = await t.run(async (ctx) => [
      await ctx.db
        .query("entities")
        .withIndex("by_userId_and_key", (q) =>
          q.eq("userId", userId).eq("key", "person:odin"),
        )
        .unique(),
      await ctx.db
        .query("entities")
        .withIndex("by_userId_and_key", (q) =>
          q.eq("userId", userId).eq("key", "person:odin_brown"),
        )
        .unique(),
    ]);

    const sharedThoughtId = await seedThought(t, userId, {
      content: "Odin won the regatta.",
      people: ["Odin"],
    });
    const sourceOnlyThoughtId = await seedThought(t, userId, {
      content: "Picked up sailing gear for Odin.",
      people: ["Odin"],
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("thoughtLinks", {
        userId,
        thoughtId: sharedThoughtId,
        entityId: source!._id,
        createdAt: Date.now(),
      });
      await ctx.db.insert("thoughtLinks", {
        userId,
        thoughtId: sharedThoughtId,
        entityId: target!._id,
        createdAt: Date.now(),
      });
      await ctx.db.insert("thoughtLinks", {
        userId,
        thoughtId: sourceOnlyThoughtId,
        entityId: source!._id,
        createdAt: Date.now(),
      });
    });

    const mergeResult = await owner.mutation(
      api.models.facts.public.mergeEntities,
      {
        sourceEntityId: source!._id,
        targetEntityId: target!._id,
      },
    );

    expect(mergeResult).toMatchObject({
      targetEntityId: target!._id,
      targetName: "Odin Brown",
      movedSubjectFacts: 1, // favorite_sport
      deduplicatedFacts: 1, // duplicate school fact superseded
      movedReferencingFacts: 1, // Peter — son: Odin -> Odin Brown
      movedThoughtLinks: 1, // sourceOnlyThoughtId moved; sharedThoughtId deduplicated
    });

    // Source entity deleted; target gained "Odin" as alias.
    const [deletedSource, updatedTarget, targetLinks] = await t.run(
      async (ctx) => [
        await ctx.db.get(source!._id),
        await ctx.db.get(target!._id),
        await ctx.db
          .query("thoughtLinks")
          .withIndex("by_userId_and_entityId", (q) =>
            q.eq("userId", userId).eq("entityId", target!._id),
          )
          .collect(),
      ],
    );
    expect(deletedSource).toBeNull();
    expect(updatedTarget?.aliases).toContain("Odin");
    expect(targetLinks).toHaveLength(2);

    const profile = await owner.query(
      api.models.facts.public.getEntityProfile,
      { entityId: target!._id },
    );
    expect(profile!.subjectFacts.map((f) => f.predicate).sort()).toEqual([
      "favorite_sport",
      "school",
    ]);
    expect(profile!.referencingFacts).toHaveLength(1);
    expect(profile!.referencingFacts[0]?.statement).toBe(
      "Peter Brown — son: Odin Brown.",
    );
  });

  test("rejects cross-account access and cross-kind merges", async () => {
    const t = convexTest(schema, modules);
    const [ownerId, otherId] = await t.run(async (ctx) => [
      await ctx.db.insert("users", {}),
      await ctx.db.insert("users", {}),
    ]);
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: ownerId });
    const other = t.withIdentity({ issuer: sessionIssuer, subject: otherId });

    const person = await owner.mutation(api.models.facts.public.createEntity, {
      kind: "person",
      name: "Alice",
    });
    const project = await owner.mutation(api.models.facts.public.createEntity, {
      kind: "project",
      name: "Apollo",
    });

    expect(
      await other.query(api.models.facts.public.getEntityProfile, {
        entityId: person.id,
      }),
    ).toBeNull();

    await expect(
      other.mutation(api.models.facts.public.updateEntity, {
        entityId: person.id,
        canonicalName: "Hacked",
        aliases: [],
      }),
    ).rejects.toThrow("Entity not found");

    await expect(
      owner.mutation(api.models.facts.public.mergeEntities, {
        sourceEntityId: person.id,
        targetEntityId: project.id,
      }),
    ).rejects.toThrow("Only entities of the same kind can be merged");
  });

  test("includes non-person_note thoughts tagged in metadata.people even when name is absent from content", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: userId });

    const created = await owner.mutation(api.models.facts.public.createEntity, {
      kind: "person",
      name: "Claire",
    });

    const taggedMeetingId = await seedThought(t, userId, {
      content: "Reviewed Q4 roadmap and decided to push launch two weeks.",
      type: "meeting_note",
      people: ["Claire"],
    });

    const profile = await owner.query(
      api.models.facts.public.getEntityProfile,
      { entityId: created.id },
    );
    expect(profile!.thoughts.map((th) => th._id)).toEqual([taggedMeetingId]);
    expect(profile!.thoughts[0]?.matchReason).toBe("tagged");
  });

  test("preserves distinct validity windows during entity merge instead of superseding future facts", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: userId });

    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const tomorrow = now + dayMs;
    const nextMonthStart = now + 30 * dayMs;
    const nextMonthEnd = now + 60 * dayMs;

    await t.run(async (ctx) => {
      await rememberFact(ctx, userId, {
        subject: { key: "person:sam_full", kind: "person", name: "Sam Lee" },
        predicate: "home_city",
        value: { type: "text", value: "Seattle" },
        sourceType: "user_stated",
        validFrom: now - dayMs,
        validTo: tomorrow,
      });
      await rememberFact(ctx, userId, {
        subject: { key: "person:sam", kind: "person", name: "Sam" },
        predicate: "home_city",
        value: { type: "text", value: "Seattle" },
        sourceType: "user_stated",
        validFrom: nextMonthStart,
        validTo: nextMonthEnd,
      });
    });

    const [source, target] = await t.run(async (ctx) => [
      await ctx.db
        .query("entities")
        .withIndex("by_userId_and_key", (q) =>
          q.eq("userId", userId).eq("key", "person:sam"),
        )
        .unique(),
      await ctx.db
        .query("entities")
        .withIndex("by_userId_and_key", (q) =>
          q.eq("userId", userId).eq("key", "person:sam_full"),
        )
        .unique(),
    ]);

    const result = await owner.mutation(api.models.facts.public.mergeEntities, {
      sourceEntityId: source!._id,
      targetEntityId: target!._id,
    });
    expect(result.movedSubjectFacts).toBe(1);
    expect(result.deduplicatedFacts).toBe(0);

    const facts = await t.run((ctx) =>
      ctx.db
        .query("facts")
        .withIndex("by_userId_subject_predicate_status", (q) =>
          q.eq("userId", userId).eq("subjectEntityId", target!._id),
        )
        .collect(),
    );
    expect(facts).toHaveLength(2);
    expect(facts.every((f) => f.status === "current")).toBe(true);
  });

  test("clears stale embeddings when entity rename or merge changes fact searchText", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const owner = t.withIdentity({ issuer: sessionIssuer, subject: userId });

    const factId = await t.run(async (ctx) => {
      const res = await rememberFact(ctx, userId, {
        subject: { key: "person:nina", kind: "person", name: "Nina" },
        predicate: "role",
        value: { type: "text", value: "Designer" },
        sourceType: "user_stated",
      });
      await ctx.db.patch(res.factId, {
        embedding: ZERO_EMBEDDING,
        embeddingModel: "text-embedding-3-large-1536-v2",
      });
      return res.factId;
    });

    const nina = await t.run((ctx) =>
      ctx.db
        .query("entities")
        .withIndex("by_userId_and_key", (q) =>
          q.eq("userId", userId).eq("key", "person:nina"),
        )
        .unique(),
    );

    await owner.mutation(api.models.facts.public.updateEntity, {
      entityId: nina!._id,
      canonicalName: "Nina Patel",
      aliases: ["Nina"],
    });

    const patched = await t.run((ctx) => ctx.db.get(factId));
    expect(patched?.embedding).toBeUndefined();
    expect(patched?.embeddingModel).toBeUndefined();
  });
});
