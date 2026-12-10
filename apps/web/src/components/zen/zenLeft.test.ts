import { describe, expect, it } from "vite-plus/test";

import { zenLeft } from "./zenLeft";

const keys = (n: number) => Array.from({ length: n }, (_, index) => ({ key: `k${index}` }));

describe("zenLeft", () => {
  it("counts the cards after the one in view", () => {
    expect(zenLeft(keys(7), "k0")).toBe(6);
    expect(zenLeft(keys(7), "k3")).toBe(6);
  });

  it("is the same on leaving and re-entering, before the card in view is resolved and after", () => {
    // Entering Zen again the machine has no card in view for a moment: the first one is coming.
    const before = zenLeft(keys(7), null);
    const after = zenLeft(keys(7), "k0");
    expect(before).toBe(after);
    expect(before).toBe(6);
  });

  it("counts every item when the card in view is no longer listed, and none for an empty queue", () => {
    expect(zenLeft(keys(3), "gone")).toBe(3);
    expect(zenLeft([], null)).toBe(0);
  });
});
