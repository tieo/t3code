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
  /** An answer given and not yet confirmed. */
  readonly givenSent: ZenSentCard | null;
  /** The last answer the machine confirmed. */
  readonly sent: ZenSentCard | null;
  /** The sent card is in view in place of the queue's. */
  readonly viewingSent: boolean;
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
  givenSent: null,
  sent: null,
  viewingSent: false,
}));

// The machine confirms an answer by recording its undo; the card given just before becomes the
// one Back shows, with the time of the confirmation.
useZenStore.subscribe((state, previous) => {
  const undo = state.machine.undo;
  if (undo === null || undo.id === previous.machine.undo?.id) return;
  if ((undo.action !== "answered" && undo.action !== "replied") || state.givenSent === null) return;
  useZenStore.setState({
    sent: { ...state.givenSent, at: new Date().toISOString() },
    givenSent: null,
    viewingSent: false,
  });
});

let runner: ((effect: ZenEffect) => void) | null = null;
let waiting: ZenEffect[] = [];

/** Runs one event through Zen's machine and hands what it returned to the effect runner. */
export function dispatchZen(event: ZenEvent) {
  const { state, effects } = zenReduce(useZenStore.getState().machine, event, {
    now: Date.now(),
    newId: randomUUID,
  });
  useZenStore.setState({ machine: state });
  for (const effect of effects) {
    if (runner === null) waiting.push(effect);
    else runner(effect);
  }
}

/** Registers the one runner of Zen's effects; effects returned before it registered run now. */
export function setZenRunner(run: (effect: ZenEffect) => void) {
  runner = run;
  const queued = waiting;
  waiting = [];
  for (const effect of queued) run(effect);
  return () => {
    if (runner === run) runner = null;
  };
}

export function setZenPart(requestId: string, part: number) {
  useZenStore.setState((state) => ({ parts: { ...state.parts, [requestId]: part } }));
}

export function setZenFocusPin(focusPin: string | null) {
  useZenStore.setState({ focusPin });
}

export function setZenActiveQuestion(requestId: string, index: number) {
  useZenStore.setState((state) => ({
    activeQuestion: { ...state.activeQuestion, [requestId]: index },
  }));
}

/** Notes the answer being given, so the card can come back as sent once the machine confirms it. */
export function giveZenSent(card: ZenSentCard) {
  useZenStore.setState({ givenSent: card });
}

export function setZenViewingSent(viewingSent: boolean) {
  useZenStore.setState({ viewingSent });
}
