type FactLifecycle = {
  status: "current" | "superseded" | "retracted";
  validTo?: number;
  ended?: true;
};

/**
 * The word shown for a fact's state. A fact that stopped being true with no
 * replacement reads "ended", not "superseded": nothing took its place. One
 * with a stated end date is stored as current until that date passes.
 */
export function factStatusLabel(
  fact: FactLifecycle,
  now: number = Date.now(),
): "current" | "ended" | "superseded" | "retracted" {
  if (!fact.ended) return fact.status;
  const lapsed = fact.validTo !== undefined && fact.validTo <= now;
  return fact.status === "superseded" || lapsed ? "ended" : fact.status;
}
