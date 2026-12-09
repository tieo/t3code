import { describe, expect, it } from "@effect/vitest";

import { DWELL_IDLE, type DwellState, dwellStep, visibleRatio } from "./seenDwell.ts";

const run = (
  readings: ReadonlyArray<{ visibleRatio: number; canSee?: boolean; now: number }>,
  dwellMs = 1_000,
) => {
  let state: DwellState = DWELL_IDLE;
  const events: string[] = [];
  for (const reading of readings) {
    const step = dwellStep(state, { canSee: true, dwellMs, ...reading });
    state = step.state;
    if (step.event !== null) events.push(`${step.event}@${reading.now}`);
  }
  return events;
};

describe("dwellStep", () => {
  it("is seen after half of it stays on screen for the whole dwell, once", () => {
    expect(
      run([
        { visibleRatio: 0.5, now: 0 },
        { visibleRatio: 0.8, now: 600 },
        { visibleRatio: 1, now: 1_000 },
        { visibleRatio: 1, now: 1_400 },
      ]),
    ).toEqual(["start@0", "seen@1000"]);
  });

  it("starts over when it scrolls away or the app stops being readable", () => {
    expect(
      run([
        { visibleRatio: 1, now: 0 },
        { visibleRatio: 0.49, now: 500 },
        { visibleRatio: 1, now: 700 },
        { visibleRatio: 1, canSee: false, now: 1_200 },
        { visibleRatio: 1, now: 1_300 },
        { visibleRatio: 1, now: 2_200 },
        { visibleRatio: 1, now: 2_300 },
      ]),
    ).toEqual(["start@0", "stop@500", "start@700", "stop@1200", "start@1300", "seen@2300"]);
  });

  it("never starts while less than half is on screen", () => {
    expect(
      run([
        { visibleRatio: 0.3, now: 0 },
        { visibleRatio: 0.3, now: 5_000 },
      ]),
    ).toEqual([]);
  });
});

describe("visibleRatio", () => {
  it("measures the vertical overlap with the viewport", () => {
    const viewport = { y: 100, height: 400 };
    expect(visibleRatio({ y: 200, height: 100 }, viewport)).toBe(1);
    expect(visibleRatio({ y: 450, height: 100 }, viewport)).toBe(0.5);
    expect(visibleRatio({ y: 0, height: 200 }, viewport)).toBe(0.5);
    expect(visibleRatio({ y: 600, height: 100 }, viewport)).toBe(0);
    expect(visibleRatio({ y: 200, height: 0 }, viewport)).toBe(0);
  });
});
