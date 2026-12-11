import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { api, internal } from "../../_generated/api";
import schema from "../../schema";
import { modules } from "../../test.setup";
import { rememberFact } from "../facts/model";

const sessionIssuer = "https://auth.example.test";
const mcpIssuer = "https://mcp.example.test";
const ZERO_EMBEDDING = Array.from({ length: 1536 }, () => 0);

describe("paginated brain stats", () => {
  const originalMcpIssuer = process.env.MCP_JWT_ISSUER;

  beforeEach(() => {
    process.env.MCP_JWT_ISSUER = mcpIssuer;
  });

  afterEach(() => {
    if (originalMcpIssuer === undefined) delete process.env.MCP_JWT_ISSUER;
    else process.env.MCP_JWT_ISSUER = originalMcpIssuer;
  });

  test("paginates thoughts and facts across multiple pages and computes exact account totals", async () => {
    const t = convexTest(schema, modules);
    const [ownerId, otherId] = await t.run(async (ctx) => [
      await ctx.db.insert("users", {}),
      await ctx.db.insert("users", {}),
    ]);
    const webSession = t.withIdentity({
      issuer: sessionIssuer,
      subject: ownerId,
    });
    const mcpSession = t.withIdentity({ issuer: mcpIssuer, subject: ownerId });

    await t.run(async (ctx) => {
      const baseThought = {
        userId: ownerId,
        embedding: ZERO_EMBEDDING,
      };
      await ctx.db.insert("thoughts", {
        ...baseThought,
        content: "Thought 1",
        metadata: {
          type: "decision",
          topics: ["ai-brain", "search"],
          people: ["Peter"],
          actionItems: [],
          summary: "Thought 1",
        },
      });
      await ctx.db.insert("thoughts", {
        ...baseThought,
        content: "Thought 2",
        metadata: {
          type: "decision",
          topics: ["ai-brain"],
          people: ["Odin"],
          actionItems: [],
          summary: "Thought 2",
        },
      });
      await ctx.db.insert("thoughts", {
        ...baseThought,
        content: "Thought 3",
        metadata: {
          type: "person_note",
          topics: ["family"],
          people: ["Odin"],
          actionItems: [],
          summary: "Thought 3",
        },
      });
      await ctx.db.insert("thoughts", {
        ...baseThought,
        content: "Superseded thought",
        memoryStatus: "superseded",
        metadata: {
          type: "reference",
          topics: ["old"],
          people: ["Ghost"],
          actionItems: [],
          summary: "Superseded",
        },
      });
      await ctx.db.insert("thoughts", {
        ...baseThought,
        content: "Retracted thought",
        memoryStatus: "retracted",
        metadata: {
          type: "reference",
          topics: ["bad"],
          people: ["Ghost"],
          actionItems: [],
          summary: "Retracted",
        },
      });
      // Another user's thought must not leak into owner stats.
      await ctx.db.insert("thoughts", {
        userId: otherId,
        embedding: ZERO_EMBEDDING,
        content: "Other user thought",
        metadata: {
          type: "idea",
          topics: ["secret"],
          people: ["Stranger"],
          actionItems: [],
          summary: "Other",
        },
      });

      await rememberFact(ctx, ownerId, {
        subject: { key: "person:odin", kind: "person", name: "Odin" },
        predicate: "school",
        value: { type: "text", value: "Middle School" },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, ownerId, {
        subject: { key: "person:odin", kind: "person", name: "Odin" },
        predicate: "school",
        value: { type: "text", value: "High School" },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, ownerId, {
        subject: { key: "person:odin", kind: "person", name: "Odin" },
        predicate: "city",
        value: { type: "text", value: "Friday Harbor" },
        sourceType: "user_stated",
      });
      await rememberFact(ctx, otherId, {
        subject: { key: "person:stranger", kind: "person", name: "Stranger" },
        predicate: "city",
        value: { type: "text", value: "Nowhere" },
        sourceType: "user_stated",
      });
    });

    // Verify pageThoughtStats actually pages with small pageSize=2.
    const activeAt = Date.now();
    const firstPage = await t.query(
      internal.models.thoughts.private.pageThoughtStats,
      { userId: ownerId, activeAt, cursor: null, pageSize: 2 },
    );
    expect(firstPage.isDone).toBe(false);
    expect(firstPage.cursor).not.toBeNull();

    const webStats = await webSession.action(
      api.models.thoughts.publicActions.getStats,
      {},
    );
    const mcpStats = await mcpSession.action(
      api.models.thoughts.mcpActions.getStats,
      {},
    );

    const expected = {
      totalThoughts: 3,
      totalFacts: 2,
      historicalThoughts: 1,
      historicalFacts: 1,
      retractedThoughts: 1,
      retractedFacts: 0,
      byType: [
        { type: "decision", count: 2 },
        { type: "person_note", count: 1 },
      ],
    };
    expect(webStats).toMatchObject(expected);
    expect(mcpStats).toMatchObject(expected);
    expect(webStats.topTopics[0]).toEqual({ topic: "ai-brain", count: 2 });
    expect(webStats.topPeople[0]).toEqual({ person: "Odin", count: 2 });
    expect(webStats.dateRange).toBeDefined();

    // Enforce auth domain separation: MCP identity cannot call web action.
    await expect(
      mcpSession.action(api.models.thoughts.publicActions.getStats, {}),
    ).rejects.toThrow("Not authenticated");
  });
});
