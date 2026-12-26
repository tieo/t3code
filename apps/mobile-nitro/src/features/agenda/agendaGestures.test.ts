import { describe, expect, it } from "@effect/vitest";

import { firstVisibleKey, itemSwipe, scrubIndex, trackPitch } from "./agendaGestures.ts";

describe("item swipe", () => {
  it("swipes up/left for next and down/right for previous, ignoring diagonals and short drags", () => {
    expect(itemSwipe(0, -100)).toBe("next");
    expect(itemSwipe(10, 100)).toBe("previous");
    expect(itemSwipe(0, -40)).toBeNull();
    expect(itemSwipe(120, -100)).toBeNull();
    expect(itemSwipe(-200, 0)).toBe("next");
    expect(itemSwipe(200, 10)).toBe("previous");
    expect(itemSwipe(-40, 0)).toBeNull();
  });
});

describe("track scrub", () => {
  it("moves one tick per pitch and stays on the track", () => {
    expect(scrubIndex(10, 24, 6, 125)).toBe(14);
    expect(scrubIndex(2, -60, 6, 125)).toBe(0);
    expect(scrubIndex(120, 600, 6, 125)).toBe(124);
    expect(scrubIndex(0, 10, 6, 0)).toBeNull();
  });
  it("fits 125 ticks into the height beside the list", () => {
    expect(trackPitch(125, 600)).toBeCloseTo(4.8);
    expect(trackPitch(5, 600)).toBe(8);
    expect(trackPitch(900, 600)).toBe(2);
  });
});

describe("tick following scroll", () => {
  const rows = [
    { key: "h", head: true },
    { key: "a", head: false },
    { key: "b", head: false },
    { key: "c", head: false },
  ];
  it("lights the first row in view from the scroll offset", () => {
    expect(firstVisibleKey(rows, 0)).toBe("a");
    expect(firstVisibleKey(rows, 44 + 78)).toBe("b");
    expect(firstVisibleKey(rows, 44 + 78 * 2 + 10)).toBe("c");
    expect(firstVisibleKey(rows, 5000)).toBe("c");
    expect(firstVisibleKey([], 0)).toBeNull();
  });
});
