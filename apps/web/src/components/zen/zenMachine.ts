// Zen's decisions, one function of a window's state and an event: what Zen shows, what it sends,
// and what it keeps on the device. Components only dispatch events and run the effects returned;
// the model test drives this same function.
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import { threadOutboxRetryDelayMs } from "@t3tools/client-runtime/state/thread-outbox";
import {
  seedUserInputDraftAnswers,
  type PendingThreadRequests,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import {
  CommandId,
  MessageId,
  type ProviderApprovalDecision,
  type ProviderInteractionMode,
  type RuntimeMode,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import {
  resolveZenSections,
  resolveZenShown,
  sameZenSections,
  shownZenSections,
  visibleZenItems,
  zenActiveSection,
  zenAnsweredHere,
  zenAnswerHides,
  zenDockSection,
  zenFollowingKey,
  zenPinsMessage,
  zenRequestMark,
  zenThreadKey,
  ZEN_MAX_PINS,
  type ZenAnswer,
  type ZenCommandState,
  type ZenPin,
  type ZenRequestOutcome,
  type ZenSection,
  type ZenShown,
} from "./zen.logic";
import {
  canTakeBackZenOutbox,
  dropZenOutboxEntry,
  dropZenOutboxEntryWithNotes,
  isZenOutboxBegun,
  isZenOutboxSentElsewhere,
  joinZenOutbox,
  NO_ZEN_OUTBOX_PENDING,
  putZenOutboxEntry,
  queueZenOutboxEntry,
  readStoredZenOutbox,
  staleZenOutboxSettled,
  takeBackZenOutboxEntry,
  writeZenOutbox,
  zenOutboxAnswerId,
  zenOutboxBeginSend,
  zenOutboxDue,
  zenOutboxNotesAfter,
  type ZenOutboxEntries,
  type ZenOutboxEntry,
  type ZenOutboxNotes,
  type ZenOutboxPending,
  type ZenOutboxStorage,
} from "./zenOutbox";

export type ZenUndoAction = "answered" | "replied" | "done" | "kept" | "snoozed" | "closed";

/** How a command ended: it landed, it may have landed, or the machine refused it. */
export type ZenOutcome = "ok" | "unknown" | "refused";

/** What Zen needs of a thread beyond its queue item. */
export interface ZenThreadInfo {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The thread's shell names a pending request, snoozed or not. */
  readonly waiting: boolean;
  readonly snoozed: boolean;
}

/** Pins kept for one request, or for an item's reply when `requestId` is null. */
export interface ZenPinSet {
  readonly thread: ScopedThreadRef;
  readonly requestId: string | null;
  readonly pins: ReadonlyArray<ZenPin>;
}

/** The view the user acted from, so Zen moves on from what they saw. */
interface ZenFrom {
  readonly items: ReadonlyArray<ZenItem>;
  readonly index: number;
  readonly keptShown: boolean;
  readonly currentKey: string | null;
  readonly moves: number;
}

/** An item the user is closing here: snoozed, read, kept, or replied to. */
export interface ZenClosing {
  readonly thread: string;
  /** Each command closing it, or outbox entry of a reply given offline, and whether it settled. */
  readonly commands: Readonly<Record<string, boolean>>;
  /** The item as the user saw it at each command; any change since means the server moved on. */
  readonly revisions: Readonly<Record<string, string>>;
}

type ZenCommand =
  | {
      readonly kind: "answer";
      readonly mark: string;
      readonly thread: ScopedThreadRef;
      readonly requestId: string;
      readonly clearsDraft: boolean;
      readonly pinKey: string;
      readonly pins: ZenPinSet | null;
      /** The pins go after the answer as their own message; otherwise they are in its text. */
      readonly notesAfter: boolean;
      readonly dockKey: string | null;
      readonly advance: ZenFrom | null;
    }
  | { readonly kind: "notes"; readonly key: string; readonly pins: ZenPinSet }
  | {
      readonly kind: "reply";
      readonly itemKey: string;
      readonly dockKey: string;
      readonly pins: ZenPinSet | null;
      readonly staysOpen: boolean;
      readonly advance: ZenFrom | null;
    }
  | { readonly kind: "outbox"; readonly entry: ZenOutboxEntry };

/** A Done, Keep or Remind this window gave, kept until its send settles. */
type ZenLeaving =
  | {
      readonly kind: "read";
      readonly item: ZenItem;
      readonly keep: boolean;
      readonly pins: ZenPinSet | null;
      readonly from: ZenFrom;
    }
  | { readonly kind: "snooze"; readonly itemKey: string; readonly from: ZenFrom };

/** What the user did with an item that the server refused, shown on its card. */
export interface ZenLeaveFailure {
  readonly action: "done" | "keep" | "snooze";
  readonly message: string | null;
}

export interface ZenCard {
  readonly key: string | null;
  readonly thread: ScopedThreadRef | null;
  /** The thread's pending requests as last heard, null until heard. */
  readonly pending: PendingThreadRequests | null;
  readonly outcomes: ReadonlyMap<string, ZenRequestOutcome>;
  /** Every section the card knew since it showed, those an answer from here hides included. */
  readonly known: ReadonlyArray<ZenSection>;
  /** What the card shows of them. */
  readonly sections: ReadonlyArray<ZenSection>;
}

export interface ZenOutboxState {
  readonly entries: ZenOutboxEntries;
  readonly pending: ZenOutboxPending;
  readonly storeFailed: boolean;
  /** Entries this window is sending, by id, with the command id sent. */
  readonly inFlight: Readonly<Record<string, string>>;
  /** When this window tries an entry again, after a send that may not have landed. */
  readonly retryAt: Readonly<Record<string, number>>;
  readonly attempts: Readonly<Record<string, number>>;
}

export interface ZenUndoState {
  readonly id: number;
  readonly action: ZenUndoAction;
  /** Null when the action has no way back, such as an answer the agent already has. */
  readonly revert: ZenEffect | null;
  readonly itemKey: string | null;
}

export interface ZenViewState {
  readonly items: ReadonlyArray<ZenItem>;
  readonly current: ZenItem | null;
  readonly index: number;
  /** The item in view left the list without an action from here and stays to say how it ended. */
  readonly keptShown: boolean;
}

export interface ZenMachine {
  readonly windowId: string;
  /** Every item the server lists, those being closed here included. */
  readonly queue: ReadonlyArray<ZenItem>;
  readonly heardQueue: boolean;
  readonly threads: ReadonlyMap<string, ZenThreadInfo>;
  readonly connected: ReadonlySet<string>;
  readonly currentKey: string | null;
  /** How often the user went to another item, so a send landing later moves nobody who did. */
  readonly moves: number;
  readonly shown: ZenShown | null;
  readonly view: ZenViewState;
  readonly card: ZenCard;
  /** Cards shown a moment ago, so one shown again keeps how its requests ended. */
  readonly recentCards: ReadonlyArray<ZenCard>;
  readonly closing: Readonly<Record<string, ZenClosing>>;
  /** The section the user is in on each card, by thread key. */
  readonly chosen: Readonly<Record<string, string>>;
  /** Answers given here, by the mark of their request. */
  readonly answers: Readonly<Record<string, ZenAnswer>>;
  readonly commands: Readonly<Record<string, ZenCommand>>;
  readonly drafts: Readonly<Record<string, Readonly<Record<string, PendingUserInputDraftAnswer>>>>;
  /** Text in the dock, by the request it answers (or the item, for a reply). */
  readonly dock: Readonly<Record<string, string>>;
  readonly pins: Readonly<Record<string, ZenPinSet>>;
  readonly outbox: ZenOutboxState;
  readonly undo: ZenUndoState | null;
  /** Done, Keep and Remind given here, by command id, until their send settles. */
  readonly leaving: Readonly<Record<string, ZenLeaving>>;
  /** The last of those the server refused, by item key, until the user acts on the item again. */
  readonly failed: Readonly<Record<string, ZenLeaveFailure>>;
  /** Items whose Done, Keep or Remind from here landed, with their thread: once off the list,
   * they are not kept in view. */
  readonly left: Readonly<Record<string, string>>;
}

export interface ZenMessage {
  readonly text: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export type ZenToast =
  | { readonly kind: "lost" }
  | { readonly kind: "store-failed" }
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "unsent";
      readonly entry: "answer" | "message";
      readonly thread: ScopedThreadRef;
      readonly kept: boolean;
      readonly message: string | null;
    }
  | { readonly kind: "pins-moved"; readonly thread: ScopedThreadRef };

export type ZenEffect =
  | {
      readonly type: "respond";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly requestId: RuntimeRequestId;
      readonly answers: Readonly<Record<string, PendingUserInputAnswer>>;
      readonly outbox: boolean;
    }
  | {
      readonly type: "decide";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly requestId: RuntimeRequestId;
      readonly decision: ProviderApprovalDecision;
    }
  | {
      readonly type: "feedback";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly approval: ThreadPendingApproval;
      readonly text: string;
    }
  | {
      readonly type: "message";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly messageId: MessageId;
      readonly message: ZenMessage;
      readonly outbox: boolean;
      /** Pinned notes kept under this key, which a failed send offers to send again. */
      readonly notesKey: string | null;
    }
  | {
      readonly type: "snooze";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly until: string;
      readonly outbox: true;
    }
  | {
      readonly type: "read";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly keep: boolean;
      readonly readAt: string | null;
      readonly openItems: Extract<ZenOutboxEntry, { kind: "read" }>["openItems"];
      /** Sent first, so a note that fails keeps the item open with its pins. */
      readonly notes: ZenOutboxNotes | null;
      readonly outbox: true;
    }
  | { readonly type: "reopen"; readonly item: ZenItem; readonly keep: boolean }
  | { readonly type: "composer"; readonly thread: ScopedThreadRef; readonly text: string }
  | { readonly type: "toast"; readonly toast: ZenToast }
  /** Dispatch a tick at this time, for a send to try again. */
  | { readonly type: "wake"; readonly at: number };

export type ZenEvent =
  | {
      readonly type: "queue";
      readonly items: ReadonlyArray<ZenItem>;
      readonly threads: ReadonlyMap<string, ZenThreadInfo>;
    }
  | {
      readonly type: "detail";
      readonly thread: ScopedThreadRef;
      readonly pending: PendingThreadRequests | null;
      readonly outcomes: ReadonlyMap<string, ZenRequestOutcome>;
    }
  | { readonly type: "connected"; readonly environmentIds: ReadonlySet<string> }
  | { readonly type: "storage" }
  | {
      readonly type: "settled";
      readonly commandId: string;
      readonly outcome: ZenOutcome;
      readonly message?: string | null;
      /** A read whose pinned notes went out before a later step failed. */
      readonly notesSent?: boolean;
    }
  | { readonly type: "tick" }
  | { readonly type: "thread-undone"; readonly thread: ScopedThreadRef }
  | { readonly type: "go"; readonly key: string }
  /** Leaves the item in view for the one after it. */
  | { readonly type: "next" }
  | { readonly type: "step"; readonly direction: 1 | -1 }
  | { readonly type: "choose"; readonly requestId: string }
  | {
      readonly type: "toggle";
      readonly requestId: string;
      readonly questionId: string;
      readonly value: string;
    }
  | {
      readonly type: "custom";
      readonly requestId: string;
      readonly questionId: string;
      readonly text: string;
    }
  | { readonly type: "send-answer"; readonly requestId: string }
  /** A number key, 1 for the first option. */
  | { readonly type: "key"; readonly digit: number }
  | {
      readonly type: "decide";
      readonly requestId: string;
      readonly decision: ProviderApprovalDecision;
    }
  | { readonly type: "dock-text"; readonly text: string }
  | { readonly type: "dock-send" }
  | { readonly type: "pin-add"; readonly pin: Omit<ZenPin, "note"> }
  | { readonly type: "pin-note"; readonly key: string; readonly id: string; readonly note: string }
  | { readonly type: "pin-remove"; readonly key: string; readonly id: string }
  | { readonly type: "send-notes"; readonly key: string }
  | { readonly type: "snooze"; readonly until: string }
  | { readonly type: "done" }
  | { readonly type: "keep" }
  | { readonly type: "undo" }
  | { readonly type: "undo-expired"; readonly id: number }
  | { readonly type: "take-back"; readonly id: string };

/** What a step reads of the world: the device's storage, the clock, and fresh ids. */
export interface ZenIo {
  readonly storage: ZenOutboxStorage | null;
  readonly now: number;
  readonly newId: () => string;
}

const NO_OUTCOMES: ReadonlyMap<string, ZenRequestOutcome> = new Map();
const RECENT_CARDS = 8;

export function zenMachine(windowId: string, entries: ZenOutboxEntries): ZenMachine {
  return {
    windowId,
    queue: [],
    heardQueue: false,
    threads: new Map(),
    connected: new Set(),
    currentKey: null,
    moves: 0,
    shown: null,
    view: { items: [], current: null, index: 0, keptShown: false },
    card: {
      key: null,
      thread: null,
      pending: null,
      outcomes: NO_OUTCOMES,
      known: [],
      sections: [],
    },
    recentCards: [],
    closing: {},
    chosen: {},
    answers: {},
    commands: {},
    drafts: {},
    dock: {},
    pins: {},
    outbox: {
      entries,
      pending: NO_ZEN_OUTBOX_PENDING,
      storeFailed: false,
      inFlight: {},
      retryAt: {},
      attempts: {},
    },
    undo: null,
    leaving: {},
    failed: {},
    left: {},
  };
}

interface Ctx {
  s: ZenMachine;
  readonly io: ZenIo;
  readonly effects: ZenEffect[];
}

const iso = (ms: number) => new Date(ms).toISOString();
const markOf = (thread: ScopedThreadRef, requestId: string) =>
  zenRequestMark(thread.environmentId, requestId);
const without = <T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const next = { ...record };
  delete next[key];
  return next;
};
const newCommandId = (ctx: Ctx) => CommandId.make(ctx.io.newId());

function patch(ctx: Ctx, next: Partial<ZenMachine>) {
  ctx.s = { ...ctx.s, ...next };
}

function setCommandState(
  ctx: Ctx,
  mark: string,
  thread: string,
  commandId: string,
  state: ZenCommandState | null,
) {
  const current = ctx.s.answers[mark];
  if (state === null && current?.commands[commandId] === undefined) return;
  const commands = { ...current?.commands };
  if (state === null) delete commands[commandId];
  else commands[commandId] = state;
  patch(ctx, {
    answers:
      Object.keys(commands).length === 0
        ? without(ctx.s.answers, mark)
        : { ...ctx.s.answers, [mark]: { thread: current?.thread ?? thread, commands } },
  });
}

function setOutbox(ctx: Ctx, next: Partial<ZenOutboxState>) {
  patch(ctx, { outbox: { ...ctx.s.outbox, ...next } });
}

/** One change to the stored outbox; false when the device could not store it. */
function writeOutbox(
  ctx: Ctx,
  apply: (entries: ZenOutboxEntries) => ZenOutboxEntries,
  options?: { readonly forget?: boolean },
): boolean {
  const before = ctx.s.outbox;
  const write = writeZenOutbox(
    ctx.io.storage,
    apply,
    ctx.io.storage === null ? { put: before.entries, removed: {} } : before.pending,
    { ...options, now: iso(ctx.io.now) },
  );
  setOutbox(ctx, { entries: write.entries, pending: write.pending, storeFailed: write.failed });
  lostEntries(ctx, write.lost);
  if (write.failed && !before.storeFailed)
    ctx.effects.push({ type: "toast", toast: { kind: "store-failed" } });
  return !write.failed;
}

/** Moves text given offline that can no longer go out to its thread's message box. */
function keepText(ctx: Ctx, entries: ReadonlyArray<ZenOutboxEntry>): boolean {
  let kept = false;
  for (const entry of entries) {
    if ((entry.kind !== "answer" && entry.kind !== "message") || entry.text === undefined) continue;
    ctx.effects.push({
      type: "composer",
      thread: { environmentId: entry.environmentId, threadId: entry.threadId },
      text: entry.text,
    });
    kept = true;
  }
  return kept;
}

/** An item's closing with one more command closing it, as the user sees the item now. */
function closingWith(
  flag: ZenClosing | undefined,
  thread: string,
  commandId: string,
  revision: string,
): ZenClosing {
  return {
    thread,
    commands: { ...flag?.commands, [commandId]: false },
    revisions: { ...flag?.revisions, [commandId]: revision },
  };
}

/** A closing command that did not land closes nothing; the item opens once none is left. */
function dropClosingOf(ctx: Ctx, commandId: string) {
  if (!Object.values(ctx.s.closing).some((flag) => commandId in flag.commands)) return;
  patch(ctx, {
    closing: Object.fromEntries(
      Object.entries(ctx.s.closing).flatMap(([key, flag]) => {
        if (!(commandId in flag.commands)) return [[key, flag]];
        const commands = without(flag.commands, commandId);
        const revisions = without(flag.revisions, commandId);
        return Object.keys(commands).length === 0 ? [] : [[key, { ...flag, commands, revisions }]];
      }),
    ),
  });
}

/** Another window's stored entry took the place of what this window gave offline. */
function lostEntries(ctx: Ctx, lost: ReadonlyArray<ZenOutboxEntry>) {
  if (lost.length === 0) return;
  for (const entry of lost) {
    if (entry.kind === "answer") {
      const mark = zenRequestMark(entry.environmentId, entry.requestId);
      const state = ctx.s.answers[mark]?.commands[entry.commandId];
      // One tried already may have landed; only one never tried is gone for good.
      if (state !== "landed")
        setCommandState(
          ctx,
          mark,
          zenThreadKey({ environmentId: entry.environmentId, threadId: entry.threadId }),
          entry.commandId,
          state === undefined || state === "waiting" ? null : "unsure",
        );
    }
    dropClosingOf(ctx, entry.commandId);
  }
  keepText(ctx, lost);
  ctx.effects.push({ type: "toast", toast: { kind: "lost" } });
}

function takePins(ctx: Ctx, key: string): ZenPinSet | null {
  const set = ctx.s.pins[key];
  if (set === undefined) return null;
  patch(ctx, { pins: without(ctx.s.pins, key) });
  return set;
}

function returnPins(ctx: Ctx, key: string, set: ZenPinSet | null) {
  if (set === null || set.pins.length === 0) return;
  const kept = ctx.s.pins[key]?.pins ?? [];
  patch(ctx, { pins: { ...ctx.s.pins, [key]: { ...set, pins: [...set.pins, ...kept] } } });
}

const messageOf = (ctx: Ctx, thread: ScopedThreadRef, text: string): ZenMessage | null => {
  const info = ctx.s.threads.get(zenThreadKey(thread));
  return info === undefined
    ? null
    : { text, runtimeMode: info.runtimeMode, interactionMode: info.interactionMode };
};

/** Queues a message to a thread; the entry, or null when it did not take. */
function queueMessage(
  ctx: Ctx,
  input: {
    readonly thread: ScopedThreadRef;
    readonly itemKey: string;
    readonly text: string;
    readonly after: string | null;
    readonly pins: { readonly key: string; readonly set: ZenPinSet } | null;
  },
): ZenOutboxEntry | null {
  const message = messageOf(ctx, input.thread, input.text);
  if (message === null) return null;
  const messageId = MessageId.make(ctx.io.newId());
  const entry: ZenOutboxEntry = {
    id: `message:${messageId}`,
    commandId: newCommandId(ctx),
    kind: "message",
    environmentId: input.thread.environmentId,
    threadId: input.thread.threadId,
    itemKey: input.itemKey,
    queuedAt: iso(ctx.io.now),
    queuedBy: ctx.s.windowId,
    messageId,
    text: message.text,
    runtimeMode: message.runtimeMode,
    interactionMode: message.interactionMode,
    ...(input.after === null ? {} : { after: input.after }),
    ...(input.pins === null
      ? {}
      : {
          pins: {
            key: input.pins.key,
            requestId: input.pins.set.requestId,
            pins: input.pins.set.pins,
          },
        }),
  };
  writeOutbox(ctx, (entries) => queueZenOutboxEntry(entries, entry));
  return ctx.s.outbox.entries[entry.id]?.commandId === entry.commandId ? entry : null;
}

/** Offline, a request's pins wait as a message to its thread, sent after its answer. */
function queueNotes(ctx: Ctx, key: string, after: string | null, itemKey: string) {
  const set = takePins(ctx, key);
  if (set === null) return;
  const text = zenPinsMessage(set.pins);
  if (text === null) return;
  if (queueMessage(ctx, { thread: set.thread, itemKey, text, after, pins: { key, set } }) === null)
    returnPins(ctx, key, set);
}

/** Sends the pins kept under a key to their thread: now when its machine answers, else queued. */
function sendNotes(ctx: Ctx, key: string) {
  const set = ctx.s.pins[key];
  if (set === undefined) return;
  const text = zenPinsMessage(set.pins);
  if (text === null) return;
  if (!ctx.s.connected.has(set.thread.environmentId)) {
    queueNotes(ctx, key, null, itemKeyOf(ctx, set.thread));
    return;
  }
  const message = messageOf(ctx, set.thread, text);
  if (message === null) return;
  takePins(ctx, key);
  const commandId = newCommandId(ctx);
  patch(ctx, { commands: { ...ctx.s.commands, [commandId]: { kind: "notes", key, pins: set } } });
  ctx.effects.push({
    type: "message",
    commandId,
    thread: set.thread,
    messageId: MessageId.make(ctx.io.newId()),
    message,
    outbox: false,
    notesKey: key,
  });
}

/** Pins whose request went without them being sent move to the thread's message box. */
function movePinsToComposer(ctx: Ctx, key: string) {
  const set = takePins(ctx, key);
  if (set === null) return;
  const text = zenPinsMessage(set.pins);
  if (text !== null) ctx.effects.push({ type: "composer", thread: set.thread, text });
  ctx.effects.push({ type: "toast", toast: { kind: "pins-moved", thread: set.thread } });
}

const itemKeyOf = (ctx: Ctx, thread: ScopedThreadRef) =>
  ctx.s.queue.find((item) => zenThreadKey(item.thread) === zenThreadKey(thread))?.key ??
  `request:${zenThreadKey(thread)}`;

// What the user sees.

const answerOf = (s: ZenMachine, item: ZenItem) =>
  item.requestId === null
    ? undefined
    : s.answers[zenRequestMark(item.thread.environmentId, item.requestId)];

/** An item whose request an answer from here hides, so moving on passes it. */
const answeredItem = (s: ZenMachine, item: ZenItem) => zenAnswerHides(answerOf(s, item));

/** The item's card still shows a request that waits, so an answer to another left it in use. */
/** Text or pins the user left on the card in view for an item, which keep the card in view. */
function cardHasWork(s: ZenMachine, item: ZenItem) {
  const thread = s.card.thread;
  if (s.card.key !== item.key || thread === null) return false;
  const keys = [item.key, ...s.card.known.map((section) => markOf(thread, section.requestId))];
  return keys.some((key) => s.pins[key] !== undefined || s.dock[key] !== undefined);
}

function cardWaits(s: ZenMachine, item: ZenItem) {
  const thread = s.card.thread;
  if (s.card.key !== item.key || thread === null) return false;
  return (
    cardHasWork(s, item) ||
    s.card.known.some(
      (section) =>
        section.ended === null && !zenAnswerHides(s.answers[markOf(thread, section.requestId)]),
    )
  );
}

/** An item the user's own answer took off the list; an item from an older server names no request. */
function takenByAnswer(s: ZenMachine, item: ZenItem) {
  if (item.requestId !== null) return zenAnsweredHere(answerOf(s, item));
  if (item.kind !== "question" && item.kind !== "approval") return false;
  const thread = zenThreadKey(item.thread);
  return Object.values(s.answers).some(
    (answer) => answer.thread === thread && zenAnsweredHere(answer),
  );
}

function fromView(s: ZenMachine): ZenFrom {
  return {
    items: s.view.items,
    index: s.view.index,
    keptShown: s.view.keptShown,
    currentKey: s.currentKey,
    moves: s.moves,
  };
}

function go(ctx: Ctx, key: string | null) {
  if (ctx.s.currentKey === key) return;
  // An item opened again is no longer one the user is closing.
  patch(ctx, {
    currentKey: key,
    closing: key === null ? ctx.s.closing : without(ctx.s.closing, key),
  });
}

/** Leaves the item the user acted on for the one after it as they saw the list. */
function advance(ctx: Ctx, from: ZenFrom) {
  const s = ctx.s;
  if (s.moves !== from.moves) return;
  const live = new Map(s.queue.map((item) => [item.key, item]));
  go(
    ctx,
    zenFollowingKey({
      items: from.items,
      index: from.index,
      keptShown: from.keptShown,
      currentAtAction: from.currentKey,
      currentKey: s.currentKey,
      // An item that left the list since the user saw it is no place to go; one still listed
      // asks what it asks now.
      skip: (item) => {
        const now = live.get(item.key);
        return now === undefined || s.closing[item.key] !== undefined || answeredItem(s, now);
      },
    }),
  );
}

function setUndo(
  ctx: Ctx,
  action: ZenUndoAction,
  revert: ZenEffect | null,
  itemKey: string | null,
) {
  patch(ctx, { undo: { id: (ctx.s.undo?.id ?? 0) + 1, action, revert, itemKey } });
}

const liveSections = (s: ZenMachine) => s.card.sections.filter((section) => section.ended === null);
const cardThreadKey = (s: ZenMachine) =>
  s.card.thread === null ? null : zenThreadKey(s.card.thread);
const online = (s: ZenMachine) =>
  s.card.thread !== null && s.connected.has(s.card.thread.environmentId);

function liveSection(s: ZenMachine, requestId: string) {
  return liveSections(s).find((section) => section.requestId === requestId) ?? null;
}

function choose(ctx: Ctx, requestId: string) {
  const thread = cardThreadKey(ctx.s);
  if (thread === null || liveSection(ctx.s, requestId) === null) return;
  if (ctx.s.chosen[thread] !== requestId)
    patch(ctx, { chosen: { ...ctx.s.chosen, [thread]: requestId } });
}

/** The waiting answer to a request in the outbox, if any. */
function outboxAnswer(s: ZenMachine, thread: ScopedThreadRef, requestId: string) {
  const entry = s.outbox.entries[zenOutboxAnswerId(thread.environmentId, requestId)];
  return entry !== undefined && entry.settled === undefined ? entry : undefined;
}

/** What Zen knows of a request's answer: queued here, fixed once tried, or on its way now. */
export function zenRequestState(s: ZenMachine, thread: ScopedThreadRef, requestId: string) {
  const entry = outboxAnswer(s, thread, requestId);
  const answer = s.answers[markOf(thread, requestId)];
  return {
    queued: entry !== undefined,
    /** Queued by this window and not yet tried, so a second pick takes it back. */
    ownQueued: entry !== undefined && entry.queuedBy === s.windowId && canTakeBackZenOutbox(entry),
    /** A window tried to send the waiting answer: it may land, so it can no longer change. */
    fixed: entry !== undefined && !canTakeBackZenOutbox(entry),
    sending: Object.entries(answer?.commands ?? {}).some(
      ([commandId, state]) => state === "sending" && s.commands[commandId]?.kind === "answer",
    ),
  };
}

function draftsOf(s: ZenMachine, userInput: ThreadPendingUserInput) {
  return seedUserInputDraftAnswers(userInput.questions, { ...s.drafts[userInput.requestId] });
}

function setDraft(
  ctx: Ctx,
  requestId: string,
  questionId: string,
  draft: PendingUserInputDraftAnswer,
) {
  patch(ctx, {
    drafts: { ...ctx.s.drafts, [requestId]: { ...ctx.s.drafts[requestId], [questionId]: draft } },
  });
}

/** Takes back an entry this window queued and no window tried yet, with the notes after it. */
function takeBack(ctx: Ctx, id: string): boolean {
  const entry = ctx.s.outbox.entries[id];
  if (
    entry === undefined ||
    entry.settled !== undefined ||
    entry.queuedBy !== ctx.s.windowId ||
    !canTakeBackZenOutbox(entry)
  )
    return false;
  // The notes after it as stored now, another window's among them.
  const seen = { notes: zenOutboxNotesAfter(ctx.s.outbox.entries, id) };
  writeOutbox(ctx, (entries) => {
    seen.notes = zenOutboxNotesAfter(entries, id);
    return takeBackZenOutboxEntry(entries, id, entry.commandId);
  });
  const taken = [entry, ...seen.notes];
  if (ctx.s.outbox.entries[id]?.commandId === entry.commandId) {
    // Notes kept only in this window left with the write that failed; they stay after their answer.
    const dropped = taken.slice(1).filter((note) => ctx.s.outbox.entries[note.id] === undefined);
    if (dropped.length > 0)
      writeOutbox(ctx, (entries) =>
        dropped.reduce((rest, note) => putZenOutboxEntry(rest, note), entries),
      );
    if (ctx.s.outbox.storeFailed) ctx.effects.push({ type: "toast", toast: { kind: "unchanged" } });
    return false;
  }
  const others: ZenOutboxEntry[] = [];
  for (const gone of taken) {
    const thread = { environmentId: gone.environmentId, threadId: gone.threadId };
    if (gone.kind === "answer")
      setCommandState(
        ctx,
        markOf(thread, gone.requestId),
        zenThreadKey(thread),
        gone.commandId,
        null,
      );
    // Notes another window pinned cannot go back to its pages from here.
    if (gone.kind === "message" && gone.queuedBy !== undefined && gone.queuedBy !== ctx.s.windowId)
      others.push(gone);
    else if (gone.kind === "message" && gone.pins !== undefined)
      returnPins(ctx, gone.pins.key, {
        thread,
        requestId: gone.pins.requestId ?? null,
        pins: gone.pins.pins,
      });
    dropClosingOf(ctx, gone.commandId);
  }
  if (others.length > 0)
    ctx.effects.push({
      type: "toast",
      toast: {
        kind: "unsent",
        entry: "message",
        thread: { environmentId: entry.environmentId, threadId: entry.threadId },
        kept: keepText(ctx, others),
        message: null,
      },
    });
  return true;
}

/** Queues an answer given offline; true when it took. */
function queueAnswer(
  ctx: Ctx,
  userInput: ThreadPendingUserInput,
  answers: Readonly<Record<string, PendingUserInputAnswer>>,
  typed: string,
): boolean {
  const thread = ctx.s.card.thread!;
  const item = ctx.s.view.current!;
  const id = zenOutboxAnswerId(thread.environmentId, userInput.requestId);
  const previous = ctx.s.outbox.entries[id];
  const entry: ZenOutboxEntry = {
    id,
    commandId: newCommandId(ctx),
    kind: "answer",
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    itemKey: item.key,
    requestId: userInput.requestId,
    answers,
    ...(typed.length > 0 ? { text: typed } : {}),
    queuedAt: iso(ctx.io.now),
    queuedBy: ctx.s.windowId,
  };
  const seen: { replaced: ZenOutboxEntry | undefined; others: ZenOutboxEntry[] } = {
    replaced: undefined,
    others: [],
  };
  writeOutbox(ctx, (entries) => {
    const replaced = entries[id];
    seen.replaced = replaced;
    // Notes another window queued after its own answer were written for that answer, not this one.
    seen.others =
      replaced?.queuedBy !== undefined && replaced.queuedBy !== ctx.s.windowId
        ? zenOutboxNotesAfter(entries, id).filter((note) => note.queuedBy === replaced.queuedBy)
        : [];
    const next = queueZenOutboxEntry(entries, entry);
    return next === entries
      ? entries
      : seen.others.reduce((rest, note) => dropZenOutboxEntry(rest, note.id, note.commandId), next);
  });
  if (ctx.s.outbox.entries[id]?.commandId !== entry.commandId) {
    if (previous !== undefined && ctx.s.outbox.storeFailed)
      ctx.effects.push({ type: "toast", toast: { kind: "unchanged" } });
    return false;
  }
  // Text typed for the answer this one replaces, in any window, goes to the message box.
  const replaced = seen.replaced;
  if (replaced?.kind === "answer" && replaced.text !== typed) keepText(ctx, [replaced]);
  if (seen.others.length > 0)
    ctx.effects.push({
      type: "toast",
      toast: {
        kind: "unsent",
        entry: "message",
        thread,
        kept: keepText(ctx, seen.others),
        message: null,
      },
    });
  const mark = markOf(thread, userInput.requestId);
  if (previous !== undefined)
    setCommandState(ctx, mark, zenThreadKey(thread), previous.commandId, null);
  setCommandState(ctx, mark, zenThreadKey(thread), entry.commandId, "waiting");
  return true;
}

/** Starts an answer to a request with its machine connected; its section leaves at once. */
function startAnswer(
  ctx: Ctx,
  section: ZenSection,
  effect: (commandId: CommandId) => ZenEffect,
  options: {
    readonly notesAfter: boolean;
    readonly dockKey: string | null;
    readonly advance: ZenFrom | null;
  },
) {
  const thread = ctx.s.card.thread!;
  const mark = markOf(thread, section.requestId);
  const commandId = newCommandId(ctx);
  setCommandState(ctx, mark, zenThreadKey(thread), commandId, "sending");
  const pinKey = options.dockKey ?? mark;
  const pins = takePins(ctx, pinKey);
  patch(ctx, {
    commands: {
      ...ctx.s.commands,
      [commandId]: {
        kind: "answer",
        mark,
        thread,
        requestId: section.requestId,
        clearsDraft: section.kind === "question",
        pinKey,
        pins,
        notesAfter: options.notesAfter,
        dockKey: options.dockKey,
        advance: options.advance,
      },
    },
  });
  ctx.effects.push(effect(commandId));
}

/** Sends a question's answer as drafted: now when its machine answers, else it waits here. */
function sendAnswer(
  ctx: Ctx,
  section: Extract<ZenSection, { kind: "question" }>,
  drafts: Record<string, PendingUserInputDraftAnswer>,
) {
  const thread = ctx.s.card.thread!;
  const userInput = section.userInput;
  const answers = buildPendingUserInputAnswers(userInput.questions, drafts);
  const state = zenRequestState(ctx.s, thread, section.requestId);
  if (!online(ctx.s)) {
    if (state.fixed) return;
    if (answers === null) {
      takeBack(ctx, zenOutboxAnswerId(thread.environmentId, userInput.requestId));
      return;
    }
    // What was typed is kept should the machine refuse it.
    const typed = userInput.questions
      .map((question) => drafts[question.id]?.customAnswer?.trim() ?? "")
      .filter(Boolean)
      .join("\n\n");
    if (queueAnswer(ctx, userInput, answers, typed))
      queueNotes(
        ctx,
        markOf(thread, section.requestId),
        zenOutboxAnswerId(thread.environmentId, userInput.requestId),
        ctx.s.view.current!.key,
      );
    return;
  }
  if (answers === null || state.sending) return;
  const othersWaiting = liveSections(ctx.s).length > 1;
  const from = fromView(ctx.s);
  startAnswer(
    ctx,
    section,
    (commandId) => ({
      type: "respond",
      commandId,
      thread,
      requestId: userInput.requestId,
      answers,
      outbox: false,
    }),
    { notesAfter: true, dockKey: null, advance: null },
  );
  if (!othersWaiting) advance(ctx, from);
}

function toggle(ctx: Ctx, requestId: string, questionId: string, value: string) {
  const section = liveSection(ctx.s, requestId);
  if (section?.kind !== "question") return;
  // Acting in a section puts the user there, whether or not it takes the pick.
  choose(ctx, requestId);
  const userInput = section.userInput;
  if (userInput.responseCapability === "not_resumable") return;
  const question = userInput.questions.find((entry) => entry.id === questionId);
  if (question === undefined) return;
  const thread = ctx.s.card.thread!;
  const state = zenRequestState(ctx.s, thread, requestId);
  if (state.fixed || state.sending) return;
  const drafts = draftsOf(ctx.s, userInput);
  if (
    state.ownQueued &&
    !question.multiSelect &&
    isPendingUserInputOptionSelected(question, drafts[questionId], value)
  ) {
    // The waiting answer, picked again, is taken back before it goes out.
    takeBack(ctx, zenOutboxAnswerId(thread.environmentId, userInput.requestId));
    setDraft(ctx, requestId, questionId, { customAnswer: "" });
    return;
  }
  const next = togglePendingUserInputOptionSelection(question, drafts[questionId], value);
  setDraft(ctx, requestId, questionId, next);
  if (question.multiSelect || userInput.questions.length > 1) return;
  sendAnswer(ctx, section, { ...drafts, [questionId]: next });
}

/** The question a number key picks an option of: in the section the user is in, the first unpicked. */
export function zenKeyTarget(s: ZenMachine): {
  readonly requestId: string;
  readonly questionId: string;
  readonly options: ReadonlyArray<string>;
} | null {
  const thread = s.card.thread;
  if (thread === null) return null;
  const active = zenActiveSection(s.card.sections, s.chosen[zenThreadKey(thread)] ?? null);
  if (active?.kind !== "question" || active.userInput.responseCapability === "not_resumable")
    return null;
  const state = zenRequestState(s, thread, active.requestId);
  if (state.fixed || state.sending) return null;
  const drafts = draftsOf(s, active.userInput);
  const questions = active.userInput.questions;
  const picked = (question: (typeof questions)[number]) =>
    question.options.some((option) =>
      isPendingUserInputOptionSelected(question, drafts[question.id], option.value ?? option.label),
    );
  const question = questions.find((candidate) => !picked(candidate)) ?? questions.at(-1);
  if (question === undefined || question.options.length === 0) return null;
  return {
    requestId: active.requestId,
    questionId: question.id,
    options: question.options.map((option) => option.value ?? option.label),
  };
}

/** Done or Keep on its way for an item. */
/** A Done, Keep or Remind of an item still to settle: on its way now, or waiting to be sent. */
export function zenLeavePending(
  s: ZenMachine,
  itemKey: string,
  now: number,
): { readonly action: ZenLeaveFailure["action"]; readonly sending: boolean } | null {
  for (const entry of Object.values(s.outbox.entries)) {
    if (entry.itemKey !== itemKey || entry.settled !== undefined) continue;
    if (entry.kind !== "read" && entry.kind !== "snooze") continue;
    const action = entry.kind === "snooze" ? "snooze" : entry.keep ? "keep" : "done";
    const sending =
      s.outbox.inFlight[entry.id] !== undefined || isZenOutboxSentElsewhere(entry, now, s.windowId);
    return { action, sending };
  }
  return null;
}

/** What the dock sent is on its way. */
export const zenDockPending = (s: ZenMachine, dockKey: string) =>
  Object.values(s.commands).some(
    (command) =>
      (command.kind === "answer" || command.kind === "reply") && command.dockKey === dockKey,
  );

/** What the card in view shows and where its dock, pins and keys act. */
export function zenCardView(s: ZenMachine) {
  const item = s.view.current;
  const thread = s.card.thread;
  const sections = s.card.sections;
  const live = sections.filter((section) => section.ended === null);
  const active =
    thread === null ? null : zenActiveSection(sections, s.chosen[zenThreadKey(thread)] ?? null);
  return {
    sections,
    waitingCount: live.length,
    active,
    dockSection: zenDockSection(active),
    dockKey:
      active === null || thread === null ? (item?.key ?? "") : markOf(thread, active.requestId),
    heard: s.card.pending !== null,
  };
}

function dockSend(ctx: Ctx) {
  const s = ctx.s;
  const item = s.view.current;
  const thread = s.card.thread;
  if (item === null || thread === null || s.view.keptShown) return;
  const view = zenCardView(s);
  const dockKey = view.dockKey;
  const section = view.dockSection;
  const typed = (s.dock[dockKey] ?? "").trim();
  const notes = zenPinsMessage(s.pins[dockKey]?.pins ?? []);
  const approval = section?.kind === "approval" ? section.approval : null;
  const userInput = section?.kind === "question" ? section.userInput : null;
  const isOnline = online(s);
  const info = s.threads.get(zenThreadKey(thread));
  const mode =
    approval !== null
      ? "feedback"
      : userInput !== null
        ? "answer"
        : info !== undefined
          ? "reply"
          : null;
  if (mode === null || (typed.length === 0 && notes === null)) return;
  if (!isOnline && mode === "feedback") return;
  if (userInput !== null && zenRequestState(s, thread, userInput.requestId).fixed) return;
  if (
    Object.values(s.commands).some(
      (command) =>
        (command.kind === "answer" || command.kind === "reply") && command.dockKey === dockKey,
    )
  )
    return;
  // Notes alone go to the thread as a message; the request they were pinned for stays open.
  const sendMode = typed.length === 0 ? "reply" : mode;
  // A card that asks keeps its requests open while they load.
  const loading = (item.kind === "question" || item.kind === "approval") && !view.heard;
  const staysOpen = sendMode === "reply" && (view.waitingCount > 0 || loading);
  // Pinned notes travel in the same message as a reply or feedback, and after an answer.
  const inline = sendMode === "answer" ? null : notes;
  const value = [typed, inline].filter(Boolean).join("\n\n");
  const answering = sendMode === "reply" ? null : section;
  const leaves = answering === null ? !staysOpen : view.waitingCount <= 1;
  const from = fromView(s);
  const freeQuestion = userInput?.questions[0] ?? null;
  const freeAnswers =
    sendMode === "answer" && userInput !== null && freeQuestion !== null
      ? buildPendingUserInputAnswers(userInput.questions, {
          [freeQuestion.id]: setPendingUserInputCustomAnswer(freeQuestion, undefined, value),
        })
      : null;
  if (sendMode === "answer" && freeAnswers === null) return;

  if (!isOnline) {
    if (sendMode === "answer") {
      if (!queueAnswer(ctx, userInput!, freeAnswers!, value)) return;
      if (notes !== null)
        queueNotes(
          ctx,
          dockKey,
          zenOutboxAnswerId(thread.environmentId, userInput!.requestId),
          item.key,
        );
    } else {
      const set = inline === null ? null : (ctx.s.pins[dockKey] ?? null);
      const entry = queueMessage(ctx, {
        thread,
        itemKey: item.key,
        text: value,
        after: null,
        pins: set === null ? null : { key: dockKey, set },
      });
      if (entry === null) return;
      if (set !== null) takePins(ctx, dockKey);
      if (!staysOpen) {
        patch(ctx, {
          closing: {
            ...ctx.s.closing,
            [item.key]: closingWith(
              ctx.s.closing[item.key],
              zenThreadKey(thread),
              entry.commandId,
              item.revision,
            ),
          },
        });
        advance(ctx, from);
      }
    }
    patch(ctx, { dock: without(ctx.s.dock, dockKey) });
    return;
  }

  if (sendMode === "answer") {
    startAnswer(
      ctx,
      section!,
      (commandId) => ({
        type: "respond",
        commandId,
        thread,
        requestId: userInput!.requestId,
        answers: freeAnswers!,
        outbox: false,
      }),
      { notesAfter: true, dockKey, advance: leaves ? from : null },
    );
    return;
  }
  if (sendMode === "feedback") {
    startAnswer(
      ctx,
      section!,
      (commandId) => ({ type: "feedback", commandId, thread, approval: approval!, text: value }),
      { notesAfter: false, dockKey, advance: leaves ? from : null },
    );
    return;
  }
  const commandId = newCommandId(ctx);
  const pins = inline === null ? null : takePins(ctx, dockKey);
  patch(ctx, {
    commands: {
      ...ctx.s.commands,
      [commandId]: {
        kind: "reply",
        itemKey: item.key,
        dockKey,
        pins,
        staysOpen,
        advance: leaves ? from : null,
      },
    },
    ...(staysOpen
      ? {}
      : {
          closing: {
            ...ctx.s.closing,
            [item.key]: closingWith(
              ctx.s.closing[item.key],
              zenThreadKey(thread),
              commandId,
              item.revision,
            ),
          },
        }),
  });
  ctx.effects.push({
    type: "message",
    commandId,
    thread,
    messageId: MessageId.make(ctx.io.newId()),
    message: {
      text: value,
      runtimeMode: info!.runtimeMode,
      interactionMode: info!.interactionMode,
    },
    outbox: false,
    notesKey: null,
  });
}

function settleClosing(ctx: Ctx, commandId: string) {
  patch(ctx, {
    closing: Object.fromEntries(
      Object.entries(ctx.s.closing).map(([key, flag]) => [
        key,
        commandId in flag.commands
          ? { ...flag, commands: { ...flag.commands, [commandId]: true } }
          : flag,
      ]),
    ),
  });
}

function retryLater(ctx: Ctx, id: string) {
  const attempt = (ctx.s.outbox.attempts[id] ?? 0) + 1;
  const at = ctx.io.now + threadOutboxRetryDelayMs(attempt);
  setOutbox(ctx, {
    attempts: { ...ctx.s.outbox.attempts, [id]: attempt },
    retryAt: { ...ctx.s.outbox.retryAt, [id]: at },
  });
  ctx.effects.push({ type: "wake", at });
}

/** How a Done, Keep or Remind this window sent ended: it waits again, or it settles for good. */
function settleLeave(
  ctx: Ctx,
  entry: Extract<ZenOutboxEntry, { kind: "read" | "snooze" }>,
  outcome: ZenOutcome,
  message: string | null,
  notesSent: boolean,
  marker: boolean,
) {
  // Another window's word on the same command settled it here already.
  const known = ctx.s.leaving[entry.commandId] === undefined;
  if (outcome === "unknown") {
    // It may have landed: it goes again under its same command id once the machine is back.
    if (!known) retryLater(ctx, entry.id);
    return;
  }
  setOutbox(ctx, { attempts: without(ctx.s.outbox.attempts, entry.id) });
  const settled = outcome === "ok" ? "ok" : "refused";
  writeOutbox(
    ctx,
    (entries) =>
      marker
        ? markSettled(entries, entry, settled, iso(ctx.io.now), notesSent)
        : dropZenOutboxEntry(entries, entry.id, entry.commandId),
    { forget: true },
  );
  leftHere(ctx, entry.commandId, settled, message, notesSent);
}

/** What this window shows once its own Done, Keep or Remind settled, whichever window sent it. */
function leftHere(
  ctx: Ctx,
  commandId: string,
  outcome: "ok" | "refused",
  message: string | null,
  notesSent: boolean,
) {
  const leaving = ctx.s.leaving[commandId];
  if (leaving === undefined) return;
  patch(ctx, { leaving: without(ctx.s.leaving, commandId) });
  const itemKey = leaving.kind === "read" ? leaving.item.key : leaving.itemKey;
  if (outcome === "refused") {
    dropClosingOf(ctx, commandId);
    if (leaving.kind === "read" && !notesSent) returnPins(ctx, itemKey, leaving.pins);
    const action = leaving.kind === "snooze" ? "snooze" : leaving.keep ? "keep" : "done";
    patch(ctx, { failed: { ...ctx.s.failed, [itemKey]: { action, message } } });
    return;
  }
  const item =
    leaving.kind === "read"
      ? leaving.item
      : (leaving.from.items.find((candidate) => candidate.key === itemKey) ??
        ctx.s.queue.find((candidate) => candidate.key === itemKey));
  // Only while the user still holds it: after an undo or a move it is theirs to look at again.
  if (item !== undefined && ctx.s.moves === leaving.from.moves)
    patch(ctx, { left: { ...ctx.s.left, [itemKey]: zenThreadKey(item.thread) } });
  settleClosing(ctx, commandId);
  if (leaving.kind === "read") {
    const action = leaving.keep
      ? "kept"
      : leaving.item.kind === "openItem" && leaving.item.openItems.length > 0
        ? "closed"
        : "done";
    setUndo(ctx, action, { type: "reopen", item: leaving.item, keep: leaving.keep }, itemKey);
  }
  advance(ctx, leaving.from);
}

/** Queues a Done, Keep or Remind for the item in view; it goes at once while the machine answers. */
function queueLeave(
  ctx: Ctx,
  item: ZenItem,
  fields:
    | Pick<
        Extract<ZenOutboxEntry, { kind: "read" }>,
        "kind" | "keep" | "readAt" | "openItems" | "notes"
      >
    | Pick<Extract<ZenOutboxEntry, { kind: "snooze" }>, "kind" | "until">,
  leaving: (from: ZenFrom) => ZenLeaving,
): boolean {
  const commandId = newCommandId(ctx);
  const entry = {
    id: `${fields.kind}:${commandId}`,
    commandId,
    environmentId: item.thread.environmentId,
    threadId: item.thread.threadId,
    itemKey: item.key,
    queuedAt: iso(ctx.io.now),
    queuedBy: ctx.s.windowId,
    ...fields,
  } as ZenOutboxEntry;
  writeOutbox(ctx, (entries) => putZenOutboxEntry(entries, entry));
  if (ctx.s.outbox.entries[entry.id]?.commandId !== commandId) return false;
  patch(ctx, {
    closing: {
      ...ctx.s.closing,
      [item.key]: closingWith(
        ctx.s.closing[item.key],
        zenThreadKey(item.thread),
        commandId,
        item.revision,
      ),
    },
    leaving: { ...ctx.s.leaving, [commandId]: leaving(fromView(ctx.s)) },
    failed: without(ctx.s.failed, item.key),
  });
  return true;
}

/** What this window does with how its send of an outbox entry ended. */
function settleOutbox(
  ctx: Ctx,
  entry: ZenOutboxEntry,
  outcome: ZenOutcome,
  message: string | null,
  notesSent: boolean,
) {
  setOutbox(ctx, { inFlight: without(ctx.s.outbox.inFlight, entry.id) });
  const thread = { environmentId: entry.environmentId, threadId: entry.threadId };
  const own = entry.queuedBy === ctx.s.windowId;
  const mark = entry.kind === "answer" ? markOf(thread, entry.requestId) : null;
  // Another window queued it and reads the outcome from storage, to update its marks and pins.
  const marker = entry.kind !== "message" && !own && entry.queuedBy !== undefined;
  if (entry.kind === "read" || entry.kind === "snooze") {
    settleLeave(ctx, entry, outcome, message, notesSent, marker);
    return;
  }
  if (outcome === "unknown") {
    // It may have landed: it goes again under its same command id, which the machine answers
    // from its receipt.
    if (own && mark !== null)
      setCommandState(ctx, mark, zenThreadKey(thread), entry.commandId, "unsure");
    retryLater(ctx, entry.id);
    return;
  }
  setOutbox(ctx, { attempts: without(ctx.s.outbox.attempts, entry.id) });
  if (outcome === "ok") {
    if (own && mark !== null)
      setCommandState(ctx, mark, zenThreadKey(thread), entry.commandId, "landed");
    settleClosing(ctx, entry.commandId);
    writeOutbox(
      ctx,
      (entries) =>
        marker
          ? markSettled(entries, entry, "ok", iso(ctx.io.now))
          : dropZenOutboxEntry(entries, entry.id, entry.commandId),
      { forget: true },
    );
    return;
  }
  // Refused, as when the question was answered elsewhere: it can never go out, nor can the notes
  // after it. Typed text and notes move to the thread's message box.
  if (own && mark !== null) setCommandState(ctx, mark, zenThreadKey(thread), entry.commandId, null);
  const notes = zenOutboxNotesAfter(ctx.s.outbox.entries, entry.id);
  const kept = keepText(ctx, [entry, ...notes]);
  dropClosingOf(ctx, entry.commandId);
  writeOutbox(
    ctx,
    (entries) =>
      marker
        ? markSettled(
            notes.reduce(
              (rest, note) => dropZenOutboxEntry(rest, note.id, note.commandId),
              entries,
            ),
            entry,
            "refused",
            iso(ctx.io.now),
          )
        : dropZenOutboxEntryWithNotes(entries, entry.id, entry.commandId),
    { forget: true },
  );
  ctx.effects.push({
    type: "toast",
    toast: { kind: "unsent", entry: entry.kind, thread, kept, message },
  });
}

function markSettled(
  entries: ZenOutboxEntries,
  entry: ZenOutboxEntry,
  outcome: "ok" | "refused",
  at: string,
  notesSent = false,
): ZenOutboxEntries {
  const current = entries[entry.id];
  if (current?.commandId !== entry.commandId) return entries;
  return putZenOutboxEntry(entries, {
    ...current,
    settled: { outcome, at, ...(notesSent ? { notesSent: true as const } : {}) },
  });
}

function settle(ctx: Ctx, event: Extract<ZenEvent, { type: "settled" }>) {
  const command = ctx.s.commands[event.commandId];
  if (command === undefined) return;
  patch(ctx, { commands: without(ctx.s.commands, event.commandId) });
  const { outcome } = event;
  switch (command.kind) {
    case "answer": {
      const thread = zenThreadKey(command.thread);
      if (outcome !== "ok") {
        setCommandState(
          ctx,
          command.mark,
          thread,
          event.commandId,
          outcome === "unknown" ? "unsure" : null,
        );
        returnPins(ctx, command.pinKey, command.pins);
        return;
      }
      setCommandState(ctx, command.mark, thread, event.commandId, "landed");
      if (command.clearsDraft) patch(ctx, { drafts: without(ctx.s.drafts, command.requestId) });
      if (command.dockKey !== null) patch(ctx, { dock: without(ctx.s.dock, command.dockKey) });
      setUndo(ctx, "answered", null, null);
      // Notes go after the answer, so the agent reads them with it.
      if (command.notesAfter && command.pins !== null) {
        returnPins(ctx, command.pinKey, command.pins);
        sendNotes(ctx, command.pinKey);
      }
      if (command.advance !== null) advance(ctx, command.advance);
      return;
    }
    case "notes":
      if (outcome !== "ok") returnPins(ctx, command.key, command.pins);
      return;
    case "reply":
      if (outcome !== "ok") {
        returnPins(ctx, command.dockKey, command.pins);
        dropClosingOf(ctx, event.commandId);
        return;
      }
      patch(ctx, { dock: without(ctx.s.dock, command.dockKey) });
      settleClosing(ctx, event.commandId);
      if (!command.staysOpen) setUndo(ctx, "replied", null, null);
      if (command.advance !== null) advance(ctx, command.advance);
      return;
    case "outbox":
      settleOutbox(ctx, command.entry, outcome, event.message ?? null, event.notesSent === true);
      return;
  }
}

/** Updates this window's answers from what other windows stored: sends begun, and how they ended. */
function readOwnAnswers(ctx: Ctx) {
  const byCommand = new Map(
    Object.values(ctx.s.outbox.entries).map((entry) => [entry.commandId as string, entry]),
  );
  for (const [mark, answer] of Object.entries(ctx.s.answers))
    for (const [commandId, state] of Object.entries(answer.commands)) {
      if (state === "landed") continue;
      if (ctx.s.commands[commandId] !== undefined) continue;
      const entry = byCommand.get(commandId);
      if (entry === undefined) {
        // Gone while still waiting here, it never went: another window's answer took its place,
        // and only an entry no window tried can be replaced. One tried may have landed.
        setCommandState(ctx, mark, answer.thread, commandId, state === "waiting" ? null : "unsure");
        continue;
      }
      if (entry.settled !== undefined) {
        const landed = entry.settled.outcome === "ok";
        setCommandState(ctx, mark, answer.thread, commandId, landed ? "landed" : null);
        // Notes queued here after the deliverer refused it cannot go either: they move to the
        // thread's message box, as with a refusal of this window's own send.
        const notes = landed ? [] : zenOutboxNotesAfter(ctx.s.outbox.entries, entry.id);
        writeOutbox(
          ctx,
          (entries) =>
            landed
              ? dropZenOutboxEntry(entries, entry.id, entry.commandId)
              : dropZenOutboxEntryWithNotes(entries, entry.id, entry.commandId),
          { forget: true },
        );
        if (notes.length > 0)
          ctx.effects.push({
            type: "toast",
            toast: {
              kind: "unsent",
              entry: "message",
              thread: { environmentId: entry.environmentId, threadId: entry.threadId },
              kept: keepText(ctx, notes),
              message: null,
            },
          });
        continue;
      }
      if (isZenOutboxSentElsewhere(entry, ctx.io.now, ctx.s.windowId))
        setCommandState(ctx, mark, answer.thread, commandId, "sending");
      else if (state === "sending") setCommandState(ctx, mark, answer.thread, commandId, "unsure");
    }
  // Done, Keep and Remind another window sent for this one, as its mark in storage says.
  for (const commandId of Object.keys(ctx.s.leaving)) {
    const entry = byCommand.get(commandId);
    // While this window's own send is out, only another window's word on the same command counts.
    if (ctx.s.commands[commandId] !== undefined && entry?.settled === undefined) continue;
    if (entry === undefined) {
      // Gone from the outbox without word of how it ended: the card says it was not sent.
      leftHere(ctx, commandId, "refused", null, false);
      continue;
    }
    if (entry.settled === undefined) continue;
    const settled = entry.settled;
    writeOutbox(ctx, (entries) => dropZenOutboxEntry(entries, entry.id, entry.commandId), {
      forget: true,
    });
    leftHere(ctx, commandId, settled.outcome, null, settled.notesSent === true);
  }
}

/** Sends what waits in the outbox for each machine that is connected. */
function deliver(ctx: Ctx) {
  const now = ctx.io.now;
  // Only a mark other windows could read: one held in memory while storage was full is not.
  const stale = staleZenOutboxSettled(ctx.s.outbox.entries, now).filter(
    (entry) => ctx.s.outbox.pending.put[entry.id] === undefined,
  );
  if (stale.length > 0) {
    // Notes after a refusal no window read back in time can never go: they come out with it.
    const notes = stale
      .filter((entry) => entry.settled?.outcome !== "ok")
      .flatMap((entry) => zenOutboxNotesAfter(ctx.s.outbox.entries, entry.id));
    writeOutbox(
      ctx,
      (entries) =>
        stale.reduce(
          (rest, entry) =>
            entry.settled?.outcome === "ok"
              ? dropZenOutboxEntry(rest, entry.id, entry.commandId)
              : dropZenOutboxEntryWithNotes(rest, entry.id, entry.commandId),
          entries,
        ),
      { forget: true },
    );
    for (const note of notes)
      ctx.effects.push({
        type: "toast",
        toast: {
          kind: "unsent",
          entry: "message",
          thread: { environmentId: note.environmentId, threadId: note.threadId },
          kept: keepText(ctx, [note]),
          message: null,
        },
      });
  }
  const { send, recheckAt } = zenOutboxDue(ctx.s.outbox.entries, {
    now,
    connected: (environmentId) => ctx.s.connected.has(environmentId),
    busy: (id) => ctx.s.outbox.inFlight[id] !== undefined || (ctx.s.outbox.retryAt[id] ?? 0) > now,
    windowId: ctx.s.windowId,
  });
  for (const entry of send) {
    const at = iso(now);
    // From here it may land whatever happens next, so it can never be taken back.
    writeOutbox(ctx, (entries) => zenOutboxBeginSend(entries, entry, at, ctx.s.windowId));
    if (!isZenOutboxBegun(ctx.s.outbox.entries, entry, at, ctx.s.windowId)) {
      if (ctx.s.outbox.storeFailed) retryLater(ctx, entry.id);
      continue;
    }
    setOutbox(ctx, {
      inFlight: { ...ctx.s.outbox.inFlight, [entry.id]: entry.commandId },
      retryAt: without(ctx.s.outbox.retryAt, entry.id),
    });
    patch(ctx, { commands: { ...ctx.s.commands, [entry.commandId]: { kind: "outbox", entry } } });
    const thread = { environmentId: entry.environmentId, threadId: entry.threadId };
    if (entry.kind === "answer") {
      if (entry.queuedBy === ctx.s.windowId) {
        const mark = markOf(thread, entry.requestId);
        setCommandState(ctx, mark, zenThreadKey(thread), entry.commandId, "sending");
        // Pins added since the answer was given go after it too.
        queueNotes(ctx, mark, entry.id, entry.itemKey);
      }
      ctx.effects.push({
        type: "respond",
        commandId: entry.commandId,
        thread,
        requestId: entry.requestId,
        answers: entry.answers,
        outbox: true,
      });
    } else if (entry.kind === "message")
      ctx.effects.push({
        type: "message",
        commandId: entry.commandId,
        thread,
        messageId: entry.messageId,
        message: {
          text: entry.text,
          runtimeMode: entry.runtimeMode,
          interactionMode: entry.interactionMode,
        },
        outbox: true,
        notesKey: null,
      });
    else if (entry.kind === "read")
      ctx.effects.push({
        type: "read",
        commandId: entry.commandId,
        thread,
        keep: entry.keep,
        readAt: entry.readAt,
        openItems: entry.openItems,
        notes: entry.notes ?? null,
        outbox: true,
      });
    else
      ctx.effects.push({
        type: "snooze",
        commandId: entry.commandId,
        thread,
        until: entry.until,
        outbox: true,
      });
  }
  if (recheckAt !== null) ctx.effects.push({ type: "wake", at: recheckAt });
}

/** Closing flags end once the server moved on from the item the user closed. */
function pruneClosing(ctx: Ctx) {
  const live = new Map(ctx.s.queue.map((item) => [item.key, item]));
  const gone = Object.keys(ctx.s.left).filter((key) => !live.has(key) && key !== ctx.s.currentKey);
  if (gone.length > 0)
    patch(ctx, {
      left: Object.fromEntries(Object.entries(ctx.s.left).filter(([key]) => !gone.includes(key))),
    });
  const queued = new Set(
    Object.values(ctx.s.outbox.entries).map((entry) => entry.commandId as string),
  );
  const closing = Object.fromEntries(
    Object.entries(ctx.s.closing).filter(([key, flag]) => {
      const commands = Object.entries(flag.commands);
      if (commands.some(([commandId]) => ctx.s.commands[commandId] !== undefined)) return true;
      // A reply given offline settles once its entry left the outbox, whichever window sent it.
      const settled = commands.every(([commandId, landed]) => landed || !queued.has(commandId));
      const item = live.get(key);
      if (item === undefined) return !settled || key === ctx.s.currentKey;
      return commands.some(([commandId]) => flag.revisions[commandId] === item.revision);
    }),
  );
  if (Object.keys(closing).length !== Object.keys(ctx.s.closing).length) patch(ctx, { closing });
}

function resolveView(ctx: Ctx) {
  const s = ctx.s;
  const items = visibleZenItems(s.queue, s.closing, s.currentKey);
  const resolved = resolveZenShown({
    items,
    liveKeys: new Set(s.queue.map((item) => item.key)),
    currentKey: s.currentKey,
    shown: s.shown,
    takenHere: (item) =>
      s.closing[item.key] !== undefined ||
      s.left[item.key] !== undefined ||
      (takenByAnswer(s, item) && !cardWaits(s, item)),
    answered: (item) => answeredItem(s, item),
  });
  const view = {
    items,
    current: resolved.current,
    index: resolved.index,
    keptShown: resolved.keptShown,
  };
  const sameView =
    view.current === s.view.current &&
    view.index === s.view.index &&
    view.keptShown === s.view.keptShown &&
    view.items.length === s.view.items.length &&
    view.items.every((item, index) => item === s.view.items[index]);
  // The item in view is the current one: the first shown, and the one that takes the place of an
  // item the user's own action took off the list.
  if (resolved.current !== null && !resolved.keptShown && resolved.current.key !== s.currentKey)
    patch(ctx, { currentKey: resolved.current.key });
  // An item the user's own Done, Keep or Remind took off the list leaves nothing in its place.
  if (
    resolved.current === null &&
    s.currentKey !== null &&
    s.left[s.currentKey] !== undefined &&
    !s.queue.some((item) => item.key === s.currentKey)
  )
    patch(ctx, { currentKey: null });
  const shown =
    resolved.current !== null &&
    !resolved.keptShown &&
    (s.shown?.item !== resolved.current || s.shown.index !== resolved.index)
      ? { item: resolved.current, index: resolved.index }
      : s.shown;
  if (shown !== s.shown || !sameView) patch(ctx, { shown, view: sameView ? s.view : view });
}

function resolveCard(ctx: Ctx) {
  const s = ctx.s;
  const current = s.view.current;
  let card = s.card;
  if ((current?.key ?? null) !== card.key) {
    const recent = s.recentCards.filter((entry) => entry.key !== current?.key);
    if (card.key !== null)
      patch(ctx, {
        recentCards: [card, ...recent.filter((entry) => entry.key !== card.key)].slice(
          0,
          RECENT_CARDS,
        ),
      });
    const left = card;
    card = s.recentCards.find((entry) => entry.key !== null && entry.key === current?.key) ?? {
      key: current?.key ?? null,
      thread: current?.thread ?? null,
      pending: null,
      outcomes: NO_OUTCOMES,
      known: [],
      sections: [],
    };
    // The last look at a thread holds for each of its cards, so the next one starts from it.
    const shows = card.thread === null ? null : zenThreadKey(card.thread);
    const latest = [left, ...s.recentCards].find(
      (entry) =>
        entry.pending !== null && entry.thread !== null && zenThreadKey(entry.thread) === shows,
    );
    if (latest !== undefined && latest !== card)
      card = { ...card, pending: latest.pending, outcomes: latest.outcomes };
  }
  const thread = card.thread;
  const answer = (requestId: string) =>
    thread === null ? undefined : s.answers[markOf(thread, requestId)];
  const known = resolveZenSections({
    pending: card.pending,
    previous: card.known,
    outcome: (requestId) => card.outcomes.get(requestId),
  });
  if (!sameZenSections(known, card.known)) card = { ...card, known };
  const sections = shownZenSections(card.known, {
    hidden: (requestId) => zenAnswerHides(answer(requestId)),
    // An answer still waiting in the outbox may yet be the one that took it, sent from any window.
    answeredHere: (requestId) =>
      zenAnsweredHere(answer(requestId)) ||
      (thread !== null && outboxAnswer(s, thread, requestId) !== undefined),
  });
  if (!sameZenSections(sections, card.sections)) card = { ...card, sections };
  if (card !== s.card) patch(ctx, { card });
}

/** Whether the request a set of pins was kept for no longer waits, as far as this window heard. */
function requestGone(s: ZenMachine, set: ZenPinSet & { readonly requestId: string }) {
  const thread = zenThreadKey(set.thread);
  const pending =
    s.card.thread !== null && zenThreadKey(s.card.thread) === thread ? s.card.pending : null;
  if (pending !== null)
    return ![...pending.approvals, ...pending.userInputs].some(
      (request) => request.requestId === set.requestId,
    );
  if (!s.heardQueue) return false;
  return s.threads.get(thread)?.waiting !== true;
}

/** Every kept pin is shown with what it goes with, or goes out, or moves to the message box. */
function placePins(ctx: Ctx) {
  for (const [key, set] of Object.entries(ctx.s.pins)) {
    if (set.requestId === null) {
      const listed =
        ctx.s.queue.some((item) => item.key === key) || ctx.s.view.current?.key === key;
      const snoozed = ctx.s.threads.get(zenThreadKey(set.thread))?.snoozed === true;
      if (!listed && ctx.s.heardQueue && !snoozed) movePinsToComposer(ctx, key);
      continue;
    }
    const answer = ctx.s.answers[key];
    if (!requestGone(ctx.s, { ...set, requestId: set.requestId }) && !zenAnswerHides(answer))
      continue;
    const states = Object.entries(answer?.commands ?? {});
    // An answer on its way from here takes the pins after it once it lands.
    if (states.some(([commandId]) => ctx.s.commands[commandId]?.kind === "answer")) continue;
    const entry = outboxAnswer(ctx.s, set.thread, set.requestId);
    if (entry !== undefined && states.some(([commandId]) => commandId === entry.commandId)) {
      queueNotes(ctx, key, entry.id, entry.itemKey);
      continue;
    }
    // Only an answer the machine took has notes to follow; otherwise the user decides.
    if (states.some(([, state]) => state === "landed")) sendNotes(ctx, key);
    else movePinsToComposer(ctx, key);
  }
}

function normalize(ctx: Ctx) {
  pruneClosing(ctx);
  deliver(ctx);
  // Any write read storage too, so marks follow what other windows stored.
  readOwnAnswers(ctx);
  resolveView(ctx);
  resolveCard(ctx);
  placePins(ctx);
  readOwnAnswers(ctx);
  resolveCard(ctx);
  // What the card learned can change which item the view holds; it settles in the same step.
  resolveView(ctx);
  resolveCard(ctx);
}

function apply(ctx: Ctx, event: ZenEvent) {
  const s = ctx.s;
  switch (event.type) {
    case "queue":
      patch(ctx, { queue: event.items, threads: event.threads, heardQueue: true });
      return;
    case "detail": {
      if (s.card.thread === null || zenThreadKey(s.card.thread) !== zenThreadKey(event.thread))
        return;
      // An answer the machine took whose request a later look still lists did not take it.
      if (event.pending !== null)
        for (const request of [...event.pending.approvals, ...event.pending.userInputs]) {
          const mark = markOf(event.thread, request.requestId);
          for (const [commandId, state] of Object.entries(s.answers[mark]?.commands ?? {}))
            if (state === "landed")
              setCommandState(ctx, mark, zenThreadKey(event.thread), commandId, "unsure");
        }
      patch(ctx, { card: { ...ctx.s.card, pending: event.pending, outcomes: event.outcomes } });
      return;
    }
    case "connected":
      patch(ctx, { connected: event.environmentIds });
      return;
    case "storage": {
      const joined = joinZenOutbox(readStoredZenOutbox(ctx.io.storage), s.outbox.pending);
      setOutbox(ctx, { entries: joined.entries, pending: joined.pending });
      lostEntries(ctx, joined.lost);
      return;
    }
    case "settled":
      settle(ctx, event);
      return;
    case "tick":
      return;
    case "thread-undone": {
      const thread = zenThreadKey(event.thread);
      // The user brought the thread back: what lands later moves them nowhere.
      patch(ctx, {
        closing: Object.fromEntries(
          Object.entries(s.closing).filter(([, flag]) => flag.thread !== thread),
        ),
        left: Object.fromEntries(Object.entries(s.left).filter(([, left]) => left !== thread)),
        moves: s.moves + 1,
      });
      return;
    }
    case "go":
      patch(ctx, { moves: s.moves + 1 });
      go(ctx, event.key);
      return;
    case "next":
      patch(ctx, { moves: s.moves + 1 });
      advance(ctx, fromView(ctx.s));
      return;
    case "step": {
      const items = s.view.items;
      if (items.length === 0) return;
      const from = s.view.keptShown ? s.view.index - (event.direction === 1 ? 1 : 0) : s.view.index;
      patch(ctx, { moves: s.moves + 1 });
      go(ctx, items[(from + event.direction + items.length) % items.length]!.key);
      return;
    }
    case "choose":
      choose(ctx, event.requestId);
      return;
    case "toggle":
      toggle(ctx, event.requestId, event.questionId, event.value);
      return;
    case "custom": {
      const section = liveSection(s, event.requestId);
      if (section?.kind !== "question") return;
      const question = section.userInput.questions.find((entry) => entry.id === event.questionId);
      if (question === undefined) return;
      choose(ctx, event.requestId);
      setDraft(
        ctx,
        event.requestId,
        event.questionId,
        setPendingUserInputCustomAnswer(
          question,
          draftsOf(s, section.userInput)[event.questionId],
          event.text,
        ),
      );
      return;
    }
    case "send-answer": {
      const section = liveSection(s, event.requestId);
      if (section?.kind !== "question") return;
      choose(ctx, event.requestId);
      if (section.userInput.responseCapability === "not_resumable") return;
      sendAnswer(ctx, section, draftsOf(ctx.s, section.userInput));
      return;
    }
    case "key": {
      const target = zenKeyTarget(s);
      const value = target?.options[event.digit - 1];
      if (target === null || value === undefined) return;
      toggle(ctx, target.requestId, target.questionId, value);
      return;
    }
    case "decide": {
      const section = liveSection(s, event.requestId);
      if (section?.kind !== "approval") return;
      // Acting in a section puts the user there, whether or not it takes the decision.
      choose(ctx, event.requestId);
      if (!online(s) || section.approval.responseCapability !== "live") return;
      const thread = s.card.thread!;
      if (zenRequestState(ctx.s, thread, event.requestId).sending) return;
      const othersWaiting = liveSections(ctx.s).length > 1;
      const from = fromView(ctx.s);
      startAnswer(
        ctx,
        section,
        (commandId) => ({
          type: "decide",
          commandId,
          thread,
          requestId: section.approval.requestId,
          decision: event.decision,
        }),
        { notesAfter: true, dockKey: null, advance: null },
      );
      if (!othersWaiting) advance(ctx, from);
      return;
    }
    case "dock-text": {
      const view = zenCardView(s);
      if (s.view.current === null) return;
      // Typing binds the dock to its section, so a request arriving later never takes it over.
      if (view.dockSection !== null) choose(ctx, view.dockSection.requestId);
      patch(ctx, {
        dock:
          event.text.length === 0
            ? without(ctx.s.dock, view.dockKey)
            : { ...ctx.s.dock, [view.dockKey]: event.text },
      });
      return;
    }
    case "dock-send":
      dockSend(ctx);
      return;
    case "pin-add": {
      const view = zenCardView(s);
      const thread = s.card.thread;
      if (thread === null) return;
      const kept = s.pins[view.dockKey]?.pins ?? [];
      if (kept.length >= ZEN_MAX_PINS) return;
      patch(ctx, {
        pins: {
          ...s.pins,
          [view.dockKey]: {
            thread,
            requestId: view.active?.requestId ?? null,
            pins: [...kept, { ...event.pin, note: "" }],
          },
        },
      });
      return;
    }
    case "pin-note":
    case "pin-remove": {
      const set = s.pins[event.key];
      if (set === undefined) return;
      const pins =
        event.type === "pin-note"
          ? set.pins.map((pin) => (pin.id === event.id ? { ...pin, note: event.note } : pin))
          : set.pins.filter((pin) => pin.id !== event.id);
      patch(ctx, {
        pins:
          pins.length === 0
            ? without(s.pins, event.key)
            : { ...s.pins, [event.key]: { ...set, pins } },
      });
      return;
    }
    case "send-notes":
      sendNotes(ctx, event.key);
      return;
    case "snooze": {
      const item = s.view.current;
      if (item === null || s.view.keptShown || s.closing[item.key] !== undefined) return;
      if (zenLeavePending(s, item.key, ctx.io.now) !== null) return;
      queueLeave(ctx, item, { kind: "snooze", until: event.until }, (from) => ({
        kind: "snooze",
        itemKey: item.key,
        from,
      }));
      return;
    }
    case "done":
    case "keep": {
      const item = s.view.current;
      if (item === null || (item.kind !== "reply" && item.kind !== "openItem")) return;
      if (s.closing[item.key] !== undefined) return;
      if (zenLeavePending(s, item.key, ctx.io.now) !== null) return;
      const pins = takePins(ctx, item.key);
      const notesText = pins === null ? null : zenPinsMessage(pins.pins);
      const notes = notesText === null ? null : messageOf(ctx, item.thread, notesText);
      if (notesText !== null && notes === null) {
        returnPins(ctx, item.key, pins);
        return;
      }
      const keep = event.type === "keep";
      const queued = queueLeave(
        ctx,
        item,
        {
          kind: "read",
          keep,
          readAt: item.kind === "reply" ? iso(ctx.io.now) : null,
          openItems: item.openItems.map((open) => ({
            environmentId: open.environmentId,
            itemId: open.itemId,
          })),
          ...(notes === null || pins === null
            ? {}
            : {
                notes: {
                  ...notes,
                  messageId: MessageId.make(ctx.io.newId()),
                  pins: { key: item.key, requestId: pins.requestId, pins: pins.pins },
                },
              }),
        },
        (from) => ({ kind: "read", item, keep, pins, from }),
      );
      if (!queued) returnPins(ctx, item.key, pins);
      return;
    }
    case "undo": {
      const undo = s.undo;
      if (undo === null || undo.revert === null) return;
      if (undo.itemKey !== null) patch(ctx, { closing: without(s.closing, undo.itemKey) });
      patch(ctx, { undo: null });
      ctx.effects.push(undo.revert);
      return;
    }
    case "undo-expired":
      if (s.undo?.id === event.id) patch(ctx, { undo: null });
      return;
    case "take-back":
      takeBack(ctx, event.id);
      return;
  }
}

/** One step of a window's Zen: its state after the event, and what to do outside it. */
export function zenReduce(
  state: ZenMachine,
  event: ZenEvent,
  io: ZenIo,
): { readonly state: ZenMachine; readonly effects: ReadonlyArray<ZenEffect> } {
  const ctx: Ctx = { s: state, io, effects: [] };
  apply(ctx, event);
  normalize(ctx);
  return { state: ctx.s, effects: ctx.effects };
}
