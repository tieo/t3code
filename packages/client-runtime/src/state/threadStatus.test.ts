import { describe, expect, it } from "@effect/vitest";

import {
  formatLimitClock,
  limitedThreadContinuesAt,
  limitedThreadStatusLabel,
  limitResetAhead,
} from "./threadStatus.ts";

describe("limitedThreadStatusLabel", () => {
  it("names the reset time while it is ahead", () => {
    expect(
      limitedThreadStatusLabel({
        resetAheadAt: "2026-12-11T01:34:00.000Z",
        formatClock: () => "01:34",
      }),
    ).toBe("Limited · 01:34");
  });

  it("says Limited alone without a reset ahead", () => {
    expect(limitedThreadStatusLabel({ resetAheadAt: null })).toBe("Limited");
  });
});

describe("limitResetAhead", () => {
  it("is true only while the reset lies after now", () => {
    const now = Date.parse("2026-12-11T00:00:00.000Z");
    expect(limitResetAhead("2026-12-11T01:00:00.000Z", now)).toBe(true);
    expect(limitResetAhead("2026-12-10T23:00:00.000Z", now)).toBe(false);
    expect(limitResetAhead(null, now)).toBe(false);
  });
});

describe("a Limited row on the work laptop, every seat full", () => {
  // 2026-12-17 09:42 UTC: Claude Work frees at 16:00 UTC, both Codex seats on 21 December.
  const now = Date.parse("2026-12-17T09:42:00.000Z");
  const label = (thread: Parameters<typeof limitedThreadContinuesAt>[0]) =>
    limitedThreadStatusLabel({
      resetAheadAt: limitedThreadContinuesAt(thread),
      formatClock: (iso) => formatLimitClock(iso, now, "en-GB", "Europe/Berlin"),
    });
  const continuation = (runId: string) => ({
    runId,
    at: "2026-12-17T16:00:00.000Z",
    instanceId: "claudeAgent",
  });

  it("l3code: shows when Claude Work frees, in local time", () => {
    expect(
      label({
        latestRun: { runId: "run:350" },
        runtime: { usageLimitResetAt: "2026-12-17T16:00:00.000Z" },
        limitContinuation: continuation("run:350"),
      }),
    ).toBe("Limited · 17:00");
  });

  it("dotfiles: shows the first seat of its group that frees, not its own Codex reset", () => {
    expect(
      label({
        latestRun: { runId: "run:dotfiles" },
        runtime: { usageLimitResetAt: "2026-12-21T23:09:17.000Z" },
        limitContinuation: continuation("run:dotfiles"),
      }),
    ).toBe("Limited · 17:00");
  });

  it("names the day of a reset after today", () => {
    expect(
      label({
        latestRun: { runId: "run:later" },
        runtime: { usageLimitResetAt: "2026-12-21T23:09:17.000Z" },
        limitContinuation: continuation("run:earlier"),
      }),
    ).toBe("Limited · Tue 00:09");
  });
});
