/**
 * Per-account editable memory domains.
 *
 * Domains are NOT hardcoded in the database schema: each account starts lazily
 * with `DEFAULT_MEMORY_DOMAINS` and can add, remove, or replace slugs anytime
 * via `manage_domains` without a schema migration or deployment. The `remember`
 * router only assigns slugs from the account's active list so tags stay tight
 * and predictable rather than drifting into free-text sprawl.
 */

export const DEFAULT_MEMORY_DOMAINS = [
  "work",
  "projects",
  "finance",
  "investing",
  "family",
  "health",
  "personal",
  "preferences",
  "other",
] as const;

/** A single fact or thought carries at most this many domains. */
export const MAX_MEMORY_DOMAINS = 2;

/** Upper bound on custom domains an account can maintain at once. */
export const MAX_ACCOUNT_DOMAINS = 30;

const DOMAIN_SLUG_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;

/**
 * Normalizes a domain label into a lowercase slug (`a-z`, `0-9`, `_`, `-`).
 * Throws if the normalized result is not a valid 2-32 character slug.
 */
export function normalizeDomainSlug(raw: string): string {
  const slug = raw
    .trim()
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[\s/]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
  if (!DOMAIN_SLUG_PATTERN.test(slug)) {
    throw new Error(
      `Invalid domain "${raw.trim()}": use 2-32 lowercase letters, numbers, underscores, or hyphens starting with a letter`,
    );
  }
  return slug;
}

/**
 * Normalizes and deduplicates an account's domain taxonomy, preserving order.
 */
export function normalizeAccountDomains(domains: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of domains) {
    const slug = normalizeDomainSlug(raw);
    if (seen.has(slug)) continue;
    seen.add(slug);
    unique.push(slug);
  }
  if (unique.length === 0) {
    throw new Error("Account domains cannot be empty");
  }
  if (unique.length > MAX_ACCOUNT_DOMAINS) {
    throw new Error(
      `Account can configure at most ${MAX_ACCOUNT_DOMAINS} domains`,
    );
  }
  return unique;
}

/**
 * Normalizes an optional query domain filter list. Returns `undefined` when
 * omitted or empty so callers can treat it as "no domain filter".
 */
export function normalizeDomainFilter(
  domains: readonly string[] | undefined,
): string[] | undefined {
  if (!domains || domains.length === 0) return undefined;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of domains) {
    const slug = normalizeDomainSlug(raw);
    if (!seen.has(slug)) {
      seen.add(slug);
      unique.push(slug);
    }
  }
  return unique.length > 0 ? unique : undefined;
}

/**
 * True when no domain filter is active, or when the memory carries at least
 * one domain from the filter.
 */
export function matchesDomainFilter(
  itemDomains: readonly string[] | undefined,
  filterDomains: readonly string[] | undefined,
): boolean {
  if (!filterDomains || filterDomains.length === 0) return true;
  if (!itemDomains || itemDomains.length === 0) return false;
  const wanted = new Set(filterDomains);
  return itemDomains.some((domain) => wanted.has(domain));
}
