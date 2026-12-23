import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import schema from "../../schema";
import { modules } from "../../test.setup";
import { getSelfEntity } from "../facts/identity";
import { rememberFact, resolveEntity } from "../facts/model";
import {
  rawEntity,
  rawEntityValue,
  routeItem,
  stubRouter,
} from "./remember.harness";
import {
  buildRouterUserMessage,
  verifyMemoryRoute,
  type MemoryRouterContext,
} from "./router";

const WEB_ISSUER = "https://auth.example.test";
const MCP_ISSUER = "https://mcp.example.test";

const ME = {
  id: "ent-dana",
  key: "person:dana-reyes",
  kind: "person" as const,
  name: "Dana Reyes",
  aliases: [],
  isMe: true,
};

function context(
  overrides: Partial<MemoryRouterContext> = {},
): MemoryRouterContext {
  return {
    content: "My dentist is Dr. Okafor.",
    sourceType: "user_stated",
    now: Date.UTC(2026, 11, 9, 12),
    allowedDomains: ["family", "health", "work"],
    entities: [ME],
    facts: [],
    thoughts: [],
    predicates: [],
    ...overrides,
  };
}

const dentistItem = (subject: ReturnType<typeof rawEntity>) =>
  routeItem({
    domains: ["health"],
    subject,
    predicate: "dentist",
    value: rawEntityValue(rawEntity("Dr. Okafor", null)),
    cardinality: "single",
  });

describe("who the user is, in the router", () => {
  test("marks only the account owner for the model", () => {
    const other = { ...ME, id: "ent-2", key: "person:alex", name: "Alex" };
    const message = JSON.parse(
      buildRouterUserMessage(
        context({ entities: [ME, { ...other, isMe: undefined }] }),
      ),
    ) as { knownEntities: Array<Record<string, unknown>> };
    expect(message.knownEntities[0]).toMatchObject({ key: ME.key, isMe: true });
    expect(message.knownEntities[1]).not.toHaveProperty("isMe");
  });

  test.each([
    ["the owner's key", rawEntity("Dana Reyes", ME.key)],
    ["the reserved key", rawEntity("me", "person:me")],
    ["a bare pronoun", rawEntity("I", null)],
    ["the user, unnamed", rawEntity("the user", null)],
  ])("lands a first-person fact on the owner given %s", (_label, subject) => {
    const steps = verifyMemoryRoute(
      { items: [dentistItem(subject)] },
      context(),
    );
    expect(steps).toHaveLength(1);
    expect(steps![0]).toMatchObject({
      status: "apply",
      plan: { kind: "fact", subject: { key: ME.key, name: "Dana Reyes" } },
    });
  });

  test("resolves the owner as a value too", () => {
    const steps = verifyMemoryRoute(
      {
        items: [
          routeItem({
            subject: rawEntity("Alex", null),
            predicate: "sibling",
            value: rawEntityValue(rawEntity("me", "person:me")),
            cardinality: "multiple",
          }),
        ],
      },
      context({ content: "Alex is my brother." }),
    );
    expect(steps![0]).toMatchObject({
      status: "apply",
      plan: { value: { type: "entity", entity: { key: ME.key } } },
    });
  });

  test("asks, naming the choices, when nobody is linked", () => {
    const steps = verifyMemoryRoute(
      { items: [dentistItem(rawEntity("me", "person:me"))] },
      context({
        entities: [],
        selfCandidates: [
          { key: "person:dana", name: "Dana" },
          { key: "person:dana-reyes", name: "Dana Reyes" },
        ],
      }),
    );
    const step = steps![0]!;
    expect(step.status).toBe("outcome");
    if (step.status !== "outcome") return;
    expect(step.outcome).toMatchObject({
      disposition: "needs_confirmation",
      rule: "me_not_set",
    });
    expect(step.outcome.question).toContain("Dana Reyes (person:dana-reyes)");
    expect(step.outcome.reason).toContain("manage_identity");
  });

  test("never turns a pronoun into somebody's alias", () => {
    const steps = verifyMemoryRoute(
      {
        items: [
          dentistItem({
            ...rawEntity("Dana Reyes", ME.key),
            aliases: ["me", "I", "Dee"],
          } as unknown as ReturnType<typeof rawEntity>),
        ],
      },
      context(),
    );
    const step = steps![0]!;
    if (step.status !== "apply" || step.plan.kind !== "fact") {
      throw new Error("expected a fact");
    }
    expect(step.plan.subject.aliases ?? []).not.toContain("me");
    expect(step.plan.subject.aliases ?? []).not.toContain("I");
  });

  test("does not link the user when the assistant is the one speaking", () => {
    const steps = verifyMemoryRoute(
      {
        items: [
          routeItem({
            kind: "thought",
            domains: ["work"],
            thoughtContent: "I will send the draft on Friday.",
            thoughtType: "task",
            linkedEntities: [rawEntity("me", "person:me")],
          }),
        ],
      },
      context({
        content: "I will send the draft on Friday.",
        sourceType: "assistant_commitment",
      }),
    );
    expect(steps![0]).toMatchObject({
      status: "apply",
      plan: { kind: "thought", linkedEntities: [] },
    });
  });
});

describe("who the user is, stored per account", () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env.MCP_JWT_ISSUER = MCP_ISSUER;
  });

  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  async function setup() {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    return {
      t,
      userId,
      mcp: t.withIdentity({ issuer: MCP_ISSUER, subject: userId }),
      web: t.withIdentity({ issuer: WEB_ISSUER, subject: userId }),
      person: (name: string, key?: string, owner: Id<"users"> = userId) =>
        t.run((ctx) =>
          resolveEntity(ctx, owner, { kind: "person", name, key }),
        ),
      self: (owner: Id<"users"> = userId) =>
        t.run((ctx) => getSelfEntity(ctx, owner)),
    };
  }

  const identity = api.models.memory.mcpActions.manageIdentity;
  const colorFact = {
    subject: { kind: "person" as const, name: "me" },
    predicate: "favorite_color",
    value: { type: "text" as const, value: "green" },
    sourceType: "user_stated" as const,
  };

  test("remember_fact resolves me in code, not to an entity named Me", async () => {
    const { t, mcp, userId, person } = await setup();
    const decoy = await person("Me", "person:old-me");
    const dana = await person("Dana Reyes");

    await expect(
      t.run((ctx) => rememberFact(ctx, userId, colorFact)),
    ).rejects.toThrow("not linked to a person");

    await mcp.mutation(identity, { action: "set", key: dana.key });
    const stored = await t.run((ctx) => rememberFact(ctx, userId, colorFact));
    const fact = await t.run((ctx) => ctx.db.get(stored.factId));
    expect(fact!.subjectEntityId).toBe(dana._id);
    expect(fact!.subjectEntityId).not.toBe(decoy._id);
    expect(fact!.statement).toBe("Dana Reyes — favorite color: green.");
  });

  test("an explicit key for someone else beats the name me", async () => {
    const { t, mcp, userId, person } = await setup();
    const dana = await person("Dana Reyes");
    await mcp.mutation(identity, { action: "set", key: dana.key });
    const other = await t.run((ctx) =>
      resolveEntity(ctx, userId, {
        kind: "person",
        name: "Me",
        key: "person:mei",
      }),
    );
    expect(other._id).not.toBe(dana._id);
  });

  test("lists the people it could be and links nobody by itself", async () => {
    const { t, mcp, userId, person, self } = await setup();
    await person("Alex Kim");
    await person("Dana Reyes");
    await t.run((ctx) =>
      rememberFact(ctx, userId, {
        ...colorFact,
        subject: { kind: "person", name: "Dana Reyes" },
      }),
    );
    const shown = await mcp.mutation(identity, { action: "show" });
    expect(shown.status).toBe("unset");
    expect(shown.candidates.map((c) => c.name)).toEqual([
      "Dana Reyes",
      "Alex Kim",
    ]);
    expect(shown.candidates[0]!.facts).toEqual([
      "Dana Reyes — favorite color: green.",
    ]);
    expect(await self()).toBeNull();
  });

  test("a name that could be several records asks instead of choosing", async () => {
    const { mcp, person, self } = await setup();
    const first = await person("Dana Reyes", "person:dana-1");
    const second = await person("Dana Reyes", "person:dana-2");
    const asked = await mcp.mutation(identity, {
      action: "set",
      name: "Dana Reyes",
    });
    expect(asked.status).toBe("needs_choice");
    expect(asked.candidates.map((c) => c.key).sort()).toEqual([
      first.key,
      second.key,
    ]);
    expect(await self()).toBeNull();

    const chosen = await mcp.mutation(identity, {
      action: "set",
      key: second.key,
    });
    expect(chosen.me?.id).toBe(second._id);
    // The other record is reported, not merged or dropped.
    expect(chosen.candidates.map((c) => c.id)).toEqual([first._id]);
  });

  test("a partial name match asks before starting a new record", async () => {
    const { mcp, person, self } = await setup();
    await person("Dana");
    const asked = await mcp.mutation(identity, {
      action: "set",
      name: "Dana Reyes",
    });
    expect(asked.status).toBe("needs_choice");
    expect(await self()).toBeNull();
    const created = await mcp.mutation(identity, {
      action: "set",
      name: "Dana Reyes",
      createNew: true,
    });
    expect(created).toMatchObject({
      status: "set",
      me: { name: "Dana Reyes" },
    });
  });

  test("starts a record for a brand-new account, but not one called me", async () => {
    const { mcp, self } = await setup();
    await expect(
      mcp.mutation(identity, { action: "set", name: "me" }),
    ).rejects.toThrow("actual name");
    await mcp.mutation(identity, { action: "set", name: "Dana Reyes" });
    expect((await self())?.canonicalName).toBe("Dana Reyes");
  });

  test("keeps the account's domains when linking, and can be cleared", async () => {
    const { t, mcp, person, self } = await setup();
    await mcp.mutation(api.models.memory.mcpActions.manageDomains, {
      action: "set",
      domains: ["health"],
    });
    const dana = await person("Dana Reyes");
    await mcp.mutation(identity, { action: "set", key: dana.key });
    const rows = await t.run((ctx) => ctx.db.query("memorySettings").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      domains: ["health"],
      selfEntityId: dana._id,
    });
    await mcp.mutation(identity, { action: "clear" });
    expect(await self()).toBeNull();
  });

  test("another account can neither be linked nor see the link", async () => {
    const { t, mcp, web, person, self } = await setup();
    const otherId = await t.run((ctx) => ctx.db.insert("users", {}));
    const theirs = await person("Dana Reyes", "person:theirs", otherId);
    await expect(
      mcp.mutation(identity, { action: "set", key: theirs.key }),
    ).rejects.toThrow("No person has the key");
    await expect(
      web.mutation(api.models.facts.public.setIsMe, {
        entityId: theirs._id,
        isMe: true,
      }),
    ).rejects.toThrow("Person not found");
    const mine = await person("Dana Reyes", "person:mine");
    await mcp.mutation(identity, { action: "set", key: mine.key });
    expect(await self(otherId)).toBeNull();
    await expect(
      t.run((ctx) => rememberFact(ctx, otherId, colorFact)),
    ).rejects.toThrow("not linked to a person");
  });

  test("only a person can be me", async () => {
    const { t, web, userId } = await setup();
    const org = await t.run((ctx) =>
      resolveEntity(ctx, userId, { kind: "organization", name: "Acme" }),
    );
    await expect(
      web.mutation(api.models.facts.public.setIsMe, {
        entityId: org._id,
        isMe: true,
      }),
    ).rejects.toThrow("Only a person");
  });

  test("follows a merge, and is unset when the person is forgotten", async () => {
    const { mcp, web, person, self } = await setup();
    const duplicate = await person("Dana", "person:dana");
    const main = await person("Dana Reyes", "person:dana-reyes");
    await web.mutation(api.models.facts.public.setIsMe, {
      entityId: duplicate._id,
      isMe: true,
    });
    await web.mutation(api.models.facts.public.mergeEntities, {
      sourceEntityId: duplicate._id,
      targetEntityId: main._id,
    });
    expect((await self())?._id).toBe(main._id);
    const profile = await web.query(api.models.facts.public.getEntityProfile, {
      entityId: main._id,
    });
    expect(profile?.isMe).toBe(true);
    // The merged-away key still reaches the same person.
    await mcp.mutation(identity, { action: "clear" });
    const relinked = await mcp.mutation(identity, {
      action: "set",
      key: "person:dana",
    });
    expect(relinked.me?.id).toBe(main._id);

    await mcp.mutation(api.models.facts.mcpActions.forgetEntityWithFacts, {
      entityId: main._id,
      reason: "Start over",
    });
    expect(await self()).toBeNull();
    expect((await mcp.mutation(identity, { action: "show" })).status).toBe(
      "unset",
    );
  });

  test("remember gives the router the user even when the note names nobody", async () => {
    const { t, mcp, person } = await setup();
    const dana = await person("Dana Reyes");
    await mcp.mutation(identity, { action: "set", key: dana.key });
    const requests = stubRouter(() => [
      dentistItem(rawEntity("me", "person:me")),
    ]);
    const outcome = await mcp.action(api.models.memory.mcpActions.remember, {
      content: "My dentist is Dr. Okafor.",
      sourceType: "user_stated",
    });
    expect(requests[0]!.knownEntities).toEqual([
      expect.objectContaining({ key: dana.key, isMe: true }),
    ]);
    expect(outcome.items[0]).toMatchObject({
      disposition: "stored",
      statement: "Dana Reyes — dentist: Dr. Okafor.",
    });
    const people = await t.run((ctx) => ctx.db.query("entities").collect());
    expect(people.map((p) => p.canonicalName).sort()).toEqual([
      "Dana Reyes",
      "Dr. Okafor",
    ]);
  });

  test("remember stores nothing about me until the user is linked", async () => {
    const { t, mcp, person } = await setup();
    await person("Dana Reyes");
    stubRouter(() => [dentistItem(rawEntity("me", "person:me"))]);
    const outcome = await mcp.action(api.models.memory.mcpActions.remember, {
      content: "My dentist is Dr. Okafor.",
      sourceType: "user_stated",
    });
    expect(outcome.items[0]).toMatchObject({
      disposition: "needs_confirmation",
      rule: "me_not_set",
    });
    expect(outcome.items[0]!.question).toContain("Dana Reyes");
    expect(await t.run((ctx) => ctx.db.query("facts").collect())).toEqual([]);
  });

  test("shows the router the user's facts that fit the note", async () => {
    const { t, mcp, userId, person } = await setup();
    const dana = await person("Dana Reyes");
    await mcp.mutation(identity, { action: "set", key: dana.key });
    const about = async (predicate: string, value: string) =>
      await t.run((ctx) =>
        rememberFact(ctx, userId, {
          ...colorFact,
          predicate,
          value: { type: "text", value },
        }),
      );
    await about("dentist", "Dr. Okafor");
    for (let i = 0; i < 14; i++)
      await about(`hobby_${"abcdefghijklmn"[i]}`, "x");
    const requests = stubRouter(() => [
      routeItem({ kind: "skip", reason: "nothing new" }),
    ]);
    const send = (content: string) =>
      mcp.action(api.models.memory.mcpActions.remember, {
        content,
        sourceType: "user_stated",
      });
    await send("I like my dentist a lot.");
    await send("Alex painted fences.");
    expect(requests[0]!.existingFacts.map((f) => f.statement)).toContain(
      "Dana Reyes — dentist: Dr. Okafor.",
    );
    expect(requests[1]!.existingFacts).toEqual([]);
  });
});
