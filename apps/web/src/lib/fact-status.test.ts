import { expect, test } from "vitest";

import { factStatusLabel } from "./fact-status";

test("names a fact that stopped with no replacement as ended", () => {
  const now = Date.UTC(2026, 5, 15);
  const later = Date.UTC(2026, 5, 30);
  expect(factStatusLabel({ status: "superseded", ended: true }, now)).toBe(
    "ended",
  );
  expect(factStatusLabel({ status: "superseded" }, now)).toBe("superseded");
  const lease = { status: "current", ended: true, validTo: later } as const;
  expect(factStatusLabel(lease, now)).toBe("current");
  expect(factStatusLabel(lease, later)).toBe("ended");
});
