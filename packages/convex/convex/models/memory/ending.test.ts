import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import schema from "../../schema";
import { modules } from "../../test.setup";
import {
  rawEntity,
  rawTextValue,
  routeItem,
  stubRouter,
  type RawRouteItem,
  type RouterRequest,
} from "./remember.harness";
import {
  buildRememberSummary,
  verifyMemoryRoute,
  type MemoryRouterContext,
  type RouterFact,
} from "./router";

const ISSUER = "https://mcp.example.test";

function fact(
  id: string,
  statement: string,
  siblings: RouterFact["siblings"] = [],
): RouterFact {
  return {
    id,
    statement,
    subjectEntityId: "ent-dana",
    subjectKind: "person",
    predicate: "hobby",
    domains: [],
    siblings,
  };
}

const CHESS = { id: "f-chess", statement: "Dana Reyes — hobby: chess." };
const TENNIS = { id: "f-tennis", statement: "Dana Reyes — hobby: tennis." };
const HOBBIES = [
  fact(CHESS.id, CHESS.statement, [TENNIS]),
  fact(TENNIS.id, TENNIS.statement, [CHESS]),
];
const JOB = fact("f-job", "Dana Reyes — employer: Acme.");

function verify(
  content: string,
  items: RawRouteItem[],
  overrides: Partial<MemoryRouterContext> = {},
) {
  const steps = verifyMemoryRoute(
    { items },
    {
      content,
      sourceType: "user_stated",
      now: Date.UTC(2026, 11, 9, 12),
      allowedDomains: ["family", "work"],
      entities: [],
      facts: [JOB, ...HOBBIES],
      thoughts: [],
      predicates: [],
      ...overrides,
    },
  );
  return steps!.map((step) =>
    step.status === "apply" ? step.plan : step.outcome,
  );
}

const ending = (citedId: string | null, endQuote: string, extra = {}) =>
  routeItem({ kind: "end", domains: [], citedId, endQuote, ...extra });

describe("router checks on ending a fact", () => {
  test("accepts a named fact with the note's own words", () => {
    expect(
      verify("I no longer work at Acme as of December 1.", [
        ending("f-job", "I no longer work at Acme", {
          validTo: "2026-12-01",
          changeReason: "Left the company",
        }),
      ]),
    ).toEqual([
      {
        kind: "end",
        factId: "f-job",
        reason: "Left the company",
        endsOn: "2026-12-01",
      },
    ]);
  });

  test("a retraction never carries an end date", () => {
    expect(
      verify("That's wrong, I never worked at Acme.", [
        routeItem({
          kind: "retract",
          citedId: "f-job",
          endQuote: "I never worked at Acme",
          validTo: "2026-12-01",
        }),
      ]),
    ).toEqual([
      { kind: "retract", factId: "f-job", reason: "I never worked at Acme" },
    ]);
  });

  test.each([
    ["an id that was never shown", "f-unknown"],
    ["no id", null],
  ])("changes nothing given %s", (_label, id) => {
    expect(
      verify("I no longer work at Acme.", [
        ending(id, "I no longer work at Acme"),
      ])[0],
    ).toMatchObject({
      disposition: "needs_confirmation",
      rule: "unknown_citation",
    });
  });

  test("a fact beyond the ones the model was shown does not count", () => {
    const shown = Array.from({ length: 30 }, (_, i) =>
      fact(`f-${i}`, `Dana Reyes — hobby: h${i}.`),
    );
    expect(
      verify(
        "I no longer work at Acme.",
        [ending("f-job", "I no longer work at Acme")],
        { facts: [...shown, JOB] },
      )[0],
    ).toMatchObject({ rule: "unknown_citation" });
  });

  test("a thought cannot be ended as a fact", () => {
    expect(
      verify("I stopped the plan.", [ending("t-1", "I stopped the plan")], {
        thoughts: [
          {
            id: "t-1",
            content: "Plan",
            type: "idea",
            summary: "Plan",
            topics: [],
            domains: [],
            createdAt: 0,
          },
        ],
      })[0],
    ).toMatchObject({ rule: "unknown_citation" });
  });

  test("words the note does not contain are not a reason to end anything", () => {
    expect(
      verify("I had lunch near Acme.", [
        ending("f-job", "I no longer work at Acme"),
      ])[0],
    ).toMatchObject({
      disposition: "needs_confirmation",
      rule: "unclear_ending",
    });
  });

  test("leaving a value out does not end it", () => {
    const running = fact("f-run", "Dana Reyes — hobby: running.");
    expect(
      verify(
        "I play chess and tennis.",
        [ending("f-run", "I play chess and tennis")],
        { facts: [running] },
      )[0],
    ).toMatchObject({
      disposition: "needs_confirmation",
      rule: "unclear_ending",
    });
  });

  test("asks which one when the note does not say", () => {
    const [outcome] = verify("I quit my hobby.", [
      ending(CHESS.id, "I quit my hobby"),
    ]);
    expect(outcome).toMatchObject({
      disposition: "needs_confirmation",
      rule: "unclear_ending",
    });
    expect((outcome as { question: string }).question).toContain("chess");
    expect((outcome as { question: string }).question).toContain("tennis");
  });

  test.each(["I quit my hobby.", "After all, I quit my hobby."])(
    "citing every value does not settle which one was meant: %s",
    (note) => {
      const steps = verify(note, [
        ending(CHESS.id, note),
        ending(TENNIS.id, note),
      ]);
      expect(steps).toHaveLength(2);
      for (const step of steps) {
        expect(step).toMatchObject({
          disposition: "needs_confirmation",
          rule: "unclear_ending",
        });
      }
    },
  );

  test("ends several named values without a word like all", () => {
    const note = "I quit chess and tennis.";
    expect(
      verify(note, [ending(CHESS.id, note), ending(TENNIS.id, note)]).map(
        (step) => step.kind,
      ),
    ).toEqual(["end", "end"]);
  });

  test("ends the one named, or all of them when all are cited", () => {
    expect(
      verify("I stopped playing chess.", [
        ending(CHESS.id, "I stopped playing chess"),
      ])[0],
    ).toMatchObject({ kind: "end", factId: CHESS.id });
    expect(
      verify("I gave up all my hobbies.", [
        ending(CHESS.id, "I gave up all my hobbies"),
        ending(TENNIS.id, "I gave up all my hobbies"),
      ]).map((step) => step.kind),
    ).toEqual(["end", "end"]);
  });

  test("the assistant's own commitment cannot end the user's fact", () => {
    expect(
      verify(
        "I will no longer list Acme.",
        [ending("f-job", "I will no longer list Acme")],
        { sourceType: "assistant_commitment" },
      )[0],
    ).toMatchObject({ disposition: "needs_confirmation" });
  });

  test("a date that is not real asks instead of being dropped", () => {
    expect(
      verify("I left Acme on Feb 30.", [
        ending("f-job", "I left Acme on Feb 30", { validTo: "2026-02-30" }),
      ])[0],
    ).toMatchObject({ disposition: "needs_confirmation" });
  });

  test.each(["I no longer work at Acme.", "I left Acme last week."])(
    "keeps no date the user did not give: %s",
    (note) => {
      expect(
        verify(note, [
          ending("f-job", note, {
            validTo: "2026-12-09",
            changeReason: "Left",
          }),
        ]),
      ).toEqual([{ kind: "end", factId: "f-job", reason: note }]);
    },
  );

  test.each([
    ["I will leave Acme soon.", null],
    ["I left Acme, effective next month.", "2027-01-31"],
  ])("asks for the day instead of ending early: %s", (note, validTo) => {
    expect(verify(note, [ending("f-job", note, { validTo })])[0]).toMatchObject(
      {
        disposition: "needs_confirmation",
        question: expect.stringContaining("last day"),
      },
    );
  });

  test.each([
    ["I quit Acme today.", true],
    ["My job at Acme ends today.", undefined],
    ["Today is my last day at Acme.", undefined],
  ])("knows whether something is already over today: %s", (note, over) => {
    const [plan] = verify(note, [
      ending("f-job", note, { validTo: "2026-12-09" }),
    ]);
    expect(plan).toMatchObject({ kind: "end", endsOn: "2026-12-09" });
    expect((plan as { alreadyOver?: true }).alreadyOver).toBe(over);
  });

  test("a replacement in the same note retires the old value by itself", () => {
    const entities: MemoryRouterContext["entities"] = [
      {
        id: "ent-dana",
        key: "person:dana",
        kind: "person",
        name: "Dana Reyes",
        aliases: [],
        isMe: true,
      },
    ];
    const newJob = routeItem({
      domains: ["work"],
      subject: rawEntity("Dana Reyes", "person:dana"),
      predicate: "employer",
      value: rawTextValue("Globex"),
      cardinality: "single",
      changeKind: "changed",
    });
    const facts = [{ ...JOB, predicate: "employer" }];
    const note = "I left Acme for Globex. I never worked at Acme.";
    const left = ending("f-job", "I left Acme");
    expect(verify(note, [newJob, left], { entities, facts })).toMatchObject([
      { kind: "fact", changeKind: "changed" },
    ]);
    const never = routeItem({
      kind: "retract",
      citedId: "f-job",
      endQuote: "I never worked at Acme",
    });
    expect(verify(note, [never, newJob], { entities, facts })).toMatchObject([
      { kind: "fact", changeKind: "corrected" },
    ]);
    // Among several allowed values, the new one replaces nothing.
    expect(
      verify(note, [{ ...newJob, cardinality: "multiple" }, left], {
        entities,
        facts,
      }).map((step) => step.kind),
    ).toEqual(["fact", "end"]);
  });

  test("swapping one of several values leaves the ones not mentioned", () => {
    const pottery = routeItem({
      subject: rawEntity("Dana Reyes", "person:dana"),
      predicate: "hobby",
      value: rawTextValue("pottery"),
      cardinality: "single",
    });
    expect(
      verify(
        "I dropped chess and took up pottery.",
        [ending(CHESS.id, "I dropped chess"), pottery],
        {
          entities: [
            {
              id: "ent-dana",
              key: "person:dana",
              kind: "person",
              name: "Dana Reyes",
              aliases: [],
            },
          ],
        },
      ),
    ).toMatchObject([
      { kind: "end", factId: CHESS.id },
      { kind: "fact", cardinality: "multiple" },
    ]);
  });

  test("the summary says what happened", () => {
    const item = { kind: "fact" as const, domains: [], links: [] };
    expect(
      buildRememberSummary([
        { ...item, disposition: "stored" },
        { ...item, disposition: "ended" },
        { ...item, disposition: "end_scheduled" },
        { ...item, disposition: "retracted" },
      ]),
    ).toBe(
      "Saved 1 fact; marked 1 fact as ended; set an end date on 1 fact; retracted 1 fact as wrong.",
    );
  });
});

describe("ending a fact through remember", () => {
  const env = { ...process.env };

  beforeEach(() => {
    process.env.MCP_JWT_ISSUER = ISSUER;
  });

  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function setup(
    route: (request: RouterRequest) => RawRouteItem[],
    topicOf?: (text: string) => number | undefined,
  ) {
    const requests = stubRouter(route, topicOf);
    const t = convexTest(schema, modules);
    const newAccount = async () => {
      const userId = await t.run((ctx) => ctx.db.insert("users", {}));
      return t.withIdentity({ issuer: ISSUER, subject: userId });
    };
    const mcp = await newAccount();
    const as = (client: typeof mcp) => ({
      store: async (
        predicate: string,
        value: string,
        cardinality: "single" | "multiple" = "single",
      ): Promise<Id<"facts">> =>
        (
          await client.action(api.models.facts.mcpActions.remember, {
            subject: { kind: "person", name: "Dana Reyes" },
            predicate,
            value: { type: "text", value },
            sourceType: "user_stated",
            cardinality,
          })
        ).factId,
      say: (content: string) =>
        client.action(api.models.memory.mcpActions.remember, {
          content,
          sourceType: "user_stated",
        }),
      recall: async (query: string, includeHistorical = false) =>
        (
          await client.query(api.models.facts.mcpQueries.search, {
            query,
            includeHistorical,
          })
        ).map((row) => row.id),
    });
    return { t, mcp, requests, as, newAccount, ...as(mcp) };
  }

  test("finds the fact by meaning, ends it, and can be undone", async () => {
    // "I quit my job" shares no word with "employer: Acme".
    const { mcp, requests, store, say, recall } = await setup(
      (request) => [
        ending(
          request.existingFacts.find((f) => f.statement.includes("Acme"))?.id ??
            null,
          "I quit my job",
          { changeReason: "Quit" },
        ),
      ],
      (text) => (/job|employer/.test(text) ? 1 : undefined),
    );
    const factId = await store("employer", "Acme");
    const outcome = await say("I quit my job.");
    expect(requests[0]!.existingFacts.map((f) => f.id)).toEqual([factId]);
    expect(outcome.summary).toBe("Marked 1 fact as ended.");
    expect(outcome.items[0]).toMatchObject({
      disposition: "ended",
      citation: `fact:${factId}`,
      statement: "Dana Reyes — employer: Acme.",
    });
    expect(await recall("Dana employer")).toEqual([]);
    expect(await recall("Dana employer", true)).toEqual([factId]);
    await mcp.mutation(api.models.facts.mcpActions.restore, { factId });
    expect(await recall("Dana employer")).toEqual([factId]);
  });

  test("a future date in plain words keeps the fact until then", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 5, 1, 12) });
    const { store, say, recall } = await setup((request) => [
      ending(request.existingFacts[0]!.id, "lease ends June 30", {
        validTo: "2026-06-30",
      }),
    ]);
    const factId = await store("lease", "12 Elm Street");
    const outcome = await say("Dana Reyes's lease ends June 30.");
    expect(outcome.items[0]).toMatchObject({
      disposition: "end_scheduled",
      endsOn: "2026-06-30",
    });
    expect(await recall("Dana lease")).toEqual([factId]);
    vi.setSystemTime(Date.UTC(2026, 6, 1, 1));
    expect(await recall("Dana lease")).toEqual([]);
  });

  test("something that stopped today leaves recall at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 5, 1, 12) });
    const { store, say, recall } = await setup((request) => [
      ending(request.existingFacts[0]!.id, "quit Acme today", {
        validTo: "2026-06-01",
      }),
    ]);
    await store("employer", "Acme");
    const outcome = await say("Dana Reyes quit Acme today.");
    expect(outcome.items[0]).toMatchObject({
      disposition: "ended",
      endsOn: "2026-06-01",
    });
    expect(await recall("Dana employer")).toEqual([]);
  });

  test("retracting in plain words hides the fact from history", async () => {
    const { store, say, recall } = await setup((request) => [
      routeItem({
        kind: "retract",
        citedId: request.existingFacts[0]!.id,
        endQuote: "was never allergic to walnuts",
      }),
    ]);
    await store("allergy", "walnuts");
    const outcome = await say("Dana Reyes was never allergic to walnuts.");
    expect(outcome.summary).toBe("Retracted 1 fact as wrong.");
    expect(await recall("Dana allergy", true)).toEqual([]);
  });

  test("asks about a value the model was not shown", async () => {
    // Twelve hobbies: more than are offered per person, so some are unseen.
    const { t, store, say } = await setup((request) => [
      ending(request.existingFacts[0]!.id, "stopped a hobby"),
    ]);
    for (let i = 0; i < 12; i++) await store("hobby", `craft${i}`, "multiple");
    const outcome = await say("Dana Reyes stopped a hobby.");
    expect(outcome.items[0]).toMatchObject({
      disposition: "needs_confirmation",
      rule: "unclear_ending",
    });
    expect(outcome.items[0]!.question).toContain("craft11");
    const facts = await t.run((ctx) => ctx.db.query("facts").collect());
    expect(facts.every((row) => row.status === "current")).toBe(true);
  });

  test("another account's fact id is refused even if the model returns it", async () => {
    let target: string | null = null;
    const { t, as, newAccount, store, requests } = await setup(() => [
      ending(target, "no longer works at Acme"),
    ]);
    target = await store("employer", "Acme");
    const other = as(await newAccount());
    const outcome = await other.say("Dana Reyes no longer works at Acme.");
    expect(requests[0]!.existingFacts).toEqual([]);
    expect(outcome.items[0]).toMatchObject({ rule: "unknown_citation" });
    const row = await t.run((ctx) => ctx.db.get(target as Id<"facts">));
    expect(row!.status).toBe("current");
  });
});
