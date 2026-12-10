import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import type { ScopedThreadRef } from "@t3tools/contracts";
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
  readonly lines: ReadonlyArray<{
    readonly question: string | null;
    readonly answer: string;
    /** The options he chose from, so a correction can offer them again. */
    readonly choices?: ReadonlyArray<string>;
  }>;
  /** When the machine confirmed it; null while it is only given. */
  readonly at: string | null;
}

export interface ZenStoreState {
  readonly machine: ZenMachine;
  /** The pin whose note field takes focus when it shows. */
  readonly focusPin: string | null;
  /** The open question of a request with several, by request id; unset means the first unanswered. */
  readonly activeQuestion: Readonly<Record<string, number>>;
  /** The follow-up he is writing on a card: its item and the words he selected, if any. */
  readonly followUp: { readonly itemKey: string; readonly quote: string | null } | null;
  /** The follow-up he asked on a card, by item key, until its answer lands. */
  readonly asked: Readonly<Record<string, { readonly text: string; readonly at: string }>>;
  /** The choices he made on a digest's questions, by item key, and the question he is on. */
  readonly digestPicks: Readonly<
    Record<string, { readonly picks: Readonly<Record<string, string>>; readonly active: number }>
  >;
  /** Answers given and not yet confirmed, by item key. */
  readonly given: Readonly<Record<string, ZenSentCard>>;
  /** Answers the machine confirmed, by item key. */
  readonly sent: Readonly<Record<string, ZenSentCard>>;
  /** The item key of the last confirmed answer: the card Back shows. */
  readonly lastSent: string | null;
  /** The sent card is in view in place of the queue's. */
  readonly viewingSent: boolean;
  /** A session the board asked the card in view to write to; goes when another card is shown. */
  readonly atTarget: ScopedThreadRef | null;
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
export const useZenStore = create<ZenStoreState>(() => ({
  machine: zenMachine(WINDOW_ID, { offline: ZEN_OFFLINE }),
  focusPin: null,
  activeQuestion: {},
  followUp: null,
  asked: {},
  digestPicks: {},
  given: {},
  sent: {},
  lastSent: null,
  viewingSent: false,
  atTarget: null,
  shownAt: 0,
}));

useZenStore.subscribe((state, previous) => {
  if (state.machine.view.current?.key !== previous.machine.view.current?.key)
    useZenStore.setState({ shownAt: Date.now(), atTarget: null });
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
  useZenStore.setState((state) => ({ given: { ...state.given, [card.item.key]: card } }));
}

/** Asks the card in view to open its @ reply to this session. */
export function setZenAtTarget(atTarget: ScopedThreadRef | null) {
  useZenStore.setState({ atTarget });
}

export function setZenViewingSent(viewingSent: boolean) {
  useZenStore.setState({ viewingSent });
}

/** The card Back shows: the last answer the machine confirmed. */
export function zenLastSent(): ZenSentCard | null {
  const state = useZenStore.getState();
  return state.lastSent === null ? null : (state.sent[state.lastSent] ?? null);
}

/** Records his choice on a digest question and moves to the next one still open. */
export function setZenDigestPick(
  itemKey: string,
  questionIds: ReadonlyArray<string>,
  questionId: string,
  label: string,
) {
  useZenStore.setState((state) => {
    const picks = { ...state.digestPicks[itemKey]?.picks, [questionId]: label };
    const at = questionIds.indexOf(questionId);
    const open = questionIds.findIndex((id, index) => index > at && picks[id] === undefined);
    const wrapped = questionIds.findIndex((id) => picks[id] === undefined);
    const active = open !== -1 ? open : wrapped !== -1 ? wrapped : questionIds.length - 1;
    return { digestPicks: { ...state.digestPicks, [itemKey]: { picks, active } } };
  });
}

export function setZenDigestActive(itemKey: string, active: number) {
  useZenStore.setState((state) => ({
    digestPicks: {
      ...state.digestPicks,
      [itemKey]: { picks: state.digestPicks[itemKey]?.picks ?? {}, active },
    },
  }));
}

/** Opens a follow-up on the card; the words he had selected are quoted in it. */
export function enterZenFollowUp(itemKey: string, quote: string | null) {
  useZenStore.setState({ followUp: { itemKey, quote } });
}

export function leaveZenFollowUp() {
  useZenStore.setState({ followUp: null });
}

/** Notes the follow-up he asked, so the card shows it waiting. The card itself does not change. */
export function markZenAsked(itemKey: string, text: string, at: string) {
  useZenStore.setState((state) => ({ asked: { ...state.asked, [itemKey]: { text, at } } }));
}
