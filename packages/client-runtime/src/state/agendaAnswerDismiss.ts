// oxlint-disable effecttsgo/global-timers -- The undo window runs from UI event handlers, outside an Effect runtime.
import type { EnvironmentId } from "@t3tools/contracts";
import type { M } from "gt-i18n";
import { thrownErrorMessage } from "../errors/translatable.ts";
import { squashAtomCommandFailure, type SettledAsyncResult } from "./runtime.ts";

/**
 * Dismissing an answer row with undo: one pure step over state and event, shared by every
 * client, and a small controller that runs the calls and the undo window around it. Only one
 * dismissal is undoable at a time; a new one makes the previous final.
 */

export const AGENDA_UNDO_MS = 5_000;

export type AnswerDismissTarget = {
  readonly key: string;
  readonly id: string;
  readonly environmentId: EnvironmentId;
  /** The answer row before it, so Undo shows where the row was; null when it was first. */
  readonly after: string | null;
  /** The answer row after it, which takes focus once the row is gone for good. */
  readonly next: string | null;
};

export type AnswerDismissState =
  /** `focus`: a row key to focus once it is on screen, then `settle`. */
  | { readonly phase: "idle"; readonly focus: string | null }
  | { readonly phase: "dismissing"; readonly target: AnswerDismissTarget }
  | { readonly phase: "undoable"; readonly target: AnswerDismissTarget; readonly until: number }
  | { readonly phase: "undoing"; readonly target: AnswerDismissTarget }
  | {
      readonly phase: "failed";
      readonly target: AnswerDismissTarget;
      readonly action: "dismiss" | "undo";
      /** The server's words. */
      readonly error: string;
    };

export type AnswerDismissEvent =
  | { readonly type: "dismiss"; readonly target: AnswerDismissTarget }
  | { readonly type: "undo" }
  | { readonly type: "retry" }
  | { readonly type: "done"; readonly key: string; readonly updated: boolean; readonly at: number }
  | { readonly type: "failed"; readonly key: string; readonly error: string }
  | { readonly type: "expire"; readonly at: number }
  | { readonly type: "settle" };

export type AnswerDismissCall = {
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly dismissed: boolean;
};

export const ANSWER_DISMISS_IDLE: AnswerDismissState = { phase: "idle", focus: null };

const call = (target: AnswerDismissTarget, dismissed: boolean): AnswerDismissCall => ({
  environmentId: target.environmentId,
  id: target.id,
  dismissed,
});

/**
 * The next state and the call to send, if any. A dismiss that changed nothing leaves nothing to
 * undo; an undo that changed nothing (the row ended another way meanwhile) closes the slot and
 * moves focus on, since that row is not coming back.
 */
export function answerDismissStep(
  state: AnswerDismissState,
  event: AnswerDismissEvent,
): { readonly state: AnswerDismissState; readonly send: AnswerDismissCall | null } {
  const same = (key: string) => state.phase !== "idle" && state.target.key === key;
  switch (event.type) {
    case "dismiss":
      if (state.phase === "dismissing" && state.target.key === event.target.key) {
        return { state, send: null };
      }
      return {
        state: { phase: "dismissing", target: event.target },
        send: call(event.target, true),
      };
    case "undo":
      if (state.phase !== "undoable") return { state, send: null };
      return {
        state: { phase: "undoing", target: state.target },
        send: call(state.target, false),
      };
    case "retry":
      if (state.phase !== "failed") return { state, send: null };
      return state.action === "dismiss"
        ? { state: { phase: "dismissing", target: state.target }, send: call(state.target, true) }
        : { state: { phase: "undoing", target: state.target }, send: call(state.target, false) };
    case "done":
      if (!same(event.key)) return { state, send: null };
      if (state.phase === "dismissing") {
        return {
          state: event.updated
            ? { phase: "undoable", target: state.target, until: event.at + AGENDA_UNDO_MS }
            : ANSWER_DISMISS_IDLE,
          send: null,
        };
      }
      if (state.phase === "undoing") {
        return {
          state: { phase: "idle", focus: event.updated ? state.target.key : state.target.next },
          send: null,
        };
      }
      return { state, send: null };
    case "failed":
      if (!same(event.key) || (state.phase !== "dismissing" && state.phase !== "undoing")) {
        return { state, send: null };
      }
      return {
        state: {
          phase: "failed",
          target: state.target,
          action: state.phase === "dismissing" ? "dismiss" : "undo",
          error: event.error,
        },
        send: null,
      };
    case "expire":
      if (state.phase !== "undoable" || event.at < state.until) return { state, send: null };
      return { state: { phase: "idle", focus: state.target.next }, send: null };
    case "settle":
      return state.phase === "idle" && state.focus !== null
        ? { state: ANSWER_DISMISS_IDLE, send: null }
        : { state, send: null };
  }
}

/** Where Undo stands in place of the dismissed row while that row is off the list. */
export function answerUndoSlot(
  state: AnswerDismissState,
  keys: readonly string[],
): { readonly after: string | null; readonly state: AnswerDismissState } | null {
  if (state.phase === "idle") return null;
  if (state.phase === "failed" && state.action === "dismiss") return null;
  if (keys.includes(state.target.key)) return null;
  const after = state.target.after !== null && keys.includes(state.target.after);
  return { after: after ? state.target.after : null, state };
}

/** The dismiss state one row shows on itself while it is still on the list. */
export function answerRowDismiss(
  state: AnswerDismissState,
  key: string,
): { readonly pending: boolean; readonly error: string | null } | null {
  if (state.phase === "idle" || state.target.key !== key) return null;
  if (state.phase === "dismissing") return { pending: true, error: null };
  if (state.phase === "failed" && state.action === "dismiss") {
    return { pending: false, error: state.error };
  }
  return null;
}

/** The target for dismissing `key` out of the answer rows in the order they show. */
export function answerDismissTarget(
  rows: readonly {
    readonly key: string;
    readonly id: string;
    readonly environmentId: EnvironmentId;
  }[],
  key: string,
): AnswerDismissTarget | null {
  const index = rows.findIndex((row) => row.key === key);
  if (index < 0) return null;
  const row = rows[index]!;
  return {
    key,
    id: row.id,
    environmentId: row.environmentId,
    after: rows[index - 1]?.key ?? null,
    next: rows[index + 1]?.key ?? rows[index - 1]?.key ?? null,
  };
}

export type AnswerDismissResult =
  | { readonly ok: true; readonly updated: boolean }
  | { readonly ok: false; readonly error: string };

/** A command's settled result as the step reads it, with a failure in the server's words. */
export function answerDismissResult(
  result: SettledAsyncResult<{ readonly updated: boolean }, unknown>,
  resolve?: M,
): AnswerDismissResult {
  if (result._tag === "Success") return { ok: true, updated: result.value.updated };
  const error = squashAtomCommandFailure(result);
  return { ok: false, error: thrownErrorMessage(error, resolve) ?? String(error) };
}

export type AnswerDismissController = {
  readonly get: () => AnswerDismissState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly dispatch: (event: AnswerDismissEvent) => void;
  /** Stops the undo window timer; the window then stays open until the next event. */
  readonly dispose: () => void;
};

/** Runs the step: sends its calls, feeds their results back, and closes the undo window on time. */
export function createAnswerDismissController(options: {
  readonly send: (call: AnswerDismissCall) => Promise<AnswerDismissResult>;
  readonly now?: () => number;
}): AnswerDismissController {
  const now = options.now ?? Date.now;
  let state = ANSWER_DISMISS_IDLE;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const dispatch = (event: AnswerDismissEvent) => {
    const result = answerDismissStep(state, event);
    if (result.state !== state) {
      state = result.state;
      if (timer !== null) clearTimeout(timer);
      timer =
        state.phase === "undoable"
          ? setTimeout(() => dispatch({ type: "expire", at: now() }), state.until - now())
          : null;
      for (const listener of listeners) listener();
    }
    const sent = result.send;
    if (!sent) return;
    const key = state.phase === "idle" ? null : state.target.key;
    if (key === null) return;
    void options.send(sent).then(
      (answer) =>
        dispatch(
          answer.ok
            ? { type: "done", key, updated: answer.updated, at: now() }
            : { type: "failed", key, error: answer.error },
        ),
      (cause: unknown) =>
        dispatch({
          type: "failed",
          key,
          error: cause instanceof Error ? cause.message : String(cause),
        }),
    );
  };
  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch,
    dispose: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
