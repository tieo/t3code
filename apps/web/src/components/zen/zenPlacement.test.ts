import { describe, expect, it } from "vite-plus/test";

import { zenPlacement } from "./zenPlacement";

const screen = { viewportHeight: 800, topInset: 52 };

describe("zenPlacement", () => {
  it("centres a short unit", () => {
    expect(zenPlacement({ ...screen, unitHeight: 200 })).toEqual({
      top: 300,
      height: 200,
      scrolls: false,
    });
  });

  it("grows a taller unit up and down by the same amount", () => {
    const small = zenPlacement({ ...screen, unitHeight: 300 });
    const tall = zenPlacement({ ...screen, unitHeight: 500 });
    expect(small.top - tall.top).toBe(100);
    expect(tall.top + tall.height - (small.top + small.height)).toBe(100);
  });

  it("grows only downward once its top reaches the top inset", () => {
    const reached = zenPlacement({ ...screen, unitHeight: 696 });
    const longer = zenPlacement({ ...screen, unitHeight: 740 });
    expect(reached.top).toBe(52);
    expect(longer).toEqual({ top: 52, height: 740, scrolls: false });
  });

  it("scrolls the card once the unit fills the screen, never rising above the top inset", () => {
    expect(zenPlacement({ ...screen, unitHeight: 5000 })).toEqual({
      top: 52,
      height: 748,
      scrolls: true,
    });
  });
});
