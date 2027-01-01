/**
 * Pure deterministic write rules shared across the unified `remember` router
 * and the underlying fact/thought write paths.
 *
 * No I/O, no clock read (callers pass `now`), no model calls. Every violation
 * carries a plain sentence safe to return directly to the caller without
 * echoing offending secret values.
 */

import { MAX_MEMORY_DOMAINS, normalizeDomainSlug } from "./domains";

/** Text fact values longer than this belong in a narrative thought. */
export const MAX_FACT_TEXT_VALUE_CHARS = 200;

export type MemoryRuleCode =
  | "credential"
  | "predicate_year"
  | "long_text_value"
  | "relationship_needs_entity"
  | "unknown_domain"
  | "too_many_domains"
  | "unknown_citation"
  | "me_not_set"
  | "unclear_ending";

export type MemoryRuleViolation = {
  rule: MemoryRuleCode;
  /** One plain sentence safe to show to a caller. */
  message: string;
};

export class MemoryRuleError extends Error {
  readonly rule: MemoryRuleCode;

  constructor(violation: MemoryRuleViolation) {
    super(violation.message);
    this.name = "MemoryRuleError";
    this.rule = violation.rule;
  }
}

// ---------------------------------------------------------------------------
// Credentials & secrets
// ---------------------------------------------------------------------------

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  // "password: hunter2", "passcode = 1234". "Password is" counts only when
  // what follows contains a digit or symbol in one word so prose like
  // "the password is in 1Password" passes cleanly.
  /\b(?:password|passwd|passcode|passphrase)\s*[:=]\s*\S{4,}/i,
  /\b(?:password|passwd|passcode|passphrase)\s+is\s+(?=\S*[\d!@#$%^&*])\S{4,}/i,
  // "PIN: 4321", "pin is 482913", "pin code 1234"
  /\bpin(?:\s+code)?\s*(?:[:=]|\bis\b)?\s*\d{4,8}\b/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // Common provider token shapes.
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bpa-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  // "api key: ...", "secret: ...", "token: ..." followed by a long opaque value.
  /\b(?:api[\s_-]?key|secret|access[\s_-]?token|refresh[\s_-]?token|bearer)\s*[:=]?\s*[A-Za-z0-9_\-./+]{20,}/i,
];

/** Whether `text` appears to contain a password, private key, or provider secret. */
export function findCredential(text: string): boolean {
  if (!text) return false;
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));
}

const CREDENTIAL_MESSAGE =
  "This contains a password, key, or other secret, which is never stored as a memory";

export type MemoryTextChecks = { credentials?: boolean };

export function checkMemoryText(
  text: string,
  checks: MemoryTextChecks = {},
): MemoryRuleViolation | null {
  if ((checks.credentials ?? true) && findCredential(text)) {
    return { rule: "credential", message: CREDENTIAL_MESSAGE };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

/**
 * Relationship predicates whose value must be a structured entity reference,
 * never a name typed as plain text.
 */
export const RELATIONSHIP_PREDICATES: ReadonlySet<string> = new Set([
  "parent",
  "mother",
  "father",
  "child",
  "son",
  "daughter",
  "spouse",
  "partner",
  "husband",
  "wife",
  "sibling",
  "brother",
  "sister",
  "guardian",
  "emergency_contact",
]);

const PREDICATE_YEAR = /(?<!\d)(?:19|20)\d{2}(?!\d)/;

/** Whether a predicate carries a four-digit year (1900-2099). */
export function predicateHasYear(predicate: string): boolean {
  return PREDICATE_YEAR.test(predicate);
}

/**
 * Moves a year out of a predicate: `income_2026` is the 2026 value of `income`.
 * The year becomes the fact's `period`, which keeps one year's value from
 * replacing another's. A predicate with no year, several, or nothing usable
 * left without it is returned as it came.
 */
export function splitPredicateYear(raw: string): {
  predicate: string;
  period?: string;
} {
  const predicate = raw.trim().toLocaleLowerCase("en-US");
  const period = PREDICATE_YEAR.exec(predicate)?.[0];
  if (period === undefined) return { predicate };
  const base = predicate
    .replace(PREDICATE_YEAR, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  return /^[a-z][a-z0-9_]+$/.test(base) && !predicateHasYear(base)
    ? { predicate: base, period }
    : { predicate };
}

export type FactRuleValue =
  | { type: "text"; value: string }
  | { type: "date"; value: string }
  | { type: "datetime"; value: number }
  | { type: "number"; value: number; unit?: string }
  | { type: "boolean"; value: boolean }
  | { type: "entity" };

/**
 * Checks every deterministic rule a structured fact must satisfy.
 * `predicate` should already be normalized (lowercase snake_case).
 */
export function checkFactRules(
  fact: {
    predicate: string;
    value: FactRuleValue;
    statementParts?: readonly string[];
  },
  checks: MemoryTextChecks = {},
): MemoryRuleViolation | null {
  const textParts: string[] = [];
  if (fact.value.type === "text") textParts.push(fact.value.value);
  if (fact.value.type === "number" && fact.value.unit) {
    textParts.push(fact.value.unit);
  }
  for (const part of fact.statementParts ?? []) textParts.push(part);
  for (const text of textParts) {
    const violation = checkMemoryText(text, checks);
    if (violation) return violation;
  }

  if (predicateHasYear(fact.predicate)) {
    return {
      rule: "predicate_year",
      message:
        "A predicate can name one year, as in income_2026, and must still name an attribute without it",
    };
  }
  if (
    fact.value.type === "text" &&
    Array.from(fact.value.value.trim()).length > MAX_FACT_TEXT_VALUE_CHARS
  ) {
    return {
      rule: "long_text_value",
      message: `A text fact value must be at most ${MAX_FACT_TEXT_VALUE_CHARS} characters. Store a longer statement as a thought`,
    };
  }
  if (RELATIONSHIP_PREDICATES.has(fact.predicate) && fact.value.type !== "entity") {
    return {
      rule: "relationship_needs_entity",
      message:
        "A relationship must name a person as an entity value, not as text",
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Thoughts
// ---------------------------------------------------------------------------

export function checkThoughtRules(
  thought: {
    content: string;
    metadata?: {
      topics?: readonly string[];
      people?: readonly string[];
      actionItems?: readonly string[];
      summary?: string;
    };
  },
  checks: MemoryTextChecks = {},
): MemoryRuleViolation | null {
  const parts = [
    thought.content,
    thought.metadata?.summary ?? "",
    ...(thought.metadata?.topics ?? []),
    ...(thought.metadata?.people ?? []),
    ...(thought.metadata?.actionItems ?? []),
  ];
  for (const part of parts) {
    const violation = checkMemoryText(part, checks);
    if (violation) return violation;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

/**
 * Validates and normalizes 0-2 domains against the account's active domain
 * list. Duplicates collapse cleanly without error.
 */
export function checkMemoryDomains(
  domains: readonly unknown[] | undefined,
  allowedDomains: readonly string[],
):
  | { ok: true; domains: string[] }
  | { ok: false; violation: MemoryRuleViolation } {
  if (!domains || domains.length === 0) {
    return { ok: true, domains: [] };
  }
  const allowed = new Set(allowedDomains);
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of domains) {
    if (typeof raw !== "string") {
      return {
        ok: false,
        violation: {
          rule: "unknown_domain",
          message: `Domains must come from this account's active list: ${allowedDomains.join(", ")}`,
        },
      };
    }
    let slug: string;
    try {
      slug = normalizeDomainSlug(raw);
    } catch {
      return {
        ok: false,
        violation: {
          rule: "unknown_domain",
          message: `Domains must come from this account's active list: ${allowedDomains.join(", ")}`,
        },
      };
    }
    if (!allowed.has(slug)) {
      return {
        ok: false,
        violation: {
          rule: "unknown_domain",
          message: `Domain "${slug}" is not in this account's active list: ${allowedDomains.join(", ")}`,
        },
      };
    }
    if (!seen.has(slug)) {
      seen.add(slug);
      normalized.push(slug);
    }
  }
  if (normalized.length > MAX_MEMORY_DOMAINS) {
    return {
      ok: false,
      violation: {
        rule: "too_many_domains",
        message: `A memory can have at most ${MAX_MEMORY_DOMAINS} domains`,
      },
    };
  }
  return { ok: true, domains: normalized };
}

/** Deduplicated, validated domains or throws `MemoryRuleError`. */
export function assertMemoryDomains(
  domains: readonly unknown[] | undefined,
  allowedDomains: readonly string[],
): string[] | undefined {
  if (domains === undefined) return undefined;
  const result = checkMemoryDomains(domains, allowedDomains);
  if (!result.ok) throw new MemoryRuleError(result.violation);
  return result.domains.length > 0 ? result.domains : undefined;
}

// ---------------------------------------------------------------------------
// Review dates (`reviewAt` / `dueLast`)
// ---------------------------------------------------------------------------

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parses a review date (`YYYY-MM-DD` as UTC start-of-day, or epoch ms) and
 * returns it only when strictly in the future relative to `now`. Past or
 * invalid values return `null` (dropped silently rather than failing a write).
 */
export function futureReviewAt(value: unknown, now: number): number | null {
  let at: number | null = null;
  if (typeof value === "number" && Number.isFinite(value)) {
    at = value;
  } else if (typeof value === "string") {
    const match = ISO_DAY.exec(value.trim());
    if (match) {
      const [, y, m, d] = match;
      const parsed = Date.UTC(Number(y), Number(m) - 1, Number(d));
      const check = new Date(parsed);
      if (
        check.getUTCFullYear() === Number(y) &&
        check.getUTCMonth() === Number(m) - 1 &&
        check.getUTCDate() === Number(d)
      ) {
        at = parsed;
      }
    }
  }
  if (at === null || at <= now) return null;
  return at;
}

/** Whether a memory's review date has passed (soft nudge, never hides the memory). */
export function isReviewDue(
  reviewAt: number | undefined,
  now: number,
): boolean {
  return reviewAt !== undefined && reviewAt <= now;
}

/**
 * Stable partition that keeps current non-due memories ahead of memories whose
 * `reviewAt` date has passed (`dueLast`), preserving relative relevance order
 * inside each partition.
 */
export function sortDueLast<T>(
  items: readonly T[],
  reviewAtOf: (item: T) => number | undefined,
  now: number,
): T[] {
  const fresh: T[] = [];
  const due: T[] = [];
  for (const item of items) {
    if (isReviewDue(reviewAtOf(item), now)) {
      due.push(item);
    } else {
      fresh.push(item);
    }
  }
  return [...fresh, ...due];
}
