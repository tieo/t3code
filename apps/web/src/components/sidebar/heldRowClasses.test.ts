import { describe, expect, it } from "vite-plus/test";

import { heldRowSurfaceClassName, heldTextClassName } from "./heldRowClasses";

const states = [
  { active: false, selected: false },
  { active: false, selected: true },
  { active: true, selected: false },
];

describe("held row classes", () => {
  it("draws a hold that resolves by itself like a normal row with muted text", () => {
    for (const state of states) {
      expect(heldRowSurfaceClassName("quiet", state)).toBeNull();
    }
    expect(heldTextClassName("quiet")).toBe("text-muted-foreground");
  });

  it("keeps colour for holds that need the user", () => {
    for (const state of states) {
      expect(heldRowSurfaceClassName("error", state)).toMatch(/bg-error.*ring-error/);
      expect(heldRowSurfaceClassName("warning", state)).toMatch(/bg-warning.*ring-warning/);
    }
    expect(heldTextClassName("error")).toBe("text-error-foreground");
    expect(heldTextClassName("warning")).toBe("text-warning-foreground");
  });
});
