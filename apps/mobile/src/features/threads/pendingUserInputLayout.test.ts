import { describe, expect, it } from "vite-plus/test";
import { derivePendingUserInputMaxHeight } from "./pendingUserInputLayout";

describe("derivePendingUserInputMaxHeight", () => {
  it("gives an expanded decision card the whole available height, not a fixed cap", () => {
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 900,
        keyboardHeight: 0,
        navigationHeaderHeight: 56,
        composerOverlapHeight: 0,
      }),
    ).toBe(900 - 56 - 12);
  });

  it("shrinks by the keyboard height so the card never crosses the header", () => {
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 900,
        keyboardHeight: 300,
        navigationHeaderHeight: 56,
        composerOverlapHeight: 0,
      }),
    ).toBe(900 - 300 - 56 - 12);
  });

  it("keeps a usable floor when the screen is mostly covered", () => {
    expect(
      derivePendingUserInputMaxHeight({
        windowHeight: 300,
        keyboardHeight: 280,
        navigationHeaderHeight: 56,
        composerOverlapHeight: 40,
      }),
    ).toBe(160);
  });
});
