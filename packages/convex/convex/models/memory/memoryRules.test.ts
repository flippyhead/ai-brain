import { describe, expect, test } from "vitest";

import {
  DEFAULT_MEMORY_DOMAINS,
  matchesDomainFilter,
  normalizeAccountDomains,
  normalizeDomainSlug,
} from "./domains";
import {
  checkFactRules,
  checkMemoryDomains,
  checkThoughtRules,
  findCredential,
  futureReviewAt,
  isReviewDue,
  MAX_FACT_TEXT_VALUE_CHARS,
  predicateHasYear,
  sortDueLast,
  splitPredicateYear,
} from "./memoryRules";

describe("domains", () => {
  test("normalizes valid domain slugs and rejects invalid ones", () => {
    expect(normalizeDomainSlug("  Aviation / Flying ")).toBe("aviation_flying");
    expect(normalizeDomainSlug("COPA-Board")).toBe("copa-board");
    expect(() => normalizeDomainSlug("a")).toThrow();
    expect(() => normalizeDomainSlug("123bad")).toThrow();
    expect(() => normalizeDomainSlug("bad!slug")).toThrow();
  });

  test("deduplicates account domains while rejecting empty lists", () => {
    expect(normalizeAccountDomains(["Work", "work", "Aviation"])).toEqual([
      "work",
      "aviation",
    ]);
    expect(() => normalizeAccountDomains([])).toThrow();
  });

  test("matches domain filters cleanly", () => {
    expect(matchesDomainFilter(["work"], undefined)).toBe(true);
    expect(matchesDomainFilter(undefined, undefined)).toBe(true);
    expect(matchesDomainFilter(undefined, ["work"])).toBe(false);
    expect(matchesDomainFilter(["work", "projects"], ["projects"])).toBe(true);
    expect(matchesDomainFilter(["family"], ["work", "projects"])).toBe(false);
  });
});

describe("memoryRules", () => {
  test("detects credentials without false-positiving on safe prose", () => {
    expect(findCredential("My password: hunter2xyz")).toBe(true);
    expect(findCredential("pin is 4829")).toBe(true);
    expect(findCredential("key sk-1234567890abcdefghij12345")).toBe(true);
    expect(findCredential("token pa-1234567890abcdefghij12345")).toBe(true);
    expect(findCredential("-----BEGIN RSA PRIVATE KEY-----")).toBe(true);
    expect(findCredential("The password is stored in 1Password")).toBe(false);
    expect(findCredential("We discussed API key rotation at standup")).toBe(
      false,
    );
  });

  test("enforces fact rules: year-baked predicates, text length cap, relationship entity values", () => {
    expect(predicateHasYear("income_2026")).toBe(true);
    expect(predicateHasYear("home_city")).toBe(false);

    expect(
      checkFactRules({
        predicate: "salary_2026",
        value: { type: "number", value: 150000 },
      }),
    ).toMatchObject({ rule: "predicate_year" });

    expect(
      checkFactRules({
        predicate: "notes",
        value: { type: "text", value: "a".repeat(MAX_FACT_TEXT_VALUE_CHARS + 1) },
      }),
    ).toMatchObject({ rule: "long_text_value" });

    expect(
      checkFactRules({
        predicate: "spouse",
        value: { type: "text", value: "Alex" },
      }),
    ).toMatchObject({ rule: "relationship_needs_entity" });

    expect(
      checkFactRules({
        predicate: "spouse",
        value: { type: "entity" },
      }),
    ).toBeNull();
  });

  test.each([
    ["income_2026", "income", "2026"],
    ["2026_income", "income", "2026"],
    ["Revenue_2026_Q1", "revenue_q1", "2026"],
    ["income2026", "income", "2026"],
    ["home_city", "home_city", undefined],
    ["form_1099_total", "form_1099_total", undefined],
    ["income_2025_2026", "income_2025_2026", undefined],
    ["y2026", "y2026", undefined],
  ])("moves one year out of %s", (raw, predicate, period) => {
    expect(splitPredicateYear(raw)).toEqual(
      period ? { predicate, period } : { predicate },
    );
  });

  test("enforces thought credential rule", () => {
    expect(
      checkThoughtRules({ content: "API key: sk-abcdefghijklmnopqrstuvwx" }),
    ).toMatchObject({ rule: "credential" });
    expect(
      checkThoughtRules({ content: "Decided to keep Convex for AI Brain." }),
    ).toBeNull();
  });

  test("validates domains against the account's active list (not hardcoded)", () => {
    const customAllowed = [...DEFAULT_MEMORY_DOMAINS, "aviation"];
    expect(checkMemoryDomains(["aviation", "work"], customAllowed)).toEqual({
      ok: true,
      domains: ["aviation", "work"],
    });
    expect(checkMemoryDomains(["aviation", "aviation"], customAllowed)).toEqual(
      {
        ok: true,
        domains: ["aviation"],
      },
    );
    expect(checkMemoryDomains(["sailing"], customAllowed)).toMatchObject({
      ok: false,
      violation: { rule: "unknown_domain" },
    });
    expect(
      checkMemoryDomains(["work", "projects", "finance"], customAllowed),
    ).toMatchObject({
      ok: false,
      violation: { rule: "too_many_domains" },
    });
  });

  test("handles futureReviewAt and dueLast ordering cleanly", () => {
    const now = Date.UTC(2026, 11, 9, 12);
    expect(futureReviewAt("2026-12-31", now)).toBe(Date.UTC(2026, 11, 31));
    expect(futureReviewAt("2026-12-01", now)).toBeNull();
    expect(futureReviewAt("not-a-date", now)).toBeNull();

    expect(isReviewDue(Date.UTC(2026, 11, 1), now)).toBe(true);
    expect(isReviewDue(Date.UTC(2026, 11, 31), now)).toBe(false);
    expect(isReviewDue(undefined, now)).toBe(false);

    const items = [
      { id: "due-1", reviewAt: Date.UTC(2026, 10, 1) },
      { id: "fresh-1", reviewAt: Date.UTC(2027, 0, 1) },
      { id: "no-review", reviewAt: undefined },
      { id: "due-2", reviewAt: Date.UTC(2026, 11, 9) },
    ];
    expect(
      sortDueLast(items, (item) => item.reviewAt, now).map((i) => i.id),
    ).toEqual(["fresh-1", "no-review", "due-1", "due-2"]);
  });
});
