import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import { create } from "zustand";

import { randomUUID } from "~/lib/utils";
import {
  zenMachine,
  zenReduce,
  type ZenEffect,
  type ZenEvent,
  type ZenMachine,
} from "./zenMachine";

/** What he answered or replied, kept once the machine confirms it, so Back can show it as sent. */
export interface ZenSentCard {
  readonly item: ZenItem;
  readonly kind: "answer" | "reply";
  /** Each question with the answer given; a reply has one line with no question. */
  readonly lines: ReadonlyArray<{ readonly question: string | null; readonly answer: string }>;
  /** When the machine confirmed it; null while it is only given. */
  readonly at: string | null;
}

interface ZenState {
  readonly machine: ZenMachine;
  /** Which question of a message the phone shows, by request id. */
  readonly parts: Readonly<Record<string, number>>;
  /** The pin whose note field takes focus when it shows. */
  readonly focusPin: string | null;
  /** The open question of a request with several, by request id; unset means the first unanswered. */
  readonly activeQuestion: Readonly<Record<string, number>>;
  /** Answers given and not yet confirmed, by item key. */
  readonly given: Readonly<Record<string, ZenSentCard>>;
  /** Answers the machine confirmed, by item key. */
  readonly sent: Readonly<Record<string, ZenSentCard>>;
  /** The item key of the last confirmed answer: the card Back shows. */
  readonly lastSent: string | null;
  /** The sent card is in view in place of the queue's. */
  readonly viewingSent: boolean;
  /** When the card in view last changed, in epoch milliseconds. */
  readonly shownAt: number;
}

// Names this window's sends and entries, so it keeps trying its own while other windows wait
// them out, and takes back only what it queued.
const WINDOW_ID: string = randomUUID();

/**
 * Whether what the user gives while a machine is unreachable waits on this device, and a closing
 * page hands what it has not stored to the next. Off, Zen offers nothing while a machine is
 * unreachable.
 */
export const ZEN_OFFLINE = true;

/** Module state, so a trip to a thread and back finds Zen as it was left. */
export const useZenStore = create<ZenState>(() => ({
  machine: zenMachine(WINDOW_ID, { offline: ZEN_OFFLINE }),
  parts: {},
  focusPin: null,
  activeQuestion: {},
  given: {},
  sent: {},
  lastSent: null,
  viewingSent: false,
  shownAt: 0,
}));

useZenStore.subscribe((state, previous) => {
  if (state.machine.view.current?.key !== previous.machine.view.current?.key)
    useZenStore.setState({ shownAt: Date.now() });
});

// The machine confirms an answer by recording its undo under the item it was given on; that
// item's card becomes the one Back shows, with the time of the confirmation.
useZenStore.subscribe((state, previous) => {
  const undo = state.machine.undo;
  if (undo === null || undo.id === previous.machine.undo?.id) return;
  if (undo.action !== "answered" && undo.action !== "replied") return;
  const card = undo.itemKey === null ? undefined : state.given[undo.itemKey];
  if (card === undefined || undo.itemKey === null) return;
  const { [undo.itemKey]: _taken, ...given } = state.given;
  useZenStore.setState({
    sent: { ...state.sent, [undo.itemKey]: { ...card, at: new Date().toISOString() } },
    given,
    lastSent: undo.itemKey,
    viewingSent: false,
  });
});

export function setZenActiveQuestion(requestId: string, index: number) {
  useZenStore.setState((state) => ({
    activeQuestion: { ...state.activeQuestion, [requestId]: index },
  }));
}

/** Notes the answer being given, so the card can come back as sent once the machine confirms it. */
export function giveZenSent(card: ZenSentCard) {
  useZenStore.setState((state) => ({ given: { ...state.given, [card.item.key]: card } }));
}

export function setZenViewingSent(viewingSent: boolean) {
  useZenStore.setState({ viewingSent });
}

/** The card Back shows: the last answer the machine confirmed. */
export function zenLastSent(): ZenSentCard | null {
  const state = useZenStore.getState();
  return state.lastSent === null ? null : (state.sent[state.lastSent] ?? null);
}
