import { describe, expect, it } from "@effect/vitest";

import { actionIdle, agendaAction } from "./agendaAction.ts";

describe("agenda action", () => {
  it("runs once per start and shows pending at once", () => {
    const first = agendaAction(actionIdle, { type: "start" });
    expect(first).toEqual({ state: { phase: "pending" }, run: true });
    expect(agendaAction(first.state, { type: "start" })).toEqual({
      state: { phase: "pending" },
      run: false,
    });
  });
  it("keeps the failure in the server's words and retries once", () => {
    const failed = agendaAction(
      { phase: "pending" },
      { type: "failed", reason: "No project" },
    ).state;
    expect(failed).toEqual({ phase: "failed", reason: "No project" });
    expect(agendaAction(failed, { type: "start" }).run).toBe(false);
    expect(agendaAction(failed, { type: "retry" })).toEqual({
      state: { phase: "pending" },
      run: true,
    });
  });
  it("holds the result and ignores an answer nobody asked for", () => {
    expect(agendaAction({ phase: "pending" }, { type: "done", result: "t-1" }).state).toEqual({
      phase: "done",
      result: "t-1",
    });
    expect(agendaAction(actionIdle, { type: "done", result: "t-1" }).state).toEqual(actionIdle);
  });
});
