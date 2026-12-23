import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import schema from "../../schema";
import { modules } from "../../test.setup";
import { rememberFact, type RememberFactArgs } from "./model";

const ISSUER = "https://mcp.example.test";
const DAY = 24 * 60 * 60 * 1000;
const NOON = Date.UTC(2026, 5, 15, 12);

describe("ending and retracting facts that have no replacement", () => {
  const originalIssuer = process.env.MCP_JWT_ISSUER;

  beforeEach(() => {
    process.env.MCP_JWT_ISSUER = ISSUER;
    vi.useFakeTimers({ toFake: ["Date"], now: NOON });
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalIssuer === undefined) delete process.env.MCP_JWT_ISSUER;
    else process.env.MCP_JWT_ISSUER = originalIssuer;
  });

  const { end, retract, restore } = api.models.facts.mcpActions;

  async function setup() {
    const t = convexTest(schema, modules);
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const mcp = t.withIdentity({ issuer: ISSUER, subject: userId });
    const store = (
      predicate: string,
      value: string,
      extra: Partial<RememberFactArgs> = {},
    ) =>
      t.run(
        async (ctx) =>
          await rememberFact(ctx, userId, {
            subject: { kind: "person", name: "Dana Reyes" },
            predicate,
            value: { type: "text", value },
            sourceType: "user_stated",
            ...extra,
          }),
      );
    const recall = async (query: string, includeHistorical = false) =>
      (
        await mcp.query(api.models.facts.mcpQueries.search, {
          query,
          includeHistorical,
        })
      ).map((fact) => fact.id);
    const read = (id: Id<"facts">) => t.run((ctx) => ctx.db.get(id));
    return { t, userId, mcp, store, recall, read };
  }

  test("an ended fact leaves recall and stays in history with date and reason", async () => {
    const { mcp, store, recall, read } = await setup();
    const { factId } = await store("employer", "Acme");
    expect(await recall("Dana employer")).toEqual([factId]);

    const result = await mcp.mutation(end, {
      factId,
      reason: "Quit",
      endsOn: "2026-05-29",
    });
    expect(result).toMatchObject({ outcome: "ended", endsOn: "2026-05-29" });
    expect(await recall("Dana employer")).toEqual([]);
    expect(await recall("Dana employer", true)).toEqual([factId]);
    const fact = (await read(factId))!;
    expect(fact).toMatchObject({ status: "superseded", changeReason: "Quit" });
    expect(fact.supersededBy).toBeUndefined();
    expect(new Date(fact.validTo!).toISOString().slice(0, 10)).toBe(
      "2026-05-29",
    );
    const [hydrated] = await mcp.query(api.models.facts.mcpQueries.search, {
      query: "Dana employer",
      includeHistorical: true,
    });
    expect(hydrated!.ended).toBe(true);
  });

  test("no end date is invented when none was given", async () => {
    const { mcp, store, read } = await setup();
    const { factId } = await store("employer", "Acme");
    const result = await mcp.mutation(end, { factId, reason: "Quit" });
    expect(result.endsOn).toBeUndefined();
    expect((await read(factId))!.validTo).toBeUndefined();
  });

  test("a future end date keeps the fact current through that day", async () => {
    const { mcp, store, recall, read } = await setup();
    const { factId } = await store("lease", "12 Elm Street");
    const result = await mcp.mutation(end, {
      factId,
      reason: "Lease ends",
      endsOn: "2026-06-30",
    });
    expect(result.outcome).toBe("end_scheduled");
    expect((await read(factId))!.status).toBe("current");
    vi.setSystemTime(Date.UTC(2026, 5, 30, 23));
    expect(await recall("Dana lease")).toEqual([factId]);
    vi.setSystemTime(Date.UTC(2026, 6, 1));
    expect(await recall("Dana lease")).toEqual([]);
    expect(await recall("Dana lease", true)).toEqual([factId]);
  });

  test("restating a stored value with an end date schedules it", async () => {
    const { store, recall, read } = await setup();
    const { factId } = await store("lease", "12 Elm Street");
    const again = await store("lease", "12 Elm Street", {
      validTo: Date.UTC(2026, 5, 30),
    });
    expect(again).toMatchObject({ factId, operation: "end_scheduled" });
    expect((await read(factId))!.ending?.kind).toBe("ended");
    const repeat = await store("lease", "12 Elm Street", {
      validTo: Date.UTC(2026, 5, 30),
    });
    expect(repeat.operation).toBe("noop");
    vi.setSystemTime(Date.UTC(2026, 6, 1));
    expect(await recall("Dana lease")).toEqual([]);
  });

  test("a fact that ends today stays current until the day is over", async () => {
    const { mcp, store, recall } = await setup();
    const { factId } = await store("lease", "12 Elm Street");
    const result = await mcp.mutation(end, {
      factId,
      reason: "Lease ends",
      endsOn: "2026-06-15",
    });
    expect(result.outcome).toBe("end_scheduled");
    expect(await recall("Dana lease")).toEqual([factId]);
    vi.setSystemTime(Date.UTC(2026, 5, 16));
    expect(await recall("Dana lease")).toEqual([]);
  });

  test("restating a stored value keeps an exact cutoff time", async () => {
    const { store, read } = await setup();
    const { factId } = await store("lease", "12 Elm Street");
    const cutoff = Date.UTC(2026, 5, 30, 12);
    const again = await store("lease", "12 Elm Street", { validTo: cutoff });
    expect(again.operation).toBe("end_scheduled");
    expect((await read(factId))!.validTo).toBe(cutoff);

    const today = Date.UTC(2026, 5, 15);
    await store("lease", "12 Elm Street", { validTo: today });
    expect((await read(factId))!.validTo).toBe(today + DAY - 1);
  });

  test("a later value does not rewrite why a lapsed fact ended", async () => {
    const { mcp, store, read } = await setup();
    const { factId } = await store("lease", "12 Elm Street");
    await mcp.mutation(end, {
      factId,
      reason: "Lease ends",
      endsOn: "2026-06-30",
    });
    vi.setSystemTime(Date.UTC(2026, 6, 5));
    const next = await store("lease", "9 Oak Avenue");
    expect(next.operation).toBe("stored");
    expect(await read(factId)).toMatchObject({ changeReason: "Lease ends" });
    await expect(mcp.mutation(restore, { factId })).rejects.toThrow(
      "is current now",
    );
  });

  test("a retracted fact is hidden from history too", async () => {
    const { mcp, store, recall, read } = await setup();
    const { factId } = await store("allergy", "walnuts", { validFrom: 0 });
    const result = await mcp.mutation(retract, {
      factId,
      reason: "Misheard",
    });
    expect(result.outcome).toBe("retracted");
    expect(await recall("Dana allergy")).toEqual([]);
    expect(await recall("Dana allergy", true)).toEqual([]);
    const fact = (await read(factId))!;
    expect(fact).toMatchObject({
      status: "retracted",
      changeReason: "Misheard",
    });
    expect(fact.validFrom).toBeUndefined();
  });

  test("ending one of several values leaves the others alone", async () => {
    const { mcp, store, recall, read } = await setup();
    const many = { cardinality: "multiple" } as const;
    const chess = await store("hobby", "chess", many);
    const tennis = await store("hobby", "tennis", many);
    const before = await read(tennis.factId);
    await mcp.mutation(end, { factId: chess.factId, reason: "Stopped" });
    expect(await recall("Dana hobby")).toEqual([tennis.factId]);
    expect(await read(tennis.factId)).toEqual(before);
    await mcp.mutation(restore, { factId: chess.factId });
    expect((await recall("Dana hobby")).sort()).toEqual(
      [chess.factId, tennis.factId].sort(),
    );
  });

  test.each([
    ["an end", end, { endsOn: "2026-06-10" }],
    ["a scheduled end", end, { endsOn: "2026-07-31" }],
    ["a retraction", retract, {}],
  ])("restore undoes %s completely", async (_label, mutation, extra) => {
    const { mcp, store, recall, read } = await setup();
    const { factId } = await store("employer", "Acme", {
      validFrom: NOON - 100 * DAY,
      changeReason: "New job",
    });
    const before = (await read(factId))!;
    await mcp.mutation(mutation as typeof end, {
      factId,
      reason: "Mistake",
      ...extra,
    });
    await mcp.mutation(restore, { factId });
    const { updatedAt: _updatedAt, ...after } = (await read(factId))!;
    expect(after).toEqual(before);
    expect(await recall("Dana employer")).toEqual([factId]);
    await expect(mcp.mutation(restore, { factId })).rejects.toThrow(
      "Only a fact that was ended or retracted",
    );
  });

  test("undo returns to before the first of several end dates", async () => {
    const { mcp, store, read } = await setup();
    const { factId } = await store("lease", "12 Elm Street");
    await mcp.mutation(end, { factId, reason: "One", endsOn: "2026-06-30" });
    await mcp.mutation(end, { factId, reason: "Two", endsOn: "2026-07-31" });
    await mcp.mutation(end, { factId, reason: "Left early" });
    expect((await read(factId))!.validTo).toBeUndefined();
    await mcp.mutation(restore, { factId });
    const fact = (await read(factId))!;
    expect(fact.status).toBe("current");
    expect(fact.validTo).toBeUndefined();
    expect(fact.changeReason).toBeUndefined();
  });

  test("restore refuses when a newer value has taken over", async () => {
    const { mcp, store } = await setup();
    const acme = await store("employer", "Acme");
    await mcp.mutation(end, { factId: acme.factId, reason: "Quit" });
    vi.setSystemTime(NOON + DAY);
    const globex = await store("employer", "Globex");
    await expect(
      mcp.mutation(restore, { factId: acme.factId }),
    ).rejects.toThrow("Globex");

    await store("employer", "Initech");
    await expect(
      mcp.mutation(restore, { factId: globex.factId }),
    ).rejects.toThrow("replaced by a newer value");
  });

  test("only a current fact with a real, possible date can be ended", async () => {
    const { mcp, store } = await setup();
    const { factId } = await store("employer", "Acme", {
      validFrom: Date.UTC(2026, 3, 1),
    });
    const attempt = (endsOn: string) =>
      mcp.mutation(end, { factId, reason: "Quit", endsOn });
    await expect(attempt("2026-02-30")).rejects.toThrow("real date");
    await expect(attempt("2026-03-01")).rejects.toThrow("only starts on");
    await expect(mcp.mutation(end, { factId, reason: "  " })).rejects.toThrow(
      "reason",
    );
    await mcp.mutation(end, { factId, reason: "Quit" });
    await expect(attempt("2026-06-01")).rejects.toThrow("already ended");
    await expect(
      mcp.mutation(retract, { factId, reason: "Wrong" }),
    ).rejects.toThrow("already ended");
  });

  test("another account cannot end, retract, or restore a fact", async () => {
    const { t, mcp, store, read } = await setup();
    const { factId } = await store("employer", "Acme");
    const otherId = await t.run((ctx) => ctx.db.insert("users", {}));
    const other = t.withIdentity({ issuer: ISSUER, subject: otherId });
    const args = { factId, reason: "Not mine" };
    await expect(other.mutation(end, args)).rejects.toThrow("Fact not found");
    await expect(other.mutation(retract, args)).rejects.toThrow(
      "Fact not found",
    );
    expect((await read(factId))!.status).toBe("current");
    await mcp.mutation(end, args);
    await expect(other.mutation(restore, { factId })).rejects.toThrow(
      "Fact not found",
    );
  });
});
