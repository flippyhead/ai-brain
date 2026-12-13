import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";

import { api, internal } from "../../_generated/api";
import schema from "../../schema";
import { modules } from "../../test.setup";
import { DEFAULT_MEMORY_DOMAINS } from "./domains";
import {
  buildRememberSummary,
  isRememberOutcome,
  preflightRemember,
  ROUTER_JSON_SCHEMA,
  verifyMemoryRoute,
  type MemoryRouterContext,
} from "./router";

const TEST_ISSUER = "https://brain.example.test";

function baseContext(overrides: Partial<MemoryRouterContext> = {}): MemoryRouterContext {
  return {
    content: "Alex is now the lead on Project Horizon and we decided to ship on Convex for Q1.",
    sourceType: "user_stated",
    now: Date.UTC(2026, 11, 9, 12),
    allowedDomains: [...DEFAULT_MEMORY_DOMAINS],
    entities: [
      {
        id: "ent-alex",
        key: "person:alex",
        kind: "person",
        name: "Alex",
        aliases: [],
      },
      {
        id: "ent-horizon",
        key: "project:horizon",
        kind: "project",
        name: "Horizon",
        aliases: ["Project Horizon"],
      },
    ],
    facts: [
      {
        id: "fact-existing",
        statement: "Horizon — status: planning.",
        subjectEntityId: "ent-horizon",
        subjectKind: "project",
        predicate: "status",
        domains: ["projects"],
      },
    ],
    thoughts: [
      {
        id: "thought-existing",
        content: "Horizon initial kick-off notes.",
        type: "meeting_note",
        summary: "Horizon kick-off",
        topics: ["Horizon"],
        domains: ["projects"],
        createdAt: Date.UTC(2026, 10, 1),
      },
    ],
    predicates: [
      {
        kind: "project",
        catalog: [
          {
            predicate: "owner",
            valueType: "entity",
            cardinality: "single",
            defaultDomain: "projects",
          },
        ],
        inUse: ["status"],
      },
    ],
    ...overrides,
  };
}

describe("remember router pure pipeline", () => {
  test("preflight refuses credentials before any I/O or model call", () => {
    const result = preflightRemember({
      content: "Save my OpenAI key sk-1234567890abcdefghijklmnop",
    });
    expect(isRememberOutcome(result)).toBe(true);
    if (isRememberOutcome(result)) {
      expect(result.items[0]).toMatchObject({
        kind: "skip",
        disposition: "refused",
        rule: "credential",
      });
      expect(result.summary).toContain("Nothing was stored");
    }
  });

  test("verifies fact + thought split, custom predicates, entity links, domains, and future reviewAt", () => {
    const ctx = baseContext();
    const steps = verifyMemoryRoute(
      {
        items: [
          {
            kind: "fact",
            domains: ["projects"],
            reviewAt: "2027-03-31",
            validFrom: "2026-12-09",
            validTo: null,
            subject: {
              key: "project:horizon",
              kind: "project",
              name: "Horizon",
              aliases: [],
            },
            predicate: "tech_lead",
            value: {
              type: "entity",
              text: null,
              date: null,
              number: null,
              unit: null,
              boolean: null,
              entity: {
                key: "person:alex",
                kind: "person",
                name: "Alex",
                aliases: [],
              },
            },
            cardinality: "single",
            changeKind: "changed",
            changeReason: null,
            thoughtContent: null,
            thoughtType: null,
            linkedEntities: [],
            question: null,
            reason: null,
            citedId: null,
          },
          {
            kind: "thought",
            domains: ["projects", "work"],
            reviewAt: "2026-11-01", // past date -> dropped silently
            validFrom: null,
            validTo: null,
            subject: null,
            predicate: null,
            value: null,
            cardinality: null,
            changeKind: null,
            changeReason: null,
            thoughtContent:
              "Horizon will ship on Convex in Q1 2027 to avoid managing a separate vector store.",
            thoughtType: "decision",
            linkedEntities: [
              { key: "project:horizon", kind: "project", name: "Horizon" },
              { key: null, kind: "person", name: "Alex" },
            ],
            question: null,
            reason: null,
            citedId: null,
          },
        ],
      },
      ctx,
    );

    expect(steps).not.toBeNull();
    expect(steps).toHaveLength(2);
    expect(steps![1]).not.toHaveProperty("plan.linkedEntities.1.key");
    expect(steps![0]).toMatchObject({
      status: "apply",
      plan: {
        kind: "fact",
        predicate: "tech_lead",
        newPredicate: true,
        domains: ["projects"],
        reviewAt: Date.UTC(2027, 2, 31),
      },
    });
    expect(steps![1]).toMatchObject({
      status: "apply",
      plan: {
        kind: "thought",
        domains: ["projects", "work"],
        reviewAt: undefined,
        linkedEntities: [
          { key: "project:horizon", kind: "project", name: "Horizon" },
          { kind: "person", name: "Alex" },
        ],
      },
    });
  });

  test("downgrades rule violations, unknown domains, and hallucinated citations instead of storing", () => {
    const ctx = baseContext();
    const steps = verifyMemoryRoute(
      {
        items: [
          {
            kind: "fact",
            domains: ["invented_domain"],
            reviewAt: null,
            validFrom: null,
            validTo: null,
            subject: { key: "person:alex", kind: "person", name: "Alex", aliases: [] },
            predicate: "role",
            value: {
              type: "text",
              text: "Lead",
              date: null,
              number: null,
              unit: null,
              boolean: null,
              entity: null,
            },
            cardinality: "single",
            changeKind: null,
            changeReason: null,
            thoughtContent: null,
            thoughtType: null,
            linkedEntities: [],
            question: null,
            reason: null,
            citedId: null,
          },
          {
            kind: "fact",
            domains: ["family"],
            reviewAt: null,
            validFrom: null,
            validTo: null,
            subject: { key: "person:alex", kind: "person", name: "Alex", aliases: [] },
            predicate: "spouse",
            value: {
              type: "text",
              text: "Morgan",
              date: null,
              number: null,
              unit: null,
              boolean: null,
              entity: null,
            },
            cardinality: "single",
            changeKind: null,
            changeReason: null,
            thoughtContent: null,
            thoughtType: null,
            linkedEntities: [],
            question: null,
            reason: null,
            citedId: null,
          },
          {
            kind: "skip",
            domains: [],
            reviewAt: null,
            validFrom: null,
            validTo: null,
            subject: null,
            predicate: null,
            value: null,
            cardinality: null,
            changeKind: null,
            changeReason: null,
            thoughtContent: null,
            thoughtType: null,
            linkedEntities: [],
            question: null,
            reason: "Already stored",
            citedId: "hallucinated-id-999",
          },
        ],
      },
      ctx,
    );

    expect(steps).not.toBeNull();
    expect(steps![0]).toMatchObject({
      status: "outcome",
      outcome: { disposition: "needs_confirmation", rule: "unknown_domain" },
    });
    expect(steps![1]).toMatchObject({
      status: "outcome",
      outcome: {
        disposition: "needs_confirmation",
        rule: "relationship_needs_entity",
      },
    });
    expect(steps![2]).toMatchObject({
      status: "outcome",
      outcome: { disposition: "needs_confirmation", rule: "unknown_citation" },
    });
  });

  test("rejects invalid validity dates and reversed validity windows instead of stripping bounds", () => {
    const ctx = baseContext();
    const steps = verifyMemoryRoute(
      {
        items: [
          {
            kind: "fact",
            domains: ["projects"],
            reviewAt: null,
            validFrom: "2026-12-31",
            validTo: "2026-01-01",
            subject: {
              key: "project:horizon",
              kind: "project",
              name: "Horizon",
              aliases: [],
            },
            predicate: "status",
            value: {
              type: "text",
              text: "active",
              date: null,
              number: null,
              unit: null,
              boolean: null,
              entity: null,
            },
            cardinality: "single",
            changeKind: null,
            changeReason: null,
            thoughtContent: null,
            thoughtType: null,
            linkedEntities: [],
            question: null,
            reason: null,
            citedId: null,
          },
          {
            kind: "thought",
            domains: ["projects"],
            reviewAt: null,
            validFrom: "not-a-date",
            validTo: null,
            subject: null,
            predicate: null,
            value: null,
            cardinality: null,
            changeKind: null,
            changeReason: null,
            thoughtContent: "Horizon temporary sprint.",
            thoughtType: "decision",
            linkedEntities: [],
            question: null,
            reason: null,
            citedId: null,
          },
        ],
      },
      ctx,
    );

    expect(steps).not.toBeNull();
    expect(steps![0]).toMatchObject({
      status: "outcome",
      outcome: {
        disposition: "needs_confirmation",
        reason: "validFrom must be earlier than validTo",
      },
    });
    expect(steps![1]).toMatchObject({
      status: "outcome",
      outcome: {
        disposition: "needs_confirmation",
      },
    });
  });

  test("builds a clean plain summary sentence", () => {
    expect(
      buildRememberSummary([
        { kind: "fact", disposition: "stored", domains: ["projects"], links: [] },
        { kind: "thought", disposition: "stored", domains: ["projects"], links: [] },
        { kind: "ask", disposition: "needs_confirmation", domains: [], links: [] },
      ]),
    ).toBe("Saved 1 fact and 1 thought; 1 item needs confirmation.");
  });

  test("ROUTER_JSON_SCHEMA complies with Anthropic structured-output constraints", () => {
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      // Anthropic output_config.format.json_schema rejects maxItems and
      // rejects enum paired with a nullable type array (must use anyOf).
      expect(obj).not.toHaveProperty("maxItems");
      if (Array.isArray(obj.type) && "enum" in obj) {
        throw new Error(
          `Nullable enum must use anyOf rather than type array + enum: ${JSON.stringify(obj)}`,
        );
      }
      for (const value of Object.values(obj)) {
        if (Array.isArray(value)) value.forEach(walk);
        else walk(value);
      }
    };
    walk(ROUTER_JSON_SCHEMA);
  });
});

describe("convex integration: editable domains, remember router, thoughtLinks, dueLast", () => {
  const originalOpenAi = process.env.OPENAI_API_KEY;
  const originalAnthropic = process.env.ANTHROPIC_API_KEY;
  const originalIssuer = process.env.MCP_JWT_ISSUER;

  afterEach(() => {
    process.env.OPENAI_API_KEY = originalOpenAi;
    process.env.ANTHROPIC_API_KEY = originalAnthropic;
    if (originalIssuer === undefined) delete process.env.MCP_JWT_ISSUER;
    else process.env.MCP_JWT_ISSUER = originalIssuer;
    vi.restoreAllMocks();
  });

  test("manageDomains lazily initializes defaults and lets an account add/remove/set domains", async () => {
    process.env.MCP_JWT_ISSUER = TEST_ISSUER;
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) =>
      ctx.db.insert("users", { name: "Peter" }),
    );
    const authed = t.withIdentity({ subject: userId, issuer: TEST_ISSUER });

    const initial = await authed.query(api.models.memory.mcpQueries.getDomains, {});
    expect(initial).toEqual([...DEFAULT_MEMORY_DOMAINS]);

    const added = await authed.mutation(api.models.memory.mcpActions.manageDomains, {
      action: "add",
      domains: ["Aviation", "COPA"],
    });
    expect(added.added).toEqual(["aviation", "copa"]);
    expect(added.domains).toContain("aviation");
    expect(added.domains).toContain("copa");

    const removed = await authed.mutation(api.models.memory.mcpActions.manageDomains, {
      action: "remove",
      domains: ["copa"],
    });
    expect(removed.removed).toEqual(["copa"]);
    expect(removed.domains).not.toContain("copa");
  });

  test("remember commits facts + thoughts with domains, reviewAt, and thoughtLinks, and recallLinkedThoughts surfaces them", async () => {
    process.env.MCP_JWT_ISSUER = TEST_ISSUER;
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.ANTHROPIC_API_KEY = "test-anthropic-key";

    const vector = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = String(url);
      if (target.includes("openai.com")) {
        return new Response(
          JSON.stringify({ data: [{ embedding: vector }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (target.includes("anthropic.com")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          system?: string;
        };
        // Router call vs captureThought classifier call
        if (body.system?.includes("You route plain-language user notes")) {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    items: [
                      {
                        kind: "fact",
                        domains: ["projects"],
                        reviewAt: "2028-01-01",
                        validFrom: null,
                        validTo: null,
                        subject: {
                          key: "project:beacon",
                          kind: "project",
                          name: "Beacon",
                          aliases: [],
                        },
                        predicate: "hosting",
                        value: {
                          type: "text",
                          text: "Vercel + Convex",
                          date: null,
                          number: null,
                          unit: null,
                          boolean: null,
                          entity: null,
                        },
                        cardinality: "single",
                        changeKind: null,
                        changeReason: null,
                        thoughtContent: null,
                        thoughtType: null,
                        linkedEntities: [],
                        question: null,
                        reason: null,
                        citedId: null,
                      },
                      {
                        kind: "thought",
                        domains: ["projects"],
                        reviewAt: "2028-01-01",
                        validFrom: null,
                        validTo: null,
                        subject: null,
                        predicate: null,
                        value: null,
                        cardinality: null,
                        changeKind: null,
                        changeReason: null,
                        thoughtContent:
                          "Beacon uses Convex for hybrid vector+keyword search so there is no second database to operate.",
                        thoughtType: "decision",
                        linkedEntities: [
                          { key: "project:beacon", kind: "project", name: "Beacon" },
                        ],
                        question: null,
                        reason: null,
                        citedId: null,
                      },
                    ],
                  }),
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // captureThought's internal analyzeThought call
        return new Response(
          JSON.stringify({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  action: "ADD",
                  relatedThoughtIds: [],
                  reason: "Durable architecture decision",
                  replacementContent: null,
                  metadata: {
                    type: "decision",
                    topics: ["Beacon", "Convex"],
                    people: [],
                    actionItems: [],
                    summary: "Beacon uses Convex for hybrid search",
                  },
                }),
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    });

    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) =>
      ctx.db.insert("users", { name: "Peter" }),
    );
    const authed = t.withIdentity({ subject: userId, issuer: TEST_ISSUER });

    const outcome = await authed.action(api.models.memory.mcpActions.remember, {
      content:
        "Beacon is hosted on Vercel + Convex because we want hybrid search without running a second database.",
      sourceType: "user_stated",
    });

    expect(outcome.summary).toBe("Saved 1 fact and 1 thought.");
    expect(outcome.items).toHaveLength(2);
    expect(outcome.items[0]).toMatchObject({
      kind: "fact",
      disposition: "stored",
      domains: ["projects"],
      reviewAt: "2028-01-01",
    });
    expect(outcome.items[1]).toMatchObject({
      kind: "thought",
      disposition: "stored",
      domains: ["projects"],
      reviewAt: "2028-01-01",
    });
    expect(outcome.items[1]!.links).toHaveLength(1);
    expect(outcome.items[1]!.links[0]!.key).toBe("project:beacon");

    // Exact entity recall surfaces the linked thought via thoughtLinks!
    const linked = await authed.query(
      api.models.memory.mcpQueries.recallLinkedThoughts,
      { query: "Tell me about Beacon", limit: 5 },
    );
    expect(linked).toHaveLength(1);
    expect(linked[0]!.matchedEntity.name).toBe("Beacon");
    expect(linked[0]!.domains).toEqual(["projects"]);

    // Domain filtering works on both linked thoughts and facts
    const filteredOut = await authed.query(
      api.models.memory.mcpQueries.recallLinkedThoughts,
      { query: "Tell me about Beacon", limit: 5, domains: ["health"] },
    );
    expect(filteredOut).toEqual([]);

    const factMatch = await authed.query(api.models.facts.mcpQueries.search, {
      query: "Beacon hosting",
      domains: ["projects"],
    });
    expect(factMatch).toHaveLength(1);
    expect(factMatch[0]!.domains).toEqual(["projects"]);

    const factFilteredOut = await authed.query(api.models.facts.mcpQueries.search, {
      query: "Beacon hosting",
      domains: ["family"],
    });
    expect(factFilteredOut).toEqual([]);

    // Account backup exports both memorySettings and thoughtLinks
    await authed.mutation(api.models.memory.mcpActions.manageDomains, {
      action: "add",
      domains: ["aviation"],
    });
    const exportedSettings = await t.query(
      internal.models.export.private.collectionPage,
      { userId, collection: "memorySettings" },
    );
    expect(exportedSettings.rows).toHaveLength(1);
    const exportedLinks = await t.query(
      internal.models.export.private.collectionPage,
      { userId, collection: "thoughtLinks" },
    );
    expect(exportedLinks.rows).toHaveLength(1);

    // Forgetting the thought cleans up its thoughtLinks
    const thoughtId = outcome.items[1]!.id!;
    await t.mutation(internal.models.thoughts.private.setCoreStatus, {
      userId,
      id: thoughtId as never,
      isCore: false,
    });
    await authed.mutation(api.models.thoughts.mcpMutations.forgetThought, {
      thoughtId: thoughtId as never,
      reason: "Test cleanup",
    });
    const linksAfterForget = await t.run(async (ctx) =>
      ctx.db.query("thoughtLinks").collect(),
    );
    expect(linksAfterForget).toHaveLength(0);
  });
});
