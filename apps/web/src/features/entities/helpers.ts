export type EntityKind = "person" | "organization" | "project" | "place" | "other";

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

export function formatPredicate(predicate: string): string {
  return predicate.replaceAll("_", " ");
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

function tokenizeName(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2);
}

/**
 * Ranks same-kind merge candidates for `entity`, putting likely duplicates
 * (shared name tokens or substring matches like "Odin" <-> "Odin Brown") first.
 */
export function rankMergeCandidates<
  T extends Pick<DirectoryEntity, "id" | "kind" | "canonicalName" | "aliases">,
>(
  entity: Pick<DirectoryEntity, "id" | "kind" | "canonicalName" | "aliases">,
  allEntities: readonly T[],
): Array<{ candidate: T; likelyDuplicate: boolean }> {
  const myNames = [entity.canonicalName, ...entity.aliases].map((s) =>
    s.toLowerCase().trim(),
  );
  const myTokens = new Set(myNames.flatMap(tokenizeName));

  const scored = allEntities
    .filter((other) => other.id !== entity.id && other.kind === entity.kind)
    .map((candidate) => {
      const otherNames = [candidate.canonicalName, ...candidate.aliases].map(
        (s) => s.toLowerCase().trim(),
      );
      let score = 0;
      for (const a of myNames) {
        for (const b of otherNames) {
          if (!a || !b) continue;
          if (a === b) score += 10;
          else if (a.includes(b) || b.includes(a)) score += 5;
        }
      }
      const otherTokens = new Set(otherNames.flatMap(tokenizeName));
      for (const token of myTokens) {
        if (otherTokens.has(token)) score += 3;
      }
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
