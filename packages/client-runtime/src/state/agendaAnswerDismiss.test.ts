import { describe, expect, it, vi } from "vite-plus/test";
import {
  AGENDA_UNDO_MS,
  ANSWER_DISMISS_IDLE,
  answerDismissStep,
  answerDismissTarget,
  answerRowDismiss,
  answerUndoSlot,
  createAnswerDismissController,
  type AnswerDismissCall,
  type AnswerDismissEvent,
  type AnswerDismissResult,
  type AnswerDismissState,
} from "./agendaAnswerDismiss.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const env = EnvironmentId.make("env-1");
const rows = ["a", "b", "c"].map((key) => ({ key, id: `id-${key}`, environmentId: env }));
const target = answerDismissTarget(rows, "b")!;

const run = (state: AnswerDismissState, ...events: AnswerDismissEvent[]) =>
  events.reduce((s, event) => answerDismissStep(s, event).state, state);

describe("answerDismissTarget", () => {
  it("remembers the neighbours so Undo stands in place and focus moves on", () => {
    expect(target).toEqual({ key: "b", id: "id-b", environmentId: env, after: "a", next: "c" });
    expect(answerDismissTarget(rows, "c")).toMatchObject({ after: "b", next: "b" });
    expect(answerDismissTarget(rows, "a")).toMatchObject({ after: null, next: "b" });
    expect(answerDismissTarget(rows, "x")).toBeNull();
  });
});

describe("answerDismissStep", () => {
  it("sends the dismiss at once and shows it pending on the row", () => {
    const step = answerDismissStep(ANSWER_DISMISS_IDLE, { type: "dismiss", target });
    expect(step.send).toEqual({ environmentId: env, id: "id-b", dismissed: true });
    expect(answerRowDismiss(step.state, "b")).toEqual({ pending: true, error: null });
    expect(answerRowDismiss(step.state, "a")).toBeNull();
  });

  it("does not send a second dismiss while the first runs", () => {
    const state = run(ANSWER_DISMISS_IDLE, { type: "dismiss", target });
    expect(answerDismissStep(state, { type: "dismiss", target }).send).toBeNull();
  });

  it("opens the undo window on success and closes it after five seconds, focusing the next row", () => {
    const state = run(
      ANSWER_DISMISS_IDLE,
      { type: "dismiss", target },
      { type: "done", key: "b", updated: true, at: 1_000 },
    );
    expect(state).toEqual({ phase: "undoable", target, until: 1_000 + AGENDA_UNDO_MS });
    expect(run(state, { type: "expire", at: 1_000 + AGENDA_UNDO_MS - 1 })).toBe(state);
    const after = run(state, { type: "expire", at: 1_000 + AGENDA_UNDO_MS });
    expect(after).toEqual({ phase: "idle", focus: "c" });
    expect(run(after, { type: "settle" })).toEqual(ANSWER_DISMISS_IDLE);
  });

  it("undo sends dismissed false and focuses the row that comes back", () => {
    const undoable = run(
      ANSWER_DISMISS_IDLE,
      { type: "dismiss", target },
      { type: "done", key: "b", updated: true, at: 0 },
    );
    const step = answerDismissStep(undoable, { type: "undo" });
    expect(step.send).toEqual({ environmentId: env, id: "id-b", dismissed: false });
    expect(run(step.state, { type: "done", key: "b", updated: true, at: 10 })).toEqual({
      phase: "idle",
      focus: "b",
    });
  });

  it("an undo that changed nothing closes the slot and moves focus on", () => {
    const state = run(
      ANSWER_DISMISS_IDLE,
      { type: "dismiss", target },
      { type: "done", key: "b", updated: true, at: 0 },
      { type: "undo" },
      { type: "done", key: "b", updated: false, at: 10 },
    );
    expect(state).toEqual({ phase: "idle", focus: "c" });
  });

  it("a dismiss that changed nothing leaves nothing to undo", () => {
    expect(
      run(
        ANSWER_DISMISS_IDLE,
        { type: "dismiss", target },
        { type: "done", key: "b", updated: false, at: 0 },
      ),
    ).toEqual(ANSWER_DISMISS_IDLE);
  });

  it("a failed dismiss keeps the row and shows the server's words with Retry", () => {
    const failed = run(
      ANSWER_DISMISS_IDLE,
      { type: "dismiss", target },
      { type: "failed", key: "b", error: "Agenda store is closed" },
    );
    expect(answerRowDismiss(failed, "b")).toEqual({
      pending: false,
      error: "Agenda store is closed",
    });
    expect(answerUndoSlot(failed, ["a", "c"])).toBeNull();
    const retry = answerDismissStep(failed, { type: "retry" });
    expect(retry.send).toEqual({ environmentId: env, id: "id-b", dismissed: true });
    expect(retry.state.phase).toBe("dismissing");
  });

  it("a failed undo keeps the slot with the error and retries the undo", () => {
    const failed = run(
      ANSWER_DISMISS_IDLE,
      { type: "dismiss", target },
      { type: "done", key: "b", updated: true, at: 0 },
      { type: "undo" },
      { type: "failed", key: "b", error: "offline" },
    );
    expect(failed).toMatchObject({ phase: "failed", action: "undo", error: "offline" });
    expect(run(failed, { type: "expire", at: 60_000 })).toBe(failed);
    expect(answerUndoSlot(failed, ["a", "c"])).toEqual({ after: "a", state: failed });
    expect(answerDismissStep(failed, { type: "retry" }).send).toMatchObject({ dismissed: false });
  });

  it("a new dismiss makes the previous one final and ignores its late results", () => {
    const other = answerDismissTarget(rows, "c")!;
    const state = run(
      ANSWER_DISMISS_IDLE,
      { type: "dismiss", target },
      { type: "done", key: "b", updated: true, at: 0 },
      { type: "dismiss", target: other },
      { type: "failed", key: "b", error: "late" },
    );
    expect(state).toEqual({ phase: "dismissing", target: other });
  });

  it("Esc and other stray events change nothing", () => {
    expect(run(ANSWER_DISMISS_IDLE, { type: "undo" }, { type: "retry" })).toBe(ANSWER_DISMISS_IDLE);
  });
});

describe("answerUndoSlot", () => {
  const undoable = run(
    ANSWER_DISMISS_IDLE,
    { type: "dismiss", target },
    { type: "done", key: "b", updated: true, at: 0 },
  );

  it("stands where the row was while the row is off the list", () => {
    expect(answerUndoSlot(undoable, ["a", "c"])).toEqual({ after: "a", state: undoable });
    expect(answerUndoSlot(undoable, ["c"])).toEqual({ after: null, state: undoable });
  });

  it("shows as soon as the push removes the row, even before the call answers", () => {
    const dismissing = run(ANSWER_DISMISS_IDLE, { type: "dismiss", target });
    expect(answerUndoSlot(dismissing, ["a", "b", "c"])).toBeNull();
    expect(answerUndoSlot(dismissing, ["a", "c"])?.after).toBe("a");
  });

  it("goes once the row is back", () => {
    const undoing = run(undoable, { type: "undo" });
    expect(answerUndoSlot(undoing, ["a", "b", "c"])).toBeNull();
  });
});

describe("createAnswerDismissController", () => {
  it("runs the calls, feeds their results back and expires the window", async () => {
    let clock = 0;
    const calls: AnswerDismissCall[] = [];
    const answers: Array<(result: AnswerDismissResult) => void> = [];
    const controller = createAnswerDismissController({
      now: () => clock,
      send: (sent) => {
        calls.push(sent);
        return new Promise((resolve) => answers.push(resolve));
      },
    });
    const seen: string[] = [];
    controller.subscribe(() => seen.push(controller.get().phase));

    controller.dispatch({ type: "dismiss", target });
    expect(calls).toEqual([{ environmentId: env, id: "id-b", dismissed: true }]);
    answers[0]!({ ok: true, updated: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.get().phase).toBe("undoable");

    controller.dispatch({ type: "undo" });
    answers[1]!({ ok: false, error: "nope" });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.get()).toMatchObject({ phase: "failed", action: "undo", error: "nope" });
    expect(seen).toEqual(["dismissing", "undoable", "undoing", "failed"]);
    controller.dispose();
  });

  it("closes the undo window by itself", async () => {
    vi.useFakeTimers();
    try {
      const controller = createAnswerDismissController({
        send: async () => ({ ok: true, updated: true }),
      });
      controller.dispatch({ type: "dismiss", target });
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.get().phase).toBe("undoable");
      await vi.advanceTimersByTimeAsync(AGENDA_UNDO_MS);
      expect(controller.get()).toEqual({ phase: "idle", focus: "c" });
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
