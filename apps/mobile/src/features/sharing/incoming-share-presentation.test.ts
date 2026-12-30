import { describe, expect, it } from "@effect/vitest";

import {
  EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
  transitionIncomingSharePresentation,
} from "./incoming-share-presentation";

describe("incoming share presentation", () => {
  it("does not reopen a dismissed share when refresh returns a new object for the same id", () => {
    const presented = transitionIncomingSharePresentation(EMPTY_INCOMING_SHARE_PRESENTATION_STATE, {
      isShareSheetPresented: false,
      pendingShares: [{ id: "share-1" }],
    });
    expect(presented.shareIdToPresent).toBe("share-1");

    const whilePresented = transitionIncomingSharePresentation(presented.state, {
      isShareSheetPresented: true,
      pendingShares: [{ id: "share-1" }],
    });
    expect(whilePresented).toEqual({ state: presented.state, shareIdToPresent: null });

    const dismissed = transitionIncomingSharePresentation(whilePresented.state, {
      isShareSheetPresented: false,
      pendingShares: [{ id: "share-1" }],
    });
    expect(dismissed.state.dismissedShareIds).toEqual(["share-1"]);

    expect(
      transitionIncomingSharePresentation(dismissed.state, {
        isShareSheetPresented: false,
        pendingShares: [{ id: "share-1" }],
      }),
    ).toEqual({ state: dismissed.state, shareIdToPresent: null });
  });

  function presentationSequence() {
    let state = EMPTY_INCOMING_SHARE_PRESENTATION_STATE;
    const transition = (ids: string[], isShareSheetPresented = false) => {
      const result = transitionIncomingSharePresentation(state, {
        isShareSheetPresented,
        pendingShares: ids.map((id) => ({ id })),
      });
      state = result.state;
      return result.shareIdToPresent;
    };
    return { transition, current: () => state };
  }

  it("forgets the consumed dismissal after choosing a project while another draft remains", () => {
    const { transition } = presentationSequence();
    expect(transition(["second"])).toBe("second");
    expect(transition(["second"])).toBeNull();
    expect(transition(["first", "second"])).toBe("first");
    expect(transition(["first", "second"], true)).toBeNull();
    // Opening the project picker covers the share route before the import consumes it.
    expect(transition(["first", "second"])).toBeNull();
    expect(transition(["first", "second"], true)).toBeNull();
    expect(transition(["second"], true)).toBeNull();
    expect(transition(["second"])).toBeNull();
    expect(transition(["first", "second"])).toBe("first");
  });

  it("keeps a dismissed share quiet after importing a different selection", () => {
    const { transition, current } = presentationSequence();
    expect(transition(["second"])).toBe("second");
    expect(transition(["second"], true)).toBeNull();
    expect(transition(["second"])).toBeNull();
    expect(transition(["first", "second"])).toBe("first");
    expect(transition(["first", "second"], true)).toBeNull();
    expect(transition(["second"], true)).toBeNull();
    expect(transition(["second"])).toBeNull();
    expect(transition([])).toBeNull();
    expect(current()).toEqual(EMPTY_INCOMING_SHARE_PRESENTATION_STATE);
  });
});
