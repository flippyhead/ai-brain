/**
 * Starter predicate vocabulary for structured facts, grouped by subject kind.
 *
 * Guidance only — custom predicates remain allowed and are flagged with
 * `newPredicate: true` in the `remember` router's receipt. Showing this starter
 * catalog alongside predicates already in use in the account prevents synonym
 * sprawl (`workplace` vs `employer`, `city` vs `home_city`) without locking
 * the schema.
 */

import type { EntityKind } from "../facts/model";

export type CatalogValueType =
  | "text"
  | "date"
  | "datetime"
  | "number"
  | "boolean"
  | "entity";

export type CatalogKind = Exclude<EntityKind, "other">;

export type CatalogPredicate = {
  predicate: string;
  subjectKind: CatalogKind;
  valueType: CatalogValueType;
  cardinality: "single" | "multiple";
  defaultDomain: string;
  objectKinds?: readonly EntityKind[];
  example: string;
};

const entry = (
  subjectKind: CatalogKind,
  predicate: string,
  valueType: CatalogValueType,
  cardinality: "single" | "multiple",
  defaultDomain: string,
  example: string,
  objectKinds?: readonly EntityKind[],
): CatalogPredicate => ({
  predicate,
  subjectKind,
  valueType,
  cardinality,
  defaultDomain,
  ...(objectKinds ? { objectKinds } : {}),
  example,
});

export const PREDICATE_CATALOG: readonly CatalogPredicate[] = Object.freeze([
  // Person
  entry("person", "preferred_name", "text", "single", "personal", "name used daily"),
  entry("person", "date_of_birth", "date", "single", "personal", "YYYY-MM-DD"),
  entry("person", "home_city", "text", "single", "personal", "Friday Harbor, WA"),
  entry("person", "home_address", "text", "single", "personal", "street address"),
  entry("person", "email", "text", "multiple", "personal", "name@example.com"),
  entry("person", "mobile_phone", "text", "multiple", "personal", "+1-555-0100"),
  entry("person", "spouse", "entity", "single", "family", "named person", ["person"]),
  entry("person", "partner", "entity", "single", "family", "named person", ["person"]),
  entry("person", "child", "entity", "multiple", "family", "named person", ["person"]),
  entry("person", "parent", "entity", "multiple", "family", "named person", ["person"]),
  entry("person", "sibling", "entity", "multiple", "family", "named person", ["person"]),
  entry("person", "emergency_contact", "entity", "multiple", "family", "named person", ["person"]),
  entry("person", "employer", "entity", "single", "work", "organization", ["organization"]),
  entry("person", "role", "text", "single", "work", "founder, CTO, advisor"),
  entry("person", "school", "entity", "single", "family", "organization", ["organization"]),
  entry("person", "primary_care_provider", "entity", "single", "health", "person or clinic", ["person", "organization"]),
  entry("person", "allergy", "text", "multiple", "health", "penicillin"),
  entry("person", "medication", "text", "multiple", "health", "medication name"),
  entry("person", "communication_preference", "text", "multiple", "preferences", "concise, direct answers"),
  entry("person", "dietary_preference", "text", "multiple", "preferences", "vegetarian"),
  entry("person", "wedding_anniversary", "date", "single", "family", "YYYY-MM-DD"),

  // Organization
  entry("organization", "entity_type", "text", "single", "work", "LLC, corporation, nonprofit, fund"),
  entry("organization", "industry", "text", "single", "work", "software, aviation, healthcare"),
  entry("organization", "website", "text", "single", "work", "https://example.com"),
  entry("organization", "headquarters", "text", "single", "work", "city and state/country"),
  entry("organization", "contact_person", "entity", "multiple", "work", "named person", ["person"]),
  entry("organization", "advisor", "entity", "multiple", "finance", "person or firm", ["person", "organization"]),
  entry("organization", "custodian", "entity", "single", "finance", "organization", ["organization"]),
  entry("organization", "investment_stage", "text", "single", "investing", "angel, seed, Series A"),

  // Project
  entry("project", "status", "text", "single", "projects", "active, paused, shipped"),
  entry("project", "repository", "text", "single", "projects", "owner/repo"),
  entry("project", "hosting", "text", "single", "projects", "Vercel + Convex"),
  entry("project", "primary_stack", "text", "single", "projects", "Next.js, Convex, TypeScript"),
  entry("project", "owner", "entity", "single", "projects", "named person", ["person"]),
  entry("project", "domain_name", "text", "single", "projects", "example.com"),
  entry("project", "target_date", "date", "single", "projects", "YYYY-MM-DD"),

  // Place
  entry("place", "address", "text", "single", "personal", "street address"),
  entry("place", "city", "text", "single", "personal", "Friday Harbor, WA"),
  entry("place", "timezone", "text", "single", "personal", "America/Los_Angeles"),
  entry("place", "property_manager", "entity", "single", "personal", "person or firm", ["person", "organization"]),
]);

const CATALOG_BY_KEY = new Map(
  PREDICATE_CATALOG.map((item) => [`${item.subjectKind}:${item.predicate}`, item]),
);

export function listCatalogPredicates(
  kind?: EntityKind,
): readonly CatalogPredicate[] {
  if (!kind) return PREDICATE_CATALOG;
  if (kind === "other") return [];
  return PREDICATE_CATALOG.filter((item) => item.subjectKind === kind);
}

export function catalogPredicate(
  kind: string,
  predicate: string,
): CatalogPredicate | null {
  return CATALOG_BY_KEY.get(`${kind}:${predicate}`) ?? null;
}
