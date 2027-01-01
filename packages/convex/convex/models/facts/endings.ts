/**
 * Retiring a fact that has no replacement value.
 *
 * `rememberFact` retires a fact by storing the value that takes its place.
 * These cover the two cases where there is none:
 *
 * - ended: it was true and has stopped. It leaves current recall and stays in
 *   history as `superseded` with nothing in `supersededBy`. With a future end
 *   date it stays `current` until that date passes, which `validTo` already
 *   enforces on every read.
 * - retracted: it was never true. It is withheld from history too, exactly as
 *   a corrected fact is.
 *
 * Each records what it overwrote in `ending`, so `restoreFact` can undo it.
 */
import { ConvexError } from "convex/values";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import {
  endingRecord,
  endOfDay,
  factValueKey,
  normalizeIsoDate,
} from "./model";

const REASON_MAX_CHARS = 500;

// Errors here are ConvexErrors because they tell the caller what to do next,
// and production redacts the message of a plain Error.

async function ownFact(
  ctx: MutationCtx,
  userId: Id<"users">,
  factId: Id<"facts">,
): Promise<Doc<"facts">> {
  const fact = await ctx.db.get(factId);
  if (!fact || fact.userId !== userId) throw new ConvexError("Fact not found");
  return fact;
}

function requireReason(reason: string): string {
  const normalized = reason.trim();
  if (!normalized || normalized.length > REASON_MAX_CHARS) {
    throw new ConvexError(
      `A reason of 1-${REASON_MAX_CHARS} characters is required`,
    );
  }
  return normalized;
}

function requireCurrent(fact: Doc<"facts">, verb: string): void {
  if (fact.status === "current") return;
  throw new ConvexError(
    `Only a current fact can be ${verb}; "${fact.statement}" was already ${
      fact.status === "retracted"
        ? "retracted"
        : fact.ending
          ? "ended"
          : "replaced"
    }`,
  );
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export type FactEndingResult = {
  factId: Id<"facts">;
  statement: string;
  outcome: "ended" | "end_scheduled" | "retracted";
  /** YYYY-MM-DD, only when an end date was given. */
  endsOn?: string;
};

/**
 * Ends a fact that was true. `endsOn` is the last day it holds, so a fact that
 * ends today stays current until the day is over unless it is `alreadyOver`.
 * Leave the date out when it is unknown, and none is recorded.
 */
export async function endFact(
  ctx: MutationCtx,
  userId: Id<"users">,
  factId: Id<"facts">,
  args: { reason: string; endsOn?: string; alreadyOver?: boolean },
): Promise<FactEndingResult> {
  const fact = await ownFact(ctx, userId, factId);
  const reason = requireReason(args.reason);
  requireCurrent(fact, "ended");
  const now = Date.now();
  if (fact.validTo !== undefined && fact.validTo <= now) {
    throw new ConvexError(
      `"${fact.statement}" already ended on ${isoDay(fact.validTo)}`,
    );
  }

  let dayStart: number | undefined;
  if (args.endsOn !== undefined) {
    try {
      dayStart = Date.parse(normalizeIsoDate(args.endsOn));
    } catch {
      throw new ConvexError("The end date must be a real date, as YYYY-MM-DD");
    }
  }
  const scheduled =
    dayStart !== undefined &&
    (args.alreadyOver ? dayStart : endOfDay(dayStart)) > now;
  const validTo =
    dayStart === undefined
      ? undefined
      : scheduled
        ? endOfDay(dayStart)
        : Math.min(endOfDay(dayStart), now);
  if (fact.validFrom !== undefined && fact.validFrom >= (validTo ?? now)) {
    throw new ConvexError(
      `"${fact.statement}" only starts on ${isoDay(fact.validFrom)}, so it cannot end before that. Retract it if it was never true`,
    );
  }

  await ctx.db.patch(factId, {
    ...(scheduled ? {} : { status: "superseded" as const, supersededAt: now }),
    // Cleared when no date is given: an end date planned earlier no longer
    // describes when the fact stopped.
    validTo,
    changeReason: reason,
    ending: endingRecord(fact, "ended", now),
    updatedAt: now,
  });
  return {
    factId,
    statement: fact.statement,
    outcome: scheduled ? "end_scheduled" : "ended",
    ...(dayStart === undefined ? {} : { endsOn: isoDay(dayStart) }),
  };
}

/** Withdraws a fact that was never true, when no correct value is known. */
export async function retractFact(
  ctx: MutationCtx,
  userId: Id<"users">,
  factId: Id<"facts">,
  args: { reason: string },
): Promise<FactEndingResult> {
  const fact = await ownFact(ctx, userId, factId);
  const reason = requireReason(args.reason);
  requireCurrent(fact, "retracted");
  const now = Date.now();
  await ctx.db.patch(factId, {
    status: "retracted",
    supersededAt: now,
    validFrom: undefined,
    validTo: undefined,
    changeReason: reason,
    ending: endingRecord(fact, "retracted", now),
    updatedAt: now,
  });
  return { factId, statement: fact.statement, outcome: "retracted" };
}

/**
 * Undoes `endFact` or `retractFact`, including an end that is only scheduled.
 * Refuses when bringing the fact back would contradict what is current now.
 */
export async function restoreFact(
  ctx: MutationCtx,
  userId: Id<"users">,
  factId: Id<"facts">,
): Promise<{ factId: Id<"facts">; statement: string }> {
  const fact = await ownFact(ctx, userId, factId);
  const ending = fact.ending;
  if (fact.supersededBy !== undefined) {
    throw new ConvexError(
      `"${fact.statement}" was replaced by a newer value (fact:${fact.supersededBy}). State the current value instead of restoring this one`,
    );
  }
  if (!ending) {
    throw new ConvexError(
      "Only a fact that was ended or retracted on its own can be restored",
    );
  }

  const others = (
    await ctx.db
      .query("facts")
      .withIndex("by_userId_subject_predicate_status", (q) =>
        q
          .eq("userId", userId)
          .eq("subjectEntityId", fact.subjectEntityId)
          .eq("predicate", fact.predicate)
          .eq("status", "current"),
      )
      .collect()
  ).filter(
    (other) =>
      other._id !== factId &&
      other.period === fact.period &&
      (other.validTo === undefined || other.validTo > Date.now()),
  );
  const valueKey = factValueKey(fact.value);
  const conflict = others.find(
    (other) =>
      factValueKey(other.value) === valueKey ||
      // Values that were already side by side, or are allowed to be, still can
      // be. A single value stored since has taken this one's place.
      (other._creationTime > ending.recordedAt &&
        !(fact.cardinality === "multiple" && other.cardinality === "multiple")),
  );
  if (conflict) {
    throw new ConvexError(
      `"${conflict.statement}" (fact:${conflict._id}) is current now, so restoring "${fact.statement}" would contradict or repeat it`,
    );
  }

  await ctx.db.patch(factId, {
    status: "current",
    supersededAt: undefined,
    validFrom: ending.previousValidFrom,
    validTo: ending.previousValidTo,
    changeReason: ending.previousChangeReason,
    ending: undefined,
    updatedAt: Date.now(),
  });
  return { factId, statement: fact.statement };
}
