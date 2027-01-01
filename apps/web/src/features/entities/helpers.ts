import { normalizeEntityText } from "@repo/db/convex/models/facts/entityMatch";

export type EntityKind =
  "person" | "organization" | "project" | "place" | "other";

export interface DirectoryEntity {
  id: string;
  key: string;
  kind: EntityKind;
  canonicalName: string;
  normalizedName: string;
  aliases: string[];
  factCount: number;
  referencingFactCount: number;
  linkedThoughtCount: number;
  mentionCount: number;
  lastActivityAt: number;
}

export interface UntrackedPerson {
  name: string;
  normalizedName: string;
  mentionCount: number;
  lastActivityAt: number;
}

export function formatPredicate(predicate: string, period?: string): string {
  const label = predicate.replaceAll("_", " ");
  return period ? `${label} (${period})` : label;
}

export function formatFactValue(
  value:
    | { type: "text"; value: string }
    | { type: "date"; value: string }
    | { type: "datetime"; value: number }
    | { type: "number"; value: number; unit?: string }
    | { type: "boolean"; value: boolean }
    | {
        type: "entity";
        entity: {
          id: string;
          key: string;
          kind: EntityKind;
          name: string;
          aliases: string[];
        } | null;
      },
): string {
  switch (value.type) {
    case "entity":
      return value.entity?.name ?? "Unknown entity";
    case "datetime":
      return new Date(value.value).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    case "number":
      return `${value.value}${value.unit ? ` ${value.unit}` : ""}`;
    case "boolean":
      return value.value ? "Yes" : "No";
    default:
      return value.value;
  }
}

export function parseAliasesInput(raw: string): string[] {
  return raw
    .split(/[\n,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function matchesEntityQuery(
  entity: Pick<DirectoryEntity, "canonicalName" | "key" | "aliases">,
  rawQuery: string,
): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  if (entity.canonicalName.toLowerCase().includes(query)) return true;
  if (entity.key.toLowerCase().includes(query)) return true;
  return entity.aliases.some((alias) => alias.toLowerCase().includes(query));
}

type Profile = Pick<DirectoryEntity, "id" | "kind" | "canonicalName"> & {
  aliases: readonly string[];
};

export function duplicateLabels(
  profiles: readonly Profile[],
): Map<string, string> {
  const firstByName = new Map<string, string>();
  const shortNames = new Map<string, string>();
  const labels = new Map<string, string>();
  for (const profile of profiles) {
    const canonical = normalizeEntityText(profile.canonicalName);
    if (
      profile.kind === "person" &&
      canonical.length >= 3 &&
      !canonical.includes(" ")
    ) {
      shortNames.set(canonical, profile.id);
    }
    for (const name of [profile.canonicalName, ...profile.aliases]) {
      const normalized = normalizeEntityText(name);
      if (!normalized) continue;
      const key = `${profile.kind}:${normalized}`;
      const first = firstByName.get(key);
      if (!first) firstByName.set(key, profile.id);
      else if (first !== profile.id) {
        labels.set(first, name);
        labels.set(profile.id, name);
      }
    }
  }
  for (const profile of profiles) {
    if (profile.kind !== "person") continue;
    const [first, rest] = normalizeEntityText(profile.canonicalName).split(" ");
    const shortId = first && rest && shortNames.get(first);
    if (!shortId) continue;
    if (!labels.has(shortId)) labels.set(shortId, first);
    if (!labels.has(profile.id)) labels.set(profile.id, first);
  }
  return labels;
}

/**
 * Ranks same-kind merge candidates for `entity`, putting likely duplicates
 * (shared names, aliases, or a standalone first name) first.
 */
export function rankMergeCandidates<T extends Profile>(
  entity: Profile,
  allEntities: readonly T[],
): Array<{ candidate: T; likelyDuplicate: boolean }> {
  const myNames = new Set(
    [entity.canonicalName, ...entity.aliases].map(normalizeEntityText),
  );

  const scored = allEntities
    .filter((other) => other.id !== entity.id && other.kind === entity.kind)
    .map((candidate) => {
      const exact = [candidate.canonicalName, ...candidate.aliases].some(
        (name) => myNames.has(normalizeEntityText(name)),
      );
      const score = exact
        ? 2
        : duplicateLabels([entity, candidate]).size
          ? 1
          : 0;
      return { candidate, score, likelyDuplicate: score > 0 };
    });

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return a.candidate.canonicalName.localeCompare(b.candidate.canonicalName);
  });

  return scored.map(({ candidate, likelyDuplicate }) => ({
    candidate,
    likelyDuplicate,
  }));
}
