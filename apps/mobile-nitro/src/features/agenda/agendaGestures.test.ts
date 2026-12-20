import { describe, expect, it } from "@effect/vitest";

import { itemSwipe } from "./agendaGestures.ts";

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
