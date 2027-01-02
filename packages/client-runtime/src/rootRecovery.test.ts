import { describe, expect, it } from "vite-plus/test";

import {
  createRootRecoveryBudget,
  formatRootFailureSummary,
  ROOT_AUTO_RECOVERY_LIMIT,
  ROOT_AUTO_RECOVERY_WINDOW_MS,
} from "./rootRecovery.ts";

describe("createRootRecoveryBudget", () => {
  it("auto-recovers up to the limit within the window, then falls back", () => {
    let now = 1_000;
    const budget = createRootRecoveryBudget({ now: () => now });

    expect(budget.recordFailure()).toEqual({ action: "auto-recover", attempt: 1 });
    now += 1_000;
    expect(budget.recordFailure()).toEqual({ action: "auto-recover", attempt: 2 });
    now += 1_000;
    expect(budget.recordFailure()).toEqual({
      action: "fallback",
      attempt: ROOT_AUTO_RECOVERY_LIMIT + 1,
    });
  });

  it("expires old failures outside the sliding window and supports reset", () => {
    let now = 1_000;
    const budget = createRootRecoveryBudget({ now: () => now });

    expect(budget.recordFailure().action).toBe("auto-recover");
    expect(budget.recordFailure().action).toBe("auto-recover");
    expect(budget.recordFailure().action).toBe("fallback");

    // Advancing past the window allows automatic recovery again.
    now += ROOT_AUTO_RECOVERY_WINDOW_MS + 1;
    expect(budget.recordFailure()).toEqual({ action: "auto-recover", attempt: 1 });

    // Manual reset clears the budget immediately.
    expect(budget.recordFailure().action).toBe("auto-recover");
    expect(budget.recordFailure().action).toBe("fallback");
    budget.reset();
    expect(budget.recordFailure()).toEqual({ action: "auto-recover", attempt: 1 });
  });
});

describe("formatRootFailureSummary", () => {
  it("formats errors safely as a bounded single line", () => {
    expect(formatRootFailureSummary(new TypeError("boom\nsecond line"))).toBe("TypeError: boom");
    expect(formatRootFailureSummary("plain failure")).toBe("plain failure");
    expect(formatRootFailureSummary("")).toBe("Unknown application error");
    const hostile = {
      toString() {
        throw new Error("cannot stringify");
      },
    };
    expect(formatRootFailureSummary(hostile)).toBe("Unknown application error");
    const long = "x".repeat(400);
    expect(formatRootFailureSummary(long).length).toBeLessThanOrEqual(240);
  });
});
