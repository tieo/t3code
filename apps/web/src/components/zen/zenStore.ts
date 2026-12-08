import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { create } from "zustand";

import type { ZenAnswer } from "./zen.logic";
import type { ZenUndoAction } from "./ZenControls";

/** A note the user pinned on a spot of a page, sent with the next thing sent for its item. */
export interface ZenPin {
  readonly id: string;
  readonly page: string;
  readonly pageTitle: string;
  /** The page's state when pinned, when the page has states. */
  readonly state: string | null;
  readonly stateTitle: string | null;
  readonly x: number;
  readonly y: number;
  /** The text of what was clicked, so the agent knows the spot without coordinates. */
  readonly label: string;
  /** Typed in Zen itself; the page only shows it. */
  readonly note: string;
}

export interface ZenUndo {
  readonly id: number;
  readonly action: ZenUndoAction;
  /** Null when the action has no way back, such as an answer the agent already has. */
  readonly undo: (() => Promise<void>) | null;
}

interface ZenState {
  /** The item in view; it stays in view while other items come and go. */
  readonly currentKey: string | null;
  /** Answers given here, by the mark of their request (zenRequestMark). */
  readonly answers: Readonly<Record<string, ZenAnswer>>;
  /** Items the user closed here (Done, Keep, snooze, Remind), so their going is no answer elsewhere. */
  readonly leaving: Readonly<Record<string, true>>;
  /** Answers in progress, by request id, so leaving an item and coming back keeps them. */
  readonly drafts: Readonly<Record<string, Record<string, PendingUserInputDraftAnswer>>>;
  /** Which question of a message the phone shows, by request id. */
  readonly parts: Readonly<Record<string, number>>;
  /** Text in the dock, by the request it answers (or the item, for a reply). */
  readonly dock: Readonly<Record<string, string>>;
  /** The section the user is in on each card, by thread key, once they clicked or typed into one. */
  readonly dockTarget: Readonly<Record<string, string>>;
  /** Notes pinned on pages, by the request they go with (or the item, for a reply). */
  readonly pins: Readonly<Record<string, ReadonlyArray<ZenPin>>>;
  /** Clicking a page pins a note instead of using the page. */
  readonly pinMode: boolean;
  /** The pin whose note field takes focus when it shows. */
  readonly focusPin: string | null;
  readonly lastUndo: ZenUndo | null;
}

/** Module state, so a trip to a thread and back finds Zen as it was left. */
export const useZenStore = create<ZenState>(() => ({
  currentKey: null,
  answers: {},
  leaving: {},
  drafts: {},
  parts: {},
  dock: {},
  dockTarget: {},
  pins: {},
  pinMode: false,
  focusPin: null,
  lastUndo: null,
}));

export function setZenCurrent(key: string | null) {
  // Pinning belongs to the pages of one item; the next item's pages start in use. An item opened
  // again is no longer one the user is closing.
  useZenStore.setState((state) => {
    if (state.currentKey === key) return state;
    if (key === null || state.leaving[key] === undefined)
      return { currentKey: key, pinMode: false };
    const leaving = { ...state.leaving };
    delete leaving[key];
    return { currentKey: key, pinMode: false, leaving };
  });
}

/** An answer given here, on its way or waiting on this device to go. */
export function startZenAnswer(mark: string, answer: "waiting" | "sending") {
  useZenStore.setState((state) => ({ answers: { ...state.answers, [mark]: answer } }));
}

/**
 * An answer that did not land: refused, failed or taken back, it is forgotten; one whose outcome
 * is unknown shows its request again, and still counts as the one that took it should it go.
 */
export function endZenAnswer(mark: string, outcome: "failed" | "unknown") {
  useZenStore.setState((state) => {
    if (state.answers[mark] === undefined) return state;
    const answers = { ...state.answers };
    if (outcome === "failed") delete answers[mark];
    else answers[mark] = "unknown";
    return { answers };
  });
}

export function setZenLeaving(key: string, leaving: boolean) {
  useZenStore.setState((state) => {
    if (leaving === (state.leaving[key] !== undefined)) return state;
    const next = { ...state.leaving };
    if (leaving) next[key] = true;
    else delete next[key];
    return { leaving: next };
  });
}

/** Drops the flags of closed items the server no longer lists, so one coming back is shown. */
export function pruneZenLeaving(keys: ReadonlyArray<string>) {
  if (keys.length === 0) return;
  useZenStore.setState((state) => {
    const leaving = { ...state.leaving };
    for (const key of keys) delete leaving[key];
    return { leaving };
  });
}

export function setZenDraft(
  requestId: string,
  questionId: string,
  draft: PendingUserInputDraftAnswer,
) {
  useZenStore.setState((state) => ({
    drafts: { ...state.drafts, [requestId]: { ...state.drafts[requestId], [questionId]: draft } },
  }));
}

export function clearZenDraft(requestId: string) {
  useZenStore.setState((state) => {
    if (!(requestId in state.drafts)) return state;
    const drafts = { ...state.drafts };
    delete drafts[requestId];
    return { drafts };
  });
}

export function setZenPart(requestId: string, part: number) {
  useZenStore.setState((state) => ({ parts: { ...state.parts, [requestId]: part } }));
}

export function setZenDock(key: string, text: string) {
  useZenStore.setState((state) => {
    const dock = { ...state.dock };
    if (text.length === 0) delete dock[key];
    else dock[key] = text;
    return { dock };
  });
}

export function setZenDockTarget(threadKey: string, requestId: string) {
  useZenStore.setState((state) =>
    state.dockTarget[threadKey] === requestId
      ? state
      : { dockTarget: { ...state.dockTarget, [threadKey]: requestId } },
  );
}

export function setZenPins(key: string, pins: ReadonlyArray<ZenPin>) {
  useZenStore.setState((state) => {
    const next = { ...state.pins };
    if (pins.length === 0) delete next[key];
    else next[key] = pins;
    return { pins: next };
  });
}

export function setZenPinMode(pinMode: boolean) {
  useZenStore.setState({ pinMode });
}

export function setZenFocusPin(focusPin: string | null) {
  useZenStore.setState({ focusPin });
}

let undoId = 0;
export function setZenUndo(action: ZenUndoAction, undo: (() => Promise<void>) | null) {
  undoId += 1;
  useZenStore.setState({ lastUndo: { id: undoId, action, undo } });
  return undoId;
}

export function clearZenUndo(id: number) {
  if (useZenStore.getState().lastUndo?.id === id) useZenStore.setState({ lastUndo: null });
}
