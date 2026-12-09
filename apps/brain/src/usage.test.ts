import { describe, expect, it } from "vitest";
import { LocalStore } from "./local-store.js";
import { ClaudeBudget, localDay } from "./usage.js";

const now = () => new Date(2026, 11, 5, 12, 0);

describe("claude budget day", () => {
  it("claude budget: the day resets at midnight in Istanbul, even when the Mac's clock is set to another time zone", () => {
    const saved = process.env["TZ"];
    process.env["TZ"] = "UTC";
    try {
      expect(localDay(new Date("2026-12-09T22:30:00.000Z"))).toBe("2026-12-10");
      expect(localDay(new Date("2026-12-09T20:30:00.000Z"))).toBe("2026-12-09");
    } finally {
      if (saved === undefined) delete process.env["TZ"];
      else process.env["TZ"] = saved;
    }
  });
});

describe("claude budget", () => {
  it("claude budget: a run counts as soon as it starts, so two at once cannot pass the run limit", () => {
    const budget = new ClaudeBudget(new LocalStore(":memory:"), { maxRuns: 1, maxUsd: 100, perRunUsd: 2 }, now);
    const first = budget.begin("t1");
    const second = budget.begin("t2");
    expect(first.allowed).toBe(true);
    expect(second).toMatchObject({ allowed: false, message: "Today's Claude limit is reached (1 of 1 runs). It resets at midnight." });
  });

  it("claude budget: runs at the same time share what is left of today's cost limit", () => {
    const budget = new ClaudeBudget(new LocalStore(":memory:"), { maxRuns: 50, maxUsd: 3, perRunUsd: 2 }, now);
    const first = budget.begin("t1");
    const second = budget.begin("t2");
    const third = budget.begin("t3");
    expect(first).toMatchObject({ allowed: true, maxBudgetUsd: 2 });
    expect(second).toMatchObject({ allowed: true, maxBudgetUsd: 1 });
    expect(third.allowed).toBe(false);
  });

  it("claude budget: a finished run gives back what it did not spend", () => {
    const budget = new ClaudeBudget(new LocalStore(":memory:"), { maxRuns: 50, maxUsd: 3, perRunUsd: 2 }, now);
    const first = budget.begin("t1");
    if (!first.allowed) throw new Error("expected allowed");
    first.finish(0.25);
    expect(budget.status()).toMatchObject({ runs: 1, costUsd: 0.25, allowed: true });
    expect(budget.begin("t2")).toMatchObject({ allowed: true, maxBudgetUsd: 2 });
  });

  it("claude budget: each run is capped at the per-run limit", () => {
    const budget = new ClaudeBudget(new LocalStore(":memory:"), { maxRuns: 50, maxUsd: 5, perRunUsd: 2 }, now);
    expect(budget.begin("t1")).toMatchObject({ allowed: true, maxBudgetUsd: 2 });
  });
});
