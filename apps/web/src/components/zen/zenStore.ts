import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { create } from "zustand";

import type { ZenUndoAction } from "./ZenControls";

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
  /** Answers in progress, by request id, so leaving an item and coming back keeps them. */
  readonly drafts: Readonly<Record<string, Record<string, PendingUserInputDraftAnswer>>>;
  /** Which question of a message the phone shows, by request id. */
  readonly parts: Readonly<Record<string, number>>;
  /** Text in the dock, by item key. */
  readonly dock: Readonly<Record<string, string>>;
  readonly lastUndo: ZenUndo | null;
}

/** Module state, so a trip to a thread and back finds Zen as it was left. */
export const useZenStore = create<ZenState>(() => ({
  currentKey: null,
  handled: {},
  drafts: {},
  parts: {},
  dock: {},
  lastUndo: null,
}));

export function setZenCurrent(key: string | null) {
  useZenStore.setState({ currentKey: key });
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

/** Forgets handled marks for items the server no longer lists, so a returning item shows again. */
export function pruneZenHandled(liveKeys: ReadonlySet<string>) {
  const { handled } = useZenStore.getState();
  const stale = Object.keys(handled).filter((key) => !liveKeys.has(key));
  if (stale.length === 0) return;
  const next = { ...handled };
  for (const key of stale) delete next[key];
  useZenStore.setState({ handled: next });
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

let undoId = 0;
export function setZenUndo(action: ZenUndoAction, undo: (() => Promise<void>) | null) {
  undoId += 1;
  useZenStore.setState({ lastUndo: { id: undoId, action, undo } });
  return undoId;
}

export function clearZenUndo(id: number) {
  if (useZenStore.getState().lastUndo?.id === id) useZenStore.setState({ lastUndo: null });
}
