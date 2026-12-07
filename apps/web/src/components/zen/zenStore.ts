import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { create } from "zustand";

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
  /** Items answered or set aside here, kept out of view until the server agrees. */
  readonly handled: Readonly<Record<string, true>>;
  /** Items whose answer was sent here, so their leaving is never taken for an answer elsewhere. */
  readonly answering: Readonly<Record<string, true>>;
  /** Answers in progress, by request id, so leaving an item and coming back keeps them. */
  readonly drafts: Readonly<Record<string, Record<string, PendingUserInputDraftAnswer>>>;
  /** Which question of a message the phone shows, by request id. */
  readonly parts: Readonly<Record<string, number>>;
  /** Text in the dock, by item key. */
  readonly dock: Readonly<Record<string, string>>;
  /** Notes pinned on pages, by item key. */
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
  handled: {},
  answering: {},
  drafts: {},
  parts: {},
  dock: {},
  pins: {},
  pinMode: false,
  focusPin: null,
  lastUndo: null,
}));

export function setZenCurrent(key: string | null) {
  // Pinning belongs to the pages of one item; the next item's pages start in use.
  useZenStore.setState((state) =>
    state.currentKey === key ? state : { currentKey: key, pinMode: false },
  );
}

export function markZenHandled(key: string, handled: boolean) {
  useZenStore.setState((state) => {
    if (handled === (state.handled[key] === true)) return state;
    const next = { ...state.handled };
    if (handled) next[key] = true;
    else delete next[key];
    return { handled: next };
  });
}

export function setZenAnswering(key: string, answering: boolean) {
  useZenStore.setState((state) => {
    if (answering === (state.answering[key] === true)) return state;
    const next = { ...state.answering };
    if (answering) next[key] = true;
    else delete next[key];
    return { answering: next };
  });
}

/**
 * Forgets marks for items the server no longer lists, except the item in view. Item keys name one
 * request or reply, so a mark left behind can never hide a later item; this only keeps the store
 * small.
 */
export function pruneZenHandled(liveKeys: ReadonlySet<string>, inView: string | null) {
  const { handled, answering } = useZenStore.getState();
  const keep = (marks: Readonly<Record<string, true>>) => {
    const stale = Object.keys(marks).filter((key) => key !== inView && !liveKeys.has(key));
    if (stale.length === 0) return marks;
    const next = { ...marks };
    for (const key of stale) delete next[key];
    return next;
  };
  const nextHandled = keep(handled);
  const nextAnswering = keep(answering);
  if (nextHandled !== handled || nextAnswering !== answering)
    useZenStore.setState({ handled: nextHandled, answering: nextAnswering });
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
  useZenStore.setState((state) => ({ dock: { ...state.dock, [key]: text } }));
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

/** The pinned notes of an item as one message for its agent, or null when there are none. */
export function zenPinsMessage(pins: ReadonlyArray<ZenPin>): string | null {
  if (pins.length === 0) return null;
  const lines = pins.map((pin, index) => {
    const where = [pin.pageTitle, pin.stateTitle].filter(Boolean).join(", ");
    const spot = pin.label ? ` at "${pin.label}"` : ` at ${pin.x}, ${pin.y}`;
    return `${index + 1}. ${where}${spot}: ${pin.note.trim() || "(no note)"}`;
  });
  return ["Notes pinned on the pages:", ...lines].join("\n");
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
