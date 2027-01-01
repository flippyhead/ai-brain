/**
 * A save that fails only on format must still be stored, and the receipt must
 * say how. Refusals and real questions must not be stored by the same route.
 * All names and amounts are made up.
 */
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import schema from "../../schema";
import { mergeEntitiesModel } from "../facts/entities";
import { modules } from "../../test.setup";
import type { RememberInput } from "./router";
import {
  rawEntity,
  rawTextValue,
  routeItem,
  stubRouter,
  type RawRouteItem,
} from "./remember.harness";

const ISSUER = "https://mcp.example.test";
const DANA = rawEntity("Dana Reyes", "person:dana-reyes");

const amount = (number: number) => ({
  ...rawTextValue(null),
  type: "number",
  number,
  unit: "USD",
});

const ADMIT = { action: "ADD", reason: "Durable" };

const figure = (predicate: string, number: number, extra = {}) =>
  routeItem({
    domains: ["finance"],
    subject: DANA,
    predicate,
    value: amount(number),
    cardinality: "single",
    ...extra,
  });

describe("remember keeps saves that fail only on format", () => {
  beforeEach(() => {
    process.env.MCP_JWT_ISSUER = ISSUER;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function account() {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("users", { name: "Dana Reyes" });
      await ctx.db.insert("entities", {
        userId: id,
        key: "person:dana-reyes",
        kind: "person",
        canonicalName: "Dana Reyes",
        normalizedName: "dana reyes",
        aliases: [],
        normalizedAliases: [],
      });
      return id;
    });
    const authed = t.withIdentity({ subject: userId, issuer: ISSUER });
    const remember = async (
      content: string,
      items: RawRouteItem[],
      analysis?: Record<string, unknown> | null,
      sourceType: RememberInput["sourceType"] = "user_stated",
    ) => {
      vi.restoreAllMocks();
      stubRouter(() => items, undefined, analysis);
      return await authed.action(api.models.memory.mcpActions.remember, {
        content,
        sourceType,
        ...(sourceType === "user_confirmed"
          ? { sourceRef: "email: invoice summary" }
          : {}),
      });
    };
    const facts = () =>
      t.run(async (ctx) => await ctx.db.query("facts").collect());
    const thoughts = () =>
      t.run(async (ctx) => await ctx.db.query("thoughts").collect());
    return {
      t,
      userId: userId as Id<"users">,
      authed,
      remember,
      facts,
      thoughts,
    };
  }

  const income = (
    year: number,
    earned: number,
    spent: number,
  ): [string, RawRouteItem[]] => [
    `My ${year} consulting income was $${earned} and costs were $${spent}`,
    [
      figure(`consulting_income_${year}`, earned),
      figure(`consulting_costs_${year}`, spent),
    ],
  ];

  test("a yearly figure is stored on the first call, with its year", async () => {
    const { remember, facts } = await account();
    const outcome = await remember(...income(2026, 50_000, 8_000));

    expect(outcome.summary).toBe("Saved 2 facts.");
    expect(outcome.items[0]).toMatchObject({
      disposition: "stored",
      predicate: "consulting_income",
      period: "2026",
      statement: "Dana Reyes — consulting income: 50000 USD (2026).",
      reason: expect.stringContaining("2026"),
    });
    expect((await facts()).map((f) => [f.predicate, f.period])).toEqual([
      ["consulting_income", "2026"],
      ["consulting_costs", "2026"],
    ]);
  });

  test.each([
    [2025, 2026],
    [2026, 2025],
  ])("%i then %i are both kept and both recalled", async (first, second) => {
    const { remember, authed } = await account();
    await remember(...income(first, 50_000, 8_000));
    // Costs are equal in both years: a repeat amount is not a repeat fact.
    const outcome = await remember(...income(second, 61_000, 8_000));
    expect(outcome.items.map((i) => i.disposition)).toEqual([
      "stored",
      "stored",
    ]);

    const found = await authed.query(api.models.facts.mcpQueries.search, {
      query: "consulting",
    });
    expect(found.map((f) => f.statement).sort()).toEqual(
      [
        `Dana Reyes — consulting costs: 8000 USD (${first}).`,
        `Dana Reyes — consulting costs: 8000 USD (${second}).`,
        `Dana Reyes — consulting income: 50000 USD (${first}).`,
        `Dana Reyes — consulting income: 61000 USD (${second}).`,
      ].sort(),
    );
  });

  test("a new value for one year replaces only that year", async () => {
    const { remember, facts } = await account();
    await remember(...income(2025, 50_000, 8_000));
    await remember(...income(2026, 61_000, 9_000));
    const outcome = await remember("My 2026 consulting income was $62,000", [
      figure("consulting_income_2026", 62_000, { changeKind: "corrected" }),
    ]);

    expect(outcome.items[0]!.disposition).toBe("corrected");
    const income_ = (await facts()).filter(
      (f) => f.predicate === "consulting_income",
    );
    expect(income_.map((f) => [f.period, f.status])).toEqual([
      ["2025", "current"],
      ["2026", "retracted"],
      ["2026", "current"],
    ]);
  });

  test("a year's figure stays recallable after the year ends", async () => {
    const { remember, facts } = await account();
    await remember("My 2025 consulting income was $50,000", [
      figure("consulting_income_2025", 50_000, {
        validFrom: "2025-01-01",
        validTo: "2025-12-31",
      }),
    ]);
    const [fact] = await facts();
    expect(fact).toMatchObject({ period: "2025", status: "current" });
    expect(fact!.validTo).toBeUndefined();
  });

  test.each([
    ["2026-03-01", "2026-06-30"],
    [null, "2026-06-30"],
    ["2026-03-01", null],
  ])("part-year dates %s to %s are kept", async (validFrom, validTo) => {
    const { remember, facts } = await account();
    await remember("The 2026 retainer was $500 a month for part of the year", [
      figure("monthly_retainer_2026", 500, { validFrom, validTo }),
    ]);
    const [fact] = await facts();
    expect(fact!.period).toBe("2026");
    expect(fact!.validFrom).toBe(validFrom ? Date.parse(validFrom) : undefined);
    expect(fact!.validTo).toBe(validTo ? Date.parse(validTo) : undefined);
  });

  test("an unknown domain is dropped, not the fact", async () => {
    const { remember, facts } = await account();
    const outcome = await remember("My accountant is in Springfield", [
      routeItem({
        domains: ["taxes", "finance"],
        subject: DANA,
        predicate: "accountant_city",
        value: rawTextValue("Springfield"),
      }),
    ]);
    expect(outcome.items[0]).toMatchObject({
      disposition: "stored",
      domains: ["finance"],
    });
    expect(await facts()).toHaveLength(1);
  });

  const MALFORMED: Array<[string, RawRouteItem]> = [
    ["two years in the predicate", figure("income_2025_to_2026", 9_000)],
    ["nothing left once the year is gone", figure("y2026", 9_000)],
    [
      "a text value that is too long",
      figure("work_history", 0, { value: rawTextValue("a".repeat(201)) }),
    ],
    [
      "a relationship given as text",
      figure("sibling", 0, { value: rawTextValue("Robin") }),
    ],
    ["no value", figure("consulting_income", 0, { value: null })],
    [
      "a reversed validity window",
      figure("retainer", 5, { validFrom: "2026-05-01", validTo: "2026-04-01" }),
    ],
  ];
  const NOTE = "Across 2025 and 2026 the Harbor contract paid me $9,000";

  test.each(MALFORMED)(
    "%s: the original statement is kept as one thought",
    async (_name, item) => {
      const { remember, facts, thoughts } = await account();
      // The narrative gate would send a precise claim back to remember_fact,
      // which has already turned it down.
      const outcome = await remember(NOTE, [item, item], {
        action: "ASK",
        reason: "Route this to remember_fact",
      });

      expect(await facts()).toHaveLength(0);
      expect((await thoughts()).map((t) => t.content)).toEqual([NOTE]);
      expect(outcome.items).toHaveLength(1);
      expect(outcome.items[0]).toMatchObject({
        kind: "thought",
        disposition: "stored",
        fallback: true,
        reason: expect.stringContaining("original statement"),
      });
      expect(outcome.summary).toBe(
        "Saved 1 thought (kept as your original statement because it did not fit a structured fact).",
      );
    },
  );

  // The model is asked to ASK, but sometimes replaces or retracts the fact.
  test.each(["ASK", "SUPERSEDE", "RETRACT"])(
    "the fallback does not store a contradiction of a stored fact (%s)",
    async (action) => {
      const { remember, facts, thoughts } = await account();
      await remember("My contractor tier is gold", [
        figure("contractor_tier", 0, { value: rawTextValue("gold") }),
      ]);
      const [stored] = await facts();
      const outcome = await remember(
        "My contractor tier is silver",
        [figure("contractor_tier", 0, { value: null })],
        {
          action,
          reason: "This contradicts the stored tier",
          relatedThoughtIds: [stored!._id],
          contradictsFact: action === "ASK",
          replacementContent:
            action === "ASK" ? null : "The contractor tier is silver",
        },
      );
      expect(await thoughts()).toHaveLength(0);
      expect(outcome.items[0]).toMatchObject({
        disposition: "needs_confirmation",
        reason: expect.stringContaining("contradicts the stored tier"),
      });
    },
  );

  test("the fallback stores a note that only relates to a stored fact", async () => {
    const { remember, facts, thoughts } = await account();
    await remember("My 2025 income was $50,000", [
      figure("income_2025", 50_000),
    ]);
    const [stored] = await facts();
    await remember(NOTE, [figure("income_2025_to_2026", 9_000)], {
      action: "ASK",
      reason: "May be part of the yearly total",
      relatedThoughtIds: [stored!._id],
      contradictsFact: false,
    });
    expect(await thoughts()).toHaveLength(1);
  });

  // The admission check is the last one that can spot a secret in plain prose.
  test.each([
    ["is down", null],
    ["declines it", { action: "SKIP", reason: "Sensitive" }],
  ])(
    "nothing is stored, or reported as saved, when the admission check %s",
    async (_name, analysis) => {
      const { remember, thoughts } = await account();
      const outcome = await remember(
        NOTE,
        [figure("income_2025_to_2026", 9_000)],
        analysis,
      );
      expect(await thoughts()).toHaveLength(0);
      expect(outcome.summary).not.toContain("Saved");
      expect(outcome.items[0]!.reason).not.toContain("was saved");
    },
  );

  test("the fallback keeps where a verified fact came from", async () => {
    const { remember, thoughts } = await account();
    await remember(
      NOTE,
      [figure("income_2025_to_2026", 9_000)],
      ADMIT,
      "user_confirmed",
    );
    expect((await thoughts())[0]).toMatchObject({
      sourceType: "user_confirmed",
      sourceRef: "email: invoice summary",
    });
  });

  test("an assistant commitment is not stored past the grounding check", async () => {
    const { remember, thoughts } = await account();
    await remember(
      NOTE,
      [figure("retainer", 5, { validFrom: "not-a-date" })],
      { action: "ASK", reason: "Reads as a user fact" },
      "assistant_commitment",
    );
    expect(await thoughts()).toHaveLength(0);
  });

  test("a secret is refused before anything runs", async () => {
    const { remember, facts, thoughts } = await account();
    const outcome = await remember("My 2026 vault password: hunter2xyz", [
      figure("vault_2026", 1),
    ]);
    expect(outcome.items[0]).toMatchObject({ disposition: "refused" });
    expect(await facts()).toHaveLength(0);
    expect(await thoughts()).toHaveLength(0);
  });

  // Secrets worded so the text patterns miss them; only the router notices.
  const QUIET_SECRET = "For the 2026 vault use the word marigold";
  test.each<[string, RawRouteItem]>([
    [
      "a secret predicate",
      figure("password", 0, { value: rawTextValue("marigold") }),
    ],
    [
      "a secret predicate with a year",
      figure("password_2026", 0, { value: rawTextValue("marigold") }),
    ],
    [
      "a secret predicate with a qualifier",
      figure("vault_password_2026", 0, { value: rawTextValue("marigold") }),
    ],
    [
      "a secret that is also malformed",
      figure("password", 0, {
        value: rawTextValue("marigold"),
        validFrom: "not-a-date",
        citedId: "made-up-id",
      }),
    ],
    [
      "a secret the router skips",
      routeItem({ kind: "skip", domains: [], reason: "This is a credential" }),
    ],
  ])("%s never reaches the fallback", async (_name, secret) => {
    const { remember, facts, thoughts } = await account();
    const outcome = await remember(
      QUIET_SECRET,
      [secret, figure("income_2025_to_2026", 1)],
      ADMIT,
    );
    expect(await facts()).toHaveLength(0);
    expect(await thoughts()).toHaveLength(0);
    expect(outcome.summary).not.toContain("Saved");
    if (secret.kind === "fact") {
      expect(outcome.items[0]).toMatchObject({
        disposition: "refused",
        rule: "credential",
      });
    }
  });

  test.each([
    "api-key",
    "Vault Password",
    "password_2025_2026",
    "2025_2026_password",
    "password_for_vault",
    "apiKey",
    "passwords",
    "DBPassword",
    "AWSSecret",
    "dbpassword",
    "pass_word",
  ])(
    "the secret predicate %s is refused however it is written",
    async (name) => {
      const { remember, facts, thoughts } = await account();
      const outcome = await remember(
        QUIET_SECRET,
        [figure(name, 0, { value: rawTextValue("marigold") })],
        ADMIT,
      );
      expect(outcome.items[0]).toMatchObject({
        disposition: "refused",
        rule: "credential",
      });
      expect(await facts()).toHaveLength(0);
      expect(await thoughts()).toHaveLength(0);
    },
  );

  test.each(["DBPassword", "dbpassword_2026", "AWSSecret"])(
    "remember_fact refuses the secret predicate %s",
    async (predicate) => {
      const { authed, facts } = await account();
      stubRouter(() => []);
      await expect(
        authed.action(api.models.facts.mcpActions.remember, {
          subject: { kind: "person", name: "Dana Reyes" },
          predicate,
          value: { type: "text", value: "marigold" },
          sourceType: "user_stated",
        }),
      ).rejects.toThrow("Credentials and secrets");
      expect(await facts()).toHaveLength(0);
    },
  );

  test("a secretary is not a secret", async () => {
    const { remember, facts } = await account();
    await remember("My secretary is Robin", [
      figure("secretary", 0, { value: rawTextValue("Robin") }),
    ]);
    expect(await facts()).toHaveLength(1);
  });

  test("a predicate that only mentions passwords is stored", async () => {
    const { remember, facts } = await account();
    await remember("My password manager is Lockbox", [
      figure("password_manager", 0, { value: rawTextValue("Lockbox") }),
    ]);
    expect(await facts()).toHaveLength(1);
  });

  test("a derived age is not stored by dropping a year or by the fallback", async () => {
    const { remember, facts, thoughts } = await account();
    await remember(
      "Robin turned forty in 2026",
      [figure("age_2026", 40)],
      ADMIT,
    );
    expect(await facts()).toHaveLength(0);
    expect(await thoughts()).toHaveLength(0);
  });

  test("an ambiguous statement still asks, and stores nothing", async () => {
    const { remember, facts, thoughts } = await account();
    const outcome = await remember(
      "Sam's 2026 rate went up",
      [
        routeItem({ kind: "ask", domains: [], question: "Which Sam?" }),
        figure("income_2025_to_2026", 1),
      ],
      ADMIT,
    );
    expect(outcome.items[0]).toMatchObject({
      kind: "ask",
      disposition: "needs_confirmation",
      question: "Which Sam?",
    });
    expect(await facts()).toHaveLength(0);
    expect(await thoughts()).toHaveLength(0);
    expect(outcome.summary).toBe("2 items need confirmation.");
  });

  test("ending and restoring one year leaves the other alone", async () => {
    const { remember, authed, facts } = await account();
    await remember(...income(2025, 50_000, 8_000));
    const [fact] = await facts();
    await authed.mutation(api.models.facts.mcpActions.retract, {
      factId: fact!._id,
      reason: "Wrong figure",
    });
    await remember(...income(2026, 61_000, 8_000));
    await authed.mutation(api.models.facts.mcpActions.restore, {
      factId: fact!._id,
    });
    expect((await facts()).every((f) => f.status === "current")).toBe(true);
  });

  test("merging profiles keeps equal amounts from different years", async () => {
    const { remember, facts, t, userId } = await account();
    await remember(...income(2025, 50_000, 8_000));
    await remember("Dana R had 2026 costs of $8,000", [
      figure("consulting_costs_2026", 8_000, {
        subject: rawEntity("D Reyes", "person:d-reyes"),
      }),
    ]);
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("entities").collect();
      const idOf = (key: string) => rows.find((e) => e.key === key)!._id;
      await mergeEntitiesModel(ctx, userId, {
        sourceEntityId: idOf("person:d-reyes"),
        targetEntityId: idOf("person:dana-reyes"),
      });
    });
    expect(
      (await facts())
        .filter((f) => f.status === "current")
        .map((f) => f.statement)
        .sort(),
    ).toEqual([
      "Dana Reyes — consulting costs: 8000 USD (2025).",
      "Dana Reyes — consulting costs: 8000 USD (2026).",
      "Dana Reyes — consulting income: 50000 USD (2025).",
    ]);
  });
});
