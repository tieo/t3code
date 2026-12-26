import { describe, expect, it } from "@effect/vitest";

import {
  EMPTY_INCOMING_SHARE_PRESENTATION_STATE,
  transitionIncomingSharePresentation,
} from "./incoming-share-presentation";

describe("incoming share presentation", () => {
  it("does not reopen a dismissed share when refresh returns a new object for the same id", () => {
    const presented = transitionIncomingSharePresentation(EMPTY_INCOMING_SHARE_PRESENTATION_STATE, {
      isShareSheetPresented: false,
      pendingShareId: "share-1",
    });
    expect(presented.shareIdToPresent).toBe("share-1");

    const whilePresented = transitionIncomingSharePresentation(presented.state, {
      isShareSheetPresented: true,
      pendingShareId: "share-1",
    });
    expect(whilePresented).toEqual({ state: presented.state, shareIdToPresent: null });

    const dismissed = transitionIncomingSharePresentation(whilePresented.state, {
      isShareSheetPresented: false,
      pendingShareId: "share-1",
    });
    expect(dismissed.state.dismissedShareIds).toEqual(["share-1"]);

    expect(
      transitionIncomingSharePresentation(dismissed.state, {
        isShareSheetPresented: false,
        pendingShareId: "share-1",
      }),
    ).toEqual({ state: dismissed.state, shareIdToPresent: null });
  });

  it("keeps a dismissed share quiet after importing a different selection", () => {
    let state = EMPTY_INCOMING_SHARE_PRESENTATION_STATE;
    const transition = (pendingShareId: string | null, isShareSheetPresented = false) => {
      const result = transitionIncomingSharePresentation(state, {
        isShareSheetPresented,
        pendingShareId,
      });
      state = result.state;
      return result.shareIdToPresent;
    };
    expect(transition("second")).toBe("second");
    expect(transition("second", true)).toBeNull();
    expect(transition("second")).toBeNull();
    expect(transition("first")).toBe("first");
    expect(transition("first", true)).toBeNull();
    expect(transition("second", true)).toBeNull();
    expect(transition("second")).toBeNull();
    expect(transition(null)).toBeNull();
    expect(state).toEqual(EMPTY_INCOMING_SHARE_PRESENTATION_STATE);
  });
});
