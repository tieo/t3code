import { describe, expect, it } from "vite-plus/test";

import { pendingApplyBarView, type PendingApplyBarInput } from "./pendingApplyBar.logic";

const base: PendingApplyBarInput = {
  pendingCount: 2,
  turnRunning: false,
  armed: null,
  applying: false,
  refusal: null,
};

describe("pendingApplyBarView", () => {
  it("is gone with nothing pending and nothing armed", () => {
    expect(pendingApplyBarView({ ...base, pendingCount: 0 }).kind).toBe("hidden");
  });
  it("offers one Apply while the agent is idle", () => {
    expect(pendingApplyBarView(base).kind).toBe("apply");
  });
  it("offers both actions while the agent works", () => {
    expect(pendingApplyBarView({ ...base, turnRunning: true }).kind).toBe("choose");
  });
  it("shows the armed mode, also after the pending count went to zero", () => {
    expect(pendingApplyBarView({ ...base, turnRunning: true, armed: "after_turn" })).toEqual({
      kind: "armed",
      mode: "after_turn",
    });
    expect(pendingApplyBarView({ ...base, pendingCount: 0, armed: "now" }).kind).toBe("armed");
  });
  it("shows a refusal with its changes still pending", () => {
    expect(
      pendingApplyBarView({
        ...base,
        refusal: { kind: "over_budget", bytes: 90_000, budget: 64_000 },
      }).kind,
    ).toBe("refused");
  });
  it("applying wins over everything", () => {
    expect(pendingApplyBarView({ ...base, applying: true, armed: "now" }).kind).toBe("applying");
  });
});
