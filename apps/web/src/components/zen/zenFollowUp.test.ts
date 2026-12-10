import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { zenKeyAction, type ZenKeyContext } from "./zenKeys";
import { zenFollowUpAbout, zenFollowUpMarker } from "./zenFollowUp";
import { enterZenFollowUp, leaveZenFollowUp, markZenAsked, useZenStore } from "./zenStore";
import { zenDigestNav } from "./zenDigestDecision";

const context: ZenKeyContext = { questions: [], active: 0, replyHasText: false, canGoBack: false };

describe("entering a follow-up", () => {
  it('"?" at rest asks to enter the follow-up, and enters it on the card in view', () => {
    expect(zenKeyAction("?", context)).toEqual({ type: "follow-up" });
    enterZenFollowUp("card-1", "buyer protection");
    expect(useZenStore.getState().followUp).toEqual({
      itemKey: "card-1",
      quote: "buyer protection",
    });
    leaveZenFollowUp();
    expect(useZenStore.getState().followUp).toBeNull();
  });
});

describe("zenFollowUpMarker", () => {
  it("carries the card's run, the open decision and what it is about", () => {
    expect(
      zenFollowUpMarker({
        runId: "run-card",
        decideItemId: "item-9",
        title: "SSD offer",
        ask: null,
      }),
    ).toEqual({ runId: RunId.make("run-card"), itemId: "item-9", about: "SSD offer" });
  });

  it("is about the current ask on a decision card, and never longer than 200 characters", () => {
    expect(zenFollowUpAbout("The title", "Buy the drive?")).toBe("Buy the drive?");
    expect(zenFollowUpAbout("x".repeat(300), null)).toHaveLength(200);
  });

  it("leaves out the decision item on a card to read", () => {
    const marker = zenFollowUpMarker({
      runId: "run-card",
      decideItemId: null,
      title: "Done",
      ask: null,
    });
    expect(marker).toEqual({ runId: RunId.make("run-card"), about: "Done" });
    expect("itemId" in marker).toBe(false);
  });
});

describe("a decision after a follow-up", () => {
  it("stays open: asking changes neither the picks nor the question he is on", () => {
    const before = JSON.stringify(useZenStore.getState().digestPicks);
    enterZenFollowUp("card-2", null);
    markZenAsked("card-2", "Why is it cheaper?", "2026-12-10T11:58:00Z");
    leaveZenFollowUp();
    expect(JSON.stringify(useZenStore.getState().digestPicks)).toBe(before);
    expect(useZenStore.getState().asked["card-2"]?.text).toBe("Why is it cheaper?");
    expect(zenDigestNav(useZenStore.getState())).toBeNull();
  });
});
