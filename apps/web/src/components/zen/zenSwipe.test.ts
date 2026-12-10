import { describe, expect, it } from "vite-plus/test";

import { zenSwipeResult } from "./zenSwipe";

describe("zenSwipeResult", () => {
  it("settles past a third of the width and springs back otherwise", () => {
    expect(zenSwipeResult(-140, 412)).toBe(1);
    expect(zenSwipeResult(140, 412)).toBe(-1);
    expect(zenSwipeResult(-130, 412)).toBe(0);
    expect(zenSwipeResult(20, 412)).toBe(0);
  });
});
