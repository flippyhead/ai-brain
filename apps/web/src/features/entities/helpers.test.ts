import { describe, expect, test } from "vitest";

import {
  duplicateLabels,
  formatFactValue,
  formatPredicate,
  matchesEntityQuery,
  parseAliasesInput,
  rankMergeCandidates,
} from "./helpers";

describe("entities UI helpers", () => {
  test("flags shared aliases and names within kind, not surnames or partial strings", () => {
    const profiles = [
      {
        id: "1",
        canonicalName: "Julia Allen",
        aliases: ["Julia"],
        kind: "person",
      },
      { id: "2", canonicalName: "JULIA", aliases: [], kind: "person" },
      { id: "3", canonicalName: "Jon Allen", aliases: [], kind: "person" },
      { id: "4", canonicalName: "Julia", aliases: [], kind: "place" },
      { id: "5", canonicalName: "North-Star", aliases: [], kind: "project" },
      { id: "6", canonicalName: "North Star", aliases: [], kind: "project" },
      { id: "7", canonicalName: "Julian", aliases: ["Julian"], kind: "person" },
    ] as const;
    expect([...duplicateLabels(profiles).keys()].sort()).toEqual([
      "1",
      "2",
      "5",
      "6",
    ]);
    const ranked = rankMergeCandidates(profiles[0], profiles);
    expect(
      ranked
        .filter((item) => item.likelyDuplicate)
        .map((item) => item.candidate.id),
    ).toEqual(["2"]);
  });

  test("formats predicates and typed fact values", () => {
    expect(formatPredicate("date_of_birth")).toBe("date of birth");
    expect(formatPredicate("consulting_income", "2026")).toBe(
      "consulting income (2026)",
    );
    expect(formatFactValue({ type: "date", value: "2009-05-12" })).toBe(
      "2009-05-12",
    );
    expect(formatFactValue({ type: "number", value: 182, unit: "lbs" })).toBe(
      "182 lbs",
    );
    expect(formatFactValue({ type: "boolean", value: true })).toBe("Yes");
    expect(
      formatFactValue({
        type: "entity",
        entity: {
          id: "e1",
          key: "person:odin",
          kind: "person",
          name: "Odin Brown",
          aliases: [],
        },
      }),
    ).toBe("Odin Brown");
  });

  test("parses comma and newline separated aliases", () => {
    expect(parseAliasesInput(" Odin, Odin B.\n  O. Brown , ")).toEqual([
      "Odin",
      "Odin B.",
      "O. Brown",
    ]);
  });

  test("filters entities by canonical name, alias, and key", () => {
    const entity = {
      canonicalName: "Jordan Schwartz",
      key: "person:jordan",
      aliases: ["J. Schwartz"],
    };
    expect(matchesEntityQuery(entity, "jordan")).toBe(true);
    expect(matchesEntityQuery(entity, "j. schw")).toBe(true);
    expect(matchesEntityQuery(entity, "person:jor")).toBe(true);
    expect(matchesEntityQuery(entity, "alice")).toBe(false);
  });

  test("ranks likely duplicate merge candidates first and restricts to same kind", () => {
    const target = {
      id: "1",
      kind: "person" as const,
      canonicalName: "Odin Brown",
      aliases: [],
    };
    const candidates = [
      target,
      { id: "2", kind: "person" as const, canonicalName: "Alice", aliases: [] },
      { id: "3", kind: "person" as const, canonicalName: "Odin", aliases: [] },
      {
        id: "4",
        kind: "project" as const,
        canonicalName: "Odin Project",
        aliases: [],
      },
    ];
    const ranked = rankMergeCandidates(target, candidates);
    expect(ranked.map((r) => r.candidate.id)).toEqual(["3", "2"]);
    expect(ranked[0]?.likelyDuplicate).toBe(true);
    expect(ranked[1]?.likelyDuplicate).toBe(false);
  });
});
