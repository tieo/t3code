import { describe, expect, it } from "@effect/vitest";

import { limitedThreadStatusLabel, limitResetAhead } from "./threadStatus.ts";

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
