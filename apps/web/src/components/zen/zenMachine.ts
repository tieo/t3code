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
import {
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import {
  seedUserInputDraftAnswers,
  type PendingThreadRequests,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type OpenItemId,
  type ProviderApprovalDecision,
  type ProviderInteractionMode,
  type RuntimeMode,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import {
  addZenPin,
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
  type ZenAnswer,
  type ZenCommandState,
  type ZenPin,
  type ZenRequestOutcome,
  type ZenSection,
  type ZenShown,
} from "./zen.logic";
import {
  applyZenOutboxOps,
  canTakeBackZenOutbox,
  isZenOutboxExpired,
  isZenOutboxSettledStale,
  zenOutboxAnswerId,
  zenOutboxBackoffUntil,
  zenOutboxHeldUntil,
  zenOutboxNextStep,
  zenOutboxShowsRefusal,
  zenOutboxWaits,
  ZEN_OUTBOX_EXPIRE_MS,
  ZEN_STEP_BOUND_MS,
  type ZenOutboxEntries,
  type ZenOutboxGone,
  type ZenOutboxEntry,
  type ZenOutboxOp,
  type ZenOutboxOpenItem,
  type ZenOutboxOpResult,
  type ZenOutboxReceipts,
} from "./zenOutbox";

export type ZenUndoAction = "answered" | "replied" | "done" | "kept" | "snoozed" | "closed";

/** How a command ended: it landed, it may have landed, or the machine refused it. */
export type ZenOutcome = "ok" | "unknown" | "refused";

/** How a send came back, as the client saw it. */
export type ZenSendResult =
  | { readonly kind: "ok" }
  | {
      readonly kind: "failure";
      readonly error: unknown;
      /** Cut off before an answer came: it may have landed. */
      readonly interrupted: boolean;
      /** The client cannot tell whether it landed, as when its socket was lost. */
      readonly outcomeUnknown: boolean;
      readonly message: string;
    };

// A window still loading its server's config refuses pinning and snoozing; that passes.
const CONFIG_PENDING = new Set(["ThreadPinningUnsupportedError", "ThreadSnoozeUnsupportedError"]);

/** Whether a send landed, may have landed, or was refused for good. */
function zenSendOutcome(result: ZenSendResult, outbox: boolean): ZenOutcome {
  if (result.kind === "ok") return "ok";
  if (result.interrupted || result.outcomeUnknown) return "unknown";
  const tag =
    typeof result.error === "object" && result.error !== null && "_tag" in result.error
      ? String(result.error._tag)
      : null;
  if (tag !== null && CONFIG_PENDING.has(tag)) return "unknown";
  // The host did not confirm in time, or the socket was gone as it went: it may have landed, and
  // a send whose outcome is unknown goes again under its own command id.
  if (tag === "EnvironmentRpcUnavailableError") return "unknown";
  // An outbox entry keeps trying what its retry rule calls passing; a direct send says it failed.
  if (outbox && shouldRetryThreadOutboxDelivery(result.error)) return "unknown";
  return "refused";
}

/** What Zen needs of a thread beyond its queue item. */
export interface ZenThreadInfo {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The thread's shell names a pending request, snoozed or not. */
  readonly waiting: boolean;
  readonly snoozed: boolean;
  readonly pinned: boolean;
  readonly canSnooze: boolean;
}

type ZenThreadShell = Parameters<typeof canSnooze>[0] & {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly snoozedUntil?: string | null;
  readonly pinnedAt?: string | null;
};

/** What Zen reads of a thread's shell at a time. */
export function zenThreadInfo(shell: ZenThreadShell, now: string): ZenThreadInfo {
  return {
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    waiting:
      shell.hasPendingApprovals ||
      shell.hasPendingUserInput ||
      shell.source?.pendingRuntimeRequest != null,
    snoozed: shell.snoozedUntil != null && shell.snoozedUntil > now,
    pinned: shell.pinnedAt != null,
    canSnooze: canSnooze(shell, { now }),
  };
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
  readonly visits: number;
  /** Refusals the item showed when the user acted: one heard later was not seen then. */
  readonly refused: ReadonlyArray<string>;
}

/** An item the user is closing here: snoozed, read, kept, or replied to. */
export interface ZenClosing {
  readonly thread: string;
  /** Each command closing it, or outbox entry of a reply given offline, and whether it settled. */
  readonly commands: Readonly<Record<string, boolean>>;
  /** The item as the user saw it at each command; any change since means the server moved on. */
  readonly revisions: Readonly<Record<string, string>>;
  /**
   * Commands sent while connected that this page handed on from the back-forward cache: as a send
   * still out here, each holds the flag until its entry ends.
   */
  readonly handed?: Readonly<Record<string, true>>;
}

type ZenCommand = (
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
      readonly what: "answer" | "decision";
      /** The item it was given on and what was given, for the card should the machine refuse it. */
      readonly item: ZenItem;
      readonly text: string | null;
    }
  | { readonly kind: "notes"; readonly key: string; readonly pins: ZenPinSet }
  | {
      readonly kind: "reply";
      readonly item: ZenItem;
      readonly text: string;
      readonly dockKey: string;
      readonly pins: ZenPinSet | null;
      readonly staysOpen: boolean;
      readonly advance: ZenFrom | null;
    }
) & {
  readonly thread: ScopedThreadRef;
  /** When it went out, so a send that never answers counts as one that may have landed. */
  readonly at: number;
  /** What it sent, so one whose outcome nobody knows goes again under its own command id. */
  readonly step?: Extract<ZenSendStep, { commandId: CommandId }>;
};

/** A Done, Keep or Remind this window gave, kept until its send settles. */
type ZenLeaving =
  | {
      readonly kind: "read";
      readonly item: ZenItem;
      readonly keep: boolean;
      readonly pins: ZenPinSet | null;
      readonly from: ZenFrom;
    }
  | { readonly kind: "snooze"; readonly item: ZenItem; readonly from: ZenFrom }
  | {
      readonly kind: "reply";
      readonly item: ZenItem;
      readonly staysOpen: boolean;
      readonly from: ZenFrom;
    };

/** Something the user gave on an item that the machine refused, shown on its card until they move on. */
export interface ZenRefusal {
  /** The outbox entry that holds it. */
  readonly id: string;
  readonly action: "answer" | "decision" | "message" | "done" | "keep" | "snooze";
  /** What the user gave, when it has words: a typed text or the options picked. */
  readonly text: string | null;
  readonly message: string | null;
  /** It waited too long unsent, so it never went out. */
  readonly expired: boolean;
  /** The request an answer or decision was for, whose section shows it. */
  readonly requestId: string | null;
}

/** What the user started on items and has not sent: typed text, pinned notes and picks. */
export interface ZenDrafts {
  readonly dock: Readonly<Record<string, string>>;
  readonly pins: Readonly<Record<string, ZenPinSet>>;
  readonly drafts: Readonly<Record<string, Readonly<Record<string, PendingUserInputDraftAnswer>>>>;
}

/** What an undo brings back: the item, and what its Done, Keep or Remind changed. */
export interface ZenReopen {
  readonly item: ZenItem;
  readonly unpin: boolean;
  readonly unsnooze: boolean;
  readonly unread: boolean;
  readonly openItems: ReadonlyArray<ZenOutboxOpenItem>;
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

/** What happens once the store says whether one change of this window took. */
type ZenThen =
  | {
      readonly kind: "claim";
      readonly id: string;
      readonly commandId: string;
      readonly step: string;
      readonly landed: ReadonlyArray<string>;
    }
  | {
      readonly kind: "settled";
      readonly entry: ZenOutboxEntry;
      readonly outcome: "ok" | "refused";
      readonly message: string | null;
      readonly notesSent: boolean;
      readonly adopted?: true;
      readonly expired?: true;
    }
  | { readonly kind: "queued"; readonly entry: ZenOutboxEntry }
  /** Adopted from a closed page, whose pins come back to this window as its own. */
  | {
      readonly kind: "taken-back";
      readonly id: string;
      readonly adopted?: true;
      /** What a closed page's take-back removed there, handed on with it. */
      readonly held?: ReadonlyArray<ZenOutboxEntry>;
      /** The item it closed, closed again should the store find the entry already on its way. */
      readonly closed?: {
        readonly key: string;
        readonly thread: string;
        readonly revision: string;
      };
    };

/** A change this window made that the store has not confirmed yet. */
interface ZenWrite {
  readonly id: number;
  readonly ops: ReadonlyArray<ZenOutboxOp>;
  readonly follows: ReadonlyArray<{ readonly op: number; readonly follow: ZenThen }>;
  /** How the change went in this window's own copy, for entries only it holds. */
  readonly optimistic: ReadonlyArray<ZenOutboxOpResult>;
  readonly failed: boolean;
  /** Made while an earlier change waits to be retried, so it waits too, behind it. */
  readonly held?: true;
  /** Timed out without knowing whether IndexedDB committed it, so another window may already see it. */
  readonly hadUncertain?: true;
  /** Of a change on its way when another page took over the rest of it, where the store's results for its own ops are. */
  readonly resultsAt?: ReadonlyArray<number>;
}

/** An entry this window sends: the step on its way, once its claim took, and since when. */
interface ZenSending {
  readonly entry: ZenOutboxEntry;
  readonly step: string;
  readonly sendId: string | null;
  readonly at: number;
  readonly landed: ReadonlyArray<string>;
}

export interface ZenOutboxState {
  /** The first read of the store came back; before it, only a broken store lets own entries go. */
  readonly loaded: boolean;
  /** The store as last read or written here. */
  readonly stored: ZenOutboxEntries;
  /** The store's gone commands and receipts as last read, under this window's own changes. */
  readonly storedGone: ZenOutboxGone;
  readonly storedReceipts: ZenOutboxReceipts;
  /** What this window shows and decides from: the store with its own changes on top. */
  readonly entries: ZenOutboxEntries;
  /** The commands that left the outbox, in the same view. */
  readonly gone: ZenOutboxGone;
  /** Committed one-shot op results kept by the store, in the same view. */
  readonly receipts: ZenOutboxReceipts;
  readonly writes: ReadonlyArray<ZenWrite>;
  readonly nextWrite: number;
  readonly storeFailed: boolean;
  /** Failed initial reads in a row, to back off retrying a broken store. */
  readonly readFailures: number;
  /** When a change or read the store refused is tried again. */
  readonly retryStoreAt: number | null;
  readonly sending: Readonly<Record<string, ZenSending>>;
  /** When the store last refused this window's claim on an entry, which waits before claiming again. */
  readonly claimRefused: Readonly<Record<string, number>>;
  /**
   * Queueings another page took over from this one, shown here until the store has them, so what
   * the user does to them here still applies.
   */
  readonly handedOn: ReadonlyArray<Extract<ZenOutboxOp, { op: "queue" }>>;
  /** Commands this window took from a hand-off, by entry id, until the store has the entry. */
  readonly adopted: Readonly<Record<string, string>>;
}

export interface ZenUndoState {
  readonly id: number;
  readonly action: ZenUndoAction;
  /** Null when the action has no way back, such as an answer the agent already has. */
  readonly revert: ZenReopen | null;
  readonly itemKey: string | null;
}

export interface ZenViewState {
  readonly items: ReadonlyArray<ZenItem>;
  readonly current: ZenItem | null;
  readonly index: number;
  /** The item in view left the list without an action from here and stays to say how it ended. */
  readonly keptShown: boolean;
  /** The server no longer lists the item in view: it only says how it ended. */
  readonly ended: boolean;
  /** Items with a refusal the user has not moved past. */
  readonly refused: ReadonlyArray<string>;
}

export interface ZenMachine {
  readonly windowId: string;
  /**
   * What the user gives while its machine is unreachable waits in the outbox until it is back.
   * Without it, nothing is offered while the machine is unreachable.
   */
  readonly offline: boolean;
  /** Every item the server lists, those being closed here included. */
  readonly queue: ReadonlyArray<ZenItem>;
  readonly heardQueue: boolean;
  readonly threads: ReadonlyMap<string, ZenThreadInfo>;
  readonly connected: ReadonlySet<string>;
  /** Connected machines whose config this window loaded, so every command it sends is known. */
  readonly ready: ReadonlySet<string>;
  readonly currentKey: string | null;
  /** How often the user went to another item, so a send landing later moves nobody who did. */
  readonly moves: number;
  /** How often the item in view changed, so a view that left an item is not moved off it again. */
  readonly visits: number;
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
  /** Clicking a page pins a note instead of using the page; it ends with the item. */
  readonly pinMode: boolean;
  readonly outbox: ZenOutboxState;
  readonly undo: ZenUndoState | null;
  /** Done, Keep and Remind given here, by command id, until their send settles. */
  readonly leaving: Readonly<Record<string, ZenLeaving>>;
  /** Items whose Done, Keep or Remind from here landed, with their thread: once off the list,
   * they are not kept in view. */
  readonly left: Readonly<Record<string, string>>;
  /** Items a Done, Keep or Remind from here landed on, with their thread, until the list drops them. */
  readonly doneOn: Readonly<Record<string, string>>;
}

export interface ZenMessage {
  readonly text: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export type ZenToast =
  /** `about` names the command ids of what the toast speaks for. */
  | { readonly kind: "lost"; readonly about: ReadonlyArray<string> }
  | { readonly kind: "store-failed" }
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "unsent";
      readonly entry: "answer" | "message";
      readonly thread: ScopedThreadRef;
      readonly kept: boolean;
      readonly message: string | null;
      readonly expired?: true;
      readonly about: ReadonlyArray<string>;
    }
  | { readonly kind: "pins-moved"; readonly thread: ScopedThreadRef }
  /** A send made while connected failed; pinned notes offer to go again. */
  | {
      readonly kind: "send-failed";
      readonly what: "answer" | "decision" | "message" | "notes";
      readonly thread: ScopedThreadRef;
      readonly message: string | null;
      readonly notesKey: string | null;
    }
  | {
      readonly kind: "undo-failed";
      readonly thread: ScopedThreadRef;
      readonly message: string | null;
      readonly about: ReadonlyArray<string>;
    };

/** One command a send makes; every one with a command id is answered from its receipt if repeated. */
export type ZenSendStep =
  | {
      readonly kind: "respond";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly requestId: RuntimeRequestId;
      readonly answers: Readonly<Record<string, PendingUserInputAnswer>>;
    }
  | {
      readonly kind: "decide";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly requestId: RuntimeRequestId;
      readonly decision: ProviderApprovalDecision;
      readonly feedback: string | null;
    }
  | {
      readonly kind: "message";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly messageId: MessageId;
      readonly message: ZenMessage;
    }
  | {
      readonly kind: "snooze";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly until: string;
    }
  | {
      readonly kind: "unsnooze" | "pin" | "unpin" | "unread";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
    }
  | {
      readonly kind: "visit";
      readonly commandId: CommandId;
      readonly thread: ScopedThreadRef;
      readonly visitedAt: string;
    }
  | {
      readonly kind: "close-item" | "reopen-item";
      readonly environmentId: EnvironmentId;
      readonly itemId: OpenItemId;
    };

export type ZenEffect =
  /** One command to the machine; its result comes back as `sent` under the same id. */
  | { readonly type: "send"; readonly id: string; readonly step: ZenSendStep }
  /** One change to the shared outbox; how it went comes back as `stored` or `store-failed`. */
  | { readonly type: "store"; readonly write: number; readonly ops: ReadonlyArray<ZenOutboxOp> }
  /** Read the shared outbox again after an earlier open or read failed. */
  | { readonly type: "read-store" }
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
  | {
      readonly type: "connected";
      readonly environmentIds: ReadonlySet<string>;
      readonly ready: ReadonlySet<string>;
    }
  /** The outbox as the store holds it: after one of this window's changes, or as read. */
  | {
      readonly type: "stored";
      readonly write: number | null;
      readonly entries: ZenOutboxEntries;
      readonly gone: ZenOutboxGone;
      readonly receipts?: ZenOutboxReceipts;
      readonly results?: ReadonlyArray<ZenOutboxOpResult>;
    }
  /** Changes a closed page handed on, which this window stores as its own. */
  | { readonly type: "adopt"; readonly ops: ReadonlyArray<ZenOutboxOp> }
  /** Back from the back-forward cache, this page found what it handed on taken by another. */
  | { readonly type: "handed-off" }
  /** What this tab's page had not sent before it reloaded. */
  | { readonly type: "drafts"; readonly saved: ZenDrafts }
  | { readonly type: "store-failed"; readonly write: number; readonly uncertain?: boolean }
  | { readonly type: "store-read-failed" }
  | { readonly type: "sent"; readonly id: string; readonly result: ZenSendResult }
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
  | { readonly type: "pin-mode"; readonly on: boolean }
  /** A click on a page; it pins only one the reader made while pinning. */
  | { readonly type: "pin-add"; readonly pin: Omit<ZenPin, "note">; readonly active: boolean }
  | { readonly type: "pin-note"; readonly key: string; readonly id: string; readonly note: string }
  | { readonly type: "pin-remove"; readonly key: string; readonly id: string }
  | { readonly type: "send-notes"; readonly key: string }
  | { readonly type: "snooze"; readonly until: string }
  | { readonly type: "done" }
  | { readonly type: "keep" }
  | { readonly type: "undo" }
  | { readonly type: "undo-expired"; readonly id: number }
  | { readonly type: "take-back"; readonly id: string };

/** What a step reads of the world: the clock and fresh ids. */
export interface ZenIo {
  readonly now: number;
  readonly newId: () => string;
}

const NO_OUTCOMES: ReadonlyMap<string, ZenRequestOutcome> = new Map();
const RECENT_CARDS = 8;
// How long before a change the store refused is tried again.
const STORE_RETRY_MS = 5_000;
// How long a window waits to claim an entry again after the store refused its claim.
const CLAIM_PAUSE_MS = 1_000;

export function zenMachine(
  windowId: string,
  options: { readonly offline?: boolean } = {},
): ZenMachine {
  return {
    windowId,
    offline: options.offline ?? true,
    queue: [],
    heardQueue: false,
    threads: new Map(),
    connected: new Set(),
    ready: new Set(),
    currentKey: null,
    moves: 0,
    visits: 0,
    shown: null,
    view: { items: [], current: null, index: 0, keptShown: false, ended: false, refused: [] },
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
    pinMode: false,
    outbox: {
      loaded: false,
      stored: {},
      storedGone: {},
      storedReceipts: {},
      entries: {},
      gone: {},
      receipts: {},
      writes: [],
      nextWrite: 1,
      storeFailed: false,
      readFailures: 0,
      retryStoreAt: null,
      sending: {},
      claimRefused: {},
      handedOn: [],
      adopted: {},
    },
    undo: null,
    leaving: {},
    left: {},
    doneOn: {},
  };
}

interface Ctx {
  s: ZenMachine;
  readonly io: ZenIo;
  readonly effects: ZenEffect[];
  /** An answer the user gave in this step while other sections still showed. */
  answered?: {
    readonly from: ZenFrom;
    readonly thread: ScopedThreadRef;
    readonly requestId: string;
  };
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
const threadOf = (entry: ZenOutboxEntry): ScopedThreadRef =>
  ({ environmentId: entry.environmentId, threadId: entry.threadId }) as ScopedThreadRef;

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

/**
 * One change to the shared outbox. This window shows it at once; what it moves elsewhere (text
 * to the message box, pins back, a toast) waits for the store to say it took, so only the window
 * whose change took does it. Returns how it went in this window's copy.
 */
function stampOps(
  windowId: string,
  writeId: number,
  ops: ReadonlyArray<ZenOutboxOp>,
): ReadonlyArray<ZenOutboxOp> {
  return ops.map((op, index) => {
    if (op.op !== "queue" && op.op !== "take-back" && op.op !== "settle") return op;
    if (op.opId !== undefined) return op;
    return { ...op, opId: `${windowId}:${writeId}:${index}` };
  });
}

function writeOutbox(
  ctx: Ctx,
  rawOps: ReadonlyArray<ZenOutboxOp>,
  follows: ReadonlyArray<{ readonly op: number; readonly follow: ZenThen }> = [],
): ReadonlyArray<ZenOutboxOpResult> {
  const outbox = ctx.s.outbox;
  const stamped = stampOps(ctx.s.windowId, outbox.nextWrite, rawOps);
  const applied = applyZenOutboxOps(
    outbox.entries,
    stamped,
    ctx.io.now,
    outbox.gone,
    outbox.receipts,
  );
  // What a queueing replaced here stays replaced in a store that never held it.
  const ops = stamped.map((op, index) => {
    const removed = applied.results[index]?.removed ?? [];
    return op.op === "queue" && removed.length > 0
      ? { ...op, ends: removed.map((gone) => gone.commandId) }
      : op;
  });
  // The store takes changes in the order they were made, so none goes ahead of one it refused.
  const behind = outbox.writes.some((candidate) => candidate.failed);
  const write: ZenWrite = {
    id: outbox.nextWrite,
    ops,
    follows,
    optimistic: applied.results,
    failed: behind,
    ...(behind ? { held: true as const } : {}),
  };
  setOutbox(ctx, {
    entries: applied.entries,
    gone: applied.gone,
    receipts: applied.receipts,
    writes: [...outbox.writes, write],
    nextWrite: outbox.nextWrite + 1,
  });
  if (!behind) ctx.effects.push({ type: "store", write: write.id, ops });
  return applied.results;
}

/**
 * An entry the store has not got and no change on its way to the store carries; before the first
 * read, only a store that already failed lets this window know its own entry is not stored.
 * A queueing that timed out may still have committed, so this window does not send it alone.
 */
function onlyHere(outbox: ZenOutboxState, id: string) {
  if (outbox.stored[id] !== undefined) return false;
  if (
    outbox.writes.some(
      (write) =>
        (!write.failed || write.hadUncertain === true) &&
        write.ops.some((op) => op.op === "queue" && op.entry.id === id),
    )
  )
    return false;
  return outbox.writes.some(
    (write) =>
      write.failed &&
      write.hadUncertain !== true &&
      write.ops.some((op) => op.op === "queue" && op.entry.id === id),
  );
}

/**
 * What may go out from here while the store refuses changes: an entry this window queued and only
 * it holds. A closed page's hand-off may sit in another window too, so it waits for the store.
 */
function ownOnlyHere(s: ZenMachine, entry: ZenOutboxEntry) {
  return (
    entry.queuedBy === s.windowId &&
    s.outbox.adopted[entry.id] !== entry.commandId &&
    onlyHere(s.outbox, entry.id)
  );
}

/** The store's outbox with this window's unconfirmed changes on top. */
function viewOf(
  stored: ZenOutboxEntries,
  gone: ZenOutboxGone,
  receipts: ZenOutboxReceipts,
  writes: ReadonlyArray<ZenWrite>,
  now: number,
  handedOn: ReadonlyArray<ZenOutboxOp>,
) {
  return [handedOn, ...writes.map((write) => write.ops)].reduce<{
    entries: ZenOutboxEntries;
    gone: ZenOutboxGone;
    receipts: ZenOutboxReceipts;
  }>((view, ops) => applyZenOutboxOps(view.entries, ops, now, view.gone, view.receipts), {
    entries: stored,
    gone,
    receipts,
  });
}

/**
 * What this window has not stored yet that a user gave: a closing page hands it on. An entry goes
 * as this window last saw it, so one already tried stays tried and is never replaced. A reply or
 * notes still out goes on too, under its own command id, so the next page neither loses nor
 * repeats it.
 */
export function zenHandOff(state: ZenMachine): ReadonlyArray<ZenOutboxOp> {
  const entries = state.outbox.entries;
  const unstoredQueued = new Set<string>();
  const maybeStoredQueued = new Set<string>();
  const settledOk = new Set<string>();
  const pendingRefused = new Set<string>();
  const handledRefused = new Set<string>();
  const droppedRefused = new Set<string>();
  const removedByHandled = new Set<string>();
  const takenBackHere = new Set<string>();
  const droppedHere = new Set<string>();
  const replacedHere = new Set<string>();
  const replacedBy = new Map<string, string>();
  // Commands a later queueing here replaced, even ones this page held only as handed on: a copy
  // adopted back afterwards is stale.
  const endedHere = new Set<string>();
  const queuedByOf = new Map<string, string | undefined>();
  for (const write of state.outbox.writes) {
    for (const [index, op] of write.ops.entries()) {
      if (op.op === "queue") {
        for (const ended of op.ends ?? []) endedHere.add(ended);
        unstoredQueued.add(op.entry.commandId);
        if (!write.failed || write.hadUncertain === true) maybeStoredQueued.add(op.entry.commandId);
        queuedByOf.set(op.entry.commandId, op.entry.queuedBy);
        for (const gone of write.optimistic[index]?.removed ?? []) {
          replacedBy.set(gone.commandId, op.entry.commandId);
          if (unstoredQueued.has(gone.commandId)) replacedHere.add(gone.commandId);
        }
        continue;
      }
      if (op.op === "drop") {
        if (unstoredQueued.has(op.commandId)) {
          droppedHere.add(op.commandId);
          for (const gone of write.optimistic[index]?.removed ?? [])
            droppedHere.add(gone.commandId);
        }
        continue;
      }
      if (op.op === "take-back") {
        const pending = write.follows.some(
          (item) => item.op === index && item.follow.kind === "taken-back",
        );
        if (!pending && unstoredQueued.has(op.commandId)) {
          takenBackHere.add(op.commandId);
          for (const gone of write.optimistic[index]?.removed ?? [])
            takenBackHere.add(gone.commandId);
        }
        continue;
      }
      if (op.op !== "settle") continue;
      if (op.outcome === "ok") {
        settledOk.add(op.commandId);
        continue;
      }
      const pending = write.follows.some(
        (item) => item.op === index && item.follow.kind === "settled",
      );
      if (pending) {
        pendingRefused.add(op.commandId);
        continue;
      }
      handledRefused.add(op.commandId);
      if (op.drop) droppedRefused.add(op.commandId);
      for (const gone of write.optimistic[index]?.removed ?? [])
        removedByHandled.add(gone.commandId);
    }
  }
  const finalCommand = (commandId: string) => {
    let current = commandId;
    const visited = new Set<string>();
    while (replacedBy.has(current) && !visited.has(current)) {
      visited.add(current);
      current = replacedBy.get(current)!;
    }
    return current;
  };
  const rawUnstored = state.outbox.writes.flatMap((write) =>
    write.ops.flatMap((op, index): ReadonlyArray<ZenOutboxOp> => {
      if (op.op === "take-back") {
        if (takenBackHere.has(op.commandId)) return [];
        const held =
          write.optimistic[index]?.removed ??
          state.outbox.handedOn.flatMap((queued) =>
            queued.entry.id === op.id && queued.entry.commandId === op.commandId
              ? [queued.entry]
              : [],
          );
        return [held.length > 0 ? { ...op, held } : op];
      }
      if (op.op === "settle" && op.outcome === "ok") {
        const onlyLocal = unstoredQueued.has(op.commandId) && !maybeStoredQueued.has(op.commandId);
        const sameAtomicQueue =
          write.hadUncertain !== true &&
          write.ops.some(
            (prev, prevIndex) =>
              prevIndex < index && prev.op === "queue" && prev.entry.commandId === op.commandId,
          );
        return onlyLocal || sameAtomicQueue ? [] : [op];
      }
      if (op.op === "settle" && op.outcome === "refused") {
        const match = write.follows.find(
          (item) => item.op === index && item.follow.kind === "settled",
        );
        if (match?.follow.kind !== "settled") return [];
        return [{ ...op, entry: match.follow.entry }];
      }
      // A drop of an entry the store holds, such as a refusal the user moved past, still has to go.
      if (op.op === "drop") return droppedHere.has(op.commandId) ? [] : [op];
      if (op.op !== "queue") return [];
      if (
        settledOk.has(op.entry.commandId) ||
        droppedRefused.has(op.entry.commandId) ||
        removedByHandled.has(op.entry.commandId) ||
        takenBackHere.has(op.entry.commandId) ||
        droppedHere.has(op.entry.commandId) ||
        // Another window's notes a replacement here dropped still go: the store finds their answer
        // gone, and the window that takes them on moves them to the message box.
        ((replacedHere.has(op.entry.commandId) || endedHere.has(op.entry.commandId)) &&
          (op.entry.kind !== "message" ||
            op.entry.queuedBy === undefined ||
            op.entry.queuedBy === state.windowId))
      )
        return [];
      const seen = entries[op.entry.id];
      if (seen?.commandId !== op.entry.commandId && handledRefused.has(op.entry.commandId))
        return [];
      const baseOp: Extract<ZenOutboxOp, { op: "queue" }> = (() => {
        if (seen?.commandId !== op.entry.commandId) return op;
        const next: ZenOutboxEntry =
          pendingRefused.has(op.entry.commandId) &&
          seen.kind !== "refused" &&
          seen.settled !== undefined
            ? (({ settled: _settled, ...unsettled }) => unsettled)(seen)
            : seen.settled !== undefined && handledRefused.has(op.entry.commandId)
              ? { ...seen, settled: { ...seen.settled, handled: true as const } }
              : seen;
        if (next.settled !== op.entry.settled) {
          const { opId: _drop, claimReceipts: _claims, ...rest } = op;
          return { ...rest, entry: next };
        }
        return { ...op, entry: next };
      })();
      if (
        baseOp.afterCommand !== undefined &&
        baseOp.entry.kind === "message" &&
        baseOp.entry.after !== undefined
      ) {
        const target = finalCommand(baseOp.afterCommand);
        // Notes go with a replacement only when the same window gave both; another's leave with
        // the answer they were made for.
        if (target !== baseOp.afterCommand && queuedByOf.get(target) !== baseOp.entry.queuedBy)
          return [baseOp];
        if (settledOk.has(target)) {
          const { afterCommand: _afterCommand, ...opRest } = baseOp;
          const { after: _after, ...entryRest } = baseOp.entry;
          return [{ ...opRest, entry: entryRest }];
        }
        if (target !== baseOp.afterCommand) return [{ ...baseOp, afterCommand: target }];
      }
      return [baseOp];
    }),
  );
  // Notes retargeted onto a replacement answer go right after that answer is queued.
  const queuedInUnstored = new Set<string>(
    rawUnstored.flatMap((op) => (op.op === "queue" ? [op.entry.commandId] : [])),
  );
  const deferredByTarget = new Map<string, Array<ZenOutboxOp>>();
  const seenQueued = new Set<string>();
  const unstored: Array<ZenOutboxOp> = [];
  for (const op of rawUnstored) {
    if (
      op.op === "queue" &&
      op.afterCommand !== undefined &&
      queuedInUnstored.has(op.afterCommand) &&
      !seenQueued.has(op.afterCommand)
    ) {
      const bucket = deferredByTarget.get(op.afterCommand) ?? [];
      bucket.push(op);
      deferredByTarget.set(op.afterCommand, bucket);
      continue;
    }
    unstored.push(op);
    if (op.op === "queue") {
      seenQueued.add(op.entry.commandId);
      const waiting = deferredByTarget.get(op.entry.commandId);
      if (waiting !== undefined) {
        unstored.push(...waiting);
        deferredByTarget.delete(op.entry.commandId);
      }
    }
  }
  for (const waiting of deferredByTarget.values()) unstored.push(...waiting);
  const out = Object.values(state.commands).flatMap((command): ReadonlyArray<ZenOutboxOp> => {
    const entry = sentMessageEntry(state, command);
    return entry === null ? [] : [{ op: "queue", entry: { ...entry, attempts: 1 } }];
  });
  // An answer this page replaced stays out of the store even where a stale copy of an earlier
  // hand-off still carries it, and the window that gave it reads it as not counted.
  const ended = [
    ...new Map(
      state.outbox.writes
        .flatMap((write) => write.ops)
        .flatMap((op) =>
          op.op === "queue" &&
          op.entry.kind === "answer" &&
          (replacedHere.has(op.entry.commandId) || endedHere.has(op.entry.commandId))
            ? [[op.entry.commandId, op.entry.id] as const]
            : [],
        ),
    ),
  ].map(([commandId, id]): ZenOutboxOp => ({ op: "take-back", id, commandId }));
  return [...ended, ...unstored, ...out];
}

/**
 * What this window has not sent: kept by the tab across a reload. Pins waiting to go after an
 * answer still out come back with it; pins already sent with a reply or as notes go on in the
 * hand-off instead, so they are never offered to be sent twice.
 */
export function zenDrafts(state: ZenMachine): ZenDrafts {
  const dock: Record<string, string> = { ...state.dock };
  const pins: Record<string, ZenPinSet> = { ...state.pins };
  for (const command of Object.values(state.commands)) {
    if (command.kind === "reply" && (dock[command.dockKey] ?? "").trim() === command.text)
      delete dock[command.dockKey];
    if (command.kind !== "answer" || !command.notesAfter || command.pins === null) continue;
    const key = command.pinKey;
    const kept = pins[key]?.pins.filter(
      (pin) => !command.pins!.pins.some((own) => own.id === pin.id),
    );
    pins[key] = { ...command.pins, pins: [...(kept ?? []), ...command.pins.pins] };
  }
  return { dock, pins, drafts: state.drafts };
}

/** Moves text given offline that can no longer go out to its thread's message box. */
function keepText(ctx: Ctx, entries: ReadonlyArray<ZenOutboxEntry>): boolean {
  let kept = false;
  for (const entry of entries) {
    const text =
      entry.kind === "answer" || entry.kind === "message"
        ? entry.text
        : entry.kind === "read"
          ? entry.notes?.text
          : undefined;
    if (text === undefined) continue;
    ctx.effects.push({ type: "composer", thread: threadOf(entry), text });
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
          zenThreadKey(threadOf(entry)),
          entry.commandId,
          state === undefined || state === "waiting" ? null : "unsure",
        );
    }
    dropClosingOf(ctx, entry.commandId);
    patch(ctx, { leaving: without(ctx.s.leaving, entry.commandId) });
  }
  keepText(ctx, lost);
  ctx.effects.push({
    type: "toast",
    toast: { kind: "lost", about: lost.map((entry) => entry.commandId) },
  });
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
  // A pin comes back once, though two entries that held it in turn both give it back.
  const back = set.pins.filter((pin) => !kept.some((held) => held.id === pin.id));
  patch(ctx, { pins: { ...ctx.s.pins, [key]: { ...set, pins: [...back, ...kept] } } });
}

const messageOf = (ctx: Ctx, thread: ScopedThreadRef, text: string): ZenMessage | null => {
  const info = ctx.s.threads.get(zenThreadKey(thread));
  return info === undefined
    ? null
    : { text, runtimeMode: info.runtimeMode, interactionMode: info.interactionMode };
};

/** Queues an entry; false when this window's copy already holds one that may land in its place. */
function queueEntry(ctx: Ctx, entry: ZenOutboxEntry, extra: ReadonlyArray<ZenOutboxOp> = []) {
  // Notes follow the answer this window sees now, and no answer that takes its place first.
  const after =
    entry.kind === "message" && entry.after !== undefined
      ? ctx.s.outbox.entries[entry.after]?.commandId
      : undefined;
  const results = writeOutbox(
    ctx,
    [
      ...extra,
      {
        op: "queue",
        entry,
        dropOthersNotes: entry.kind === "answer",
        ...(after === undefined ? {} : { afterCommand: after }),
      },
    ],
    [{ op: extra.length, follow: { kind: "queued", entry } }],
  );
  return results[extra.length]!;
}

/** Queues a message to a thread; the entry, or null when it did not take. */
function queueMessage(
  ctx: Ctx,
  input: {
    readonly thread: ScopedThreadRef;
    readonly itemKey: string;
    readonly item: ZenItem | null;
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
    ...(input.item === null ? {} : { item: input.item }),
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
  return queueEntry(ctx, entry).took ? entry : null;
}

/** Offline, a request's pins wait as a message to its thread, sent after its answer. */
function queueNotes(
  ctx: Ctx,
  key: string,
  after: string | null,
  itemKey: string,
  item: ZenItem | null,
) {
  const set = takePins(ctx, key);
  if (set === null) return;
  const text = zenPinsMessage(set.pins);
  if (text === null) return;
  if (
    queueMessage(ctx, { thread: set.thread, itemKey, item, text, after, pins: { key, set } }) ===
    null
  )
    returnPins(ctx, key, set);
}

/** Sends the pins kept under a key to their thread: now when its machine answers, else queued. */
function sendNotes(ctx: Ctx, key: string) {
  const set = ctx.s.pins[key];
  if (set === undefined) return;
  const text = zenPinsMessage(set.pins);
  if (text === null) return;
  if (!ctx.s.connected.has(set.thread.environmentId)) {
    if (!ctx.s.offline) return;
    const item = itemOf(ctx, set.thread);
    queueNotes(ctx, key, null, item?.key ?? `request:${zenThreadKey(set.thread)}`, item);
    return;
  }
  const message = messageOf(ctx, set.thread, text);
  if (message === null) return;
  takePins(ctx, key);
  const commandId = newCommandId(ctx);
  sendDirect(
    ctx,
    { kind: "notes", key, pins: set, thread: set.thread, at: ctx.io.now },
    {
      kind: "message",
      commandId,
      thread: set.thread,
      messageId: MessageId.make(ctx.io.newId()),
      message,
    },
  );
}

/** Starts a send made while connected; it is tracked here only, under its command id. */
function sendDirect(
  ctx: Ctx,
  command: ZenCommand,
  step: Extract<ZenSendStep, { commandId: CommandId }>,
) {
  patch(ctx, { commands: { ...ctx.s.commands, [step.commandId]: { ...command, step } } });
  ctx.effects.push({ type: "send", id: step.commandId, step });
  ctx.effects.push({ type: "wake", at: ctx.io.now + ZEN_STEP_BOUND_MS });
}

/** Pins whose request went without them being sent move to the thread's message box. */
function movePinsToComposer(ctx: Ctx, key: string) {
  const set = takePins(ctx, key);
  if (set === null) return;
  const text = zenPinsMessage(set.pins);
  if (text !== null) ctx.effects.push({ type: "composer", thread: set.thread, text });
  ctx.effects.push({ type: "toast", toast: { kind: "pins-moved", thread: set.thread } });
}

const itemOf = (ctx: Ctx, thread: ScopedThreadRef) =>
  ctx.s.queue.find((item) => zenThreadKey(item.thread) === zenThreadKey(thread)) ?? null;

/**
 * A reply or notes sent while connected, as an outbox entry under its own command id and already
 * tried: any window sends it again, and the server answers a repeat from its receipt, so what the
 * user gave reaches the agent once and never comes back to be sent anew.
 */
function sentMessageEntry(
  s: ZenMachine,
  command: ZenCommand,
): Extract<ZenOutboxEntry, { kind: "message" }> | null {
  const step = command.step;
  if (step?.kind !== "message" || command.kind === "answer") return null;
  const pins =
    command.kind === "reply"
      ? command.pins === null
        ? null
        : { key: command.dockKey, set: command.pins }
      : { key: command.key, set: command.pins };
  const item =
    command.kind === "reply"
      ? command.item
      : (s.queue.find(
          (candidate) => zenThreadKey(candidate.thread) === zenThreadKey(command.thread),
        ) ?? null);
  return {
    id: `message:${step.messageId}`,
    commandId: step.commandId,
    kind: "message",
    environmentId: command.thread.environmentId,
    threadId: command.thread.threadId,
    itemKey: item?.key ?? `request:${zenThreadKey(command.thread)}`,
    ...(item === null ? {} : { item }),
    queuedAt: iso(command.at),
    queuedBy: s.windowId,
    attemptedAt: iso(command.at),
    messageId: step.messageId,
    text: step.message.text,
    runtimeMode: step.message.runtimeMode,
    interactionMode: step.message.interactionMode,
    ...(pins === null
      ? {}
      : { pins: { key: pins.key, requestId: pins.set.requestId, pins: pins.set.pins } }),
  };
}

/** A reply or notes whose outcome nobody knows goes on from the outbox after a wait. */
function sendFromOutbox(ctx: Ctx, command: ZenCommand): boolean {
  const entry = sentMessageEntry(ctx.s, command);
  if (entry === null) return false;
  const at = ctx.io.now + threadOutboxRetryDelayMs(1);
  queueEntry(ctx, { ...entry, attempts: 1, retryAt: iso(at) });
  ctx.effects.push({ type: "wake", at });
  return true;
}

// What the user sees.

const answerOf = (s: ZenMachine, item: ZenItem) =>
  item.requestId === null
    ? undefined
    : s.answers[zenRequestMark(item.thread.environmentId, item.requestId)];

/** An item whose request an answer from here hides, so moving on passes it. */
const answeredItem = (s: ZenMachine, item: ZenItem) => zenAnswerHides(answerOf(s, item));

/** Text or pins the user left on the card in view for an item, which keep the card in view. */
function cardHasWork(s: ZenMachine, item: ZenItem) {
  const thread = s.card.thread;
  if (s.card.key !== item.key || thread === null) return false;
  const keys = [item.key, ...s.card.known.map((section) => markOf(thread, section.requestId))];
  return keys.some((key) => s.pins[key] !== undefined || s.dock[key] !== undefined);
}

/** The item's card still shows a request that waits, so an answer to another left it in use. */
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

function fromView(ctx: Ctx): ZenFrom {
  const s = ctx.s;
  return {
    items: s.view.items,
    index: s.view.index,
    keptShown: s.view.keptShown,
    currentKey: s.currentKey,
    moves: s.moves,
    visits: s.visits,
    refused: refusals(s).flatMap((entry) => (entry.itemKey === s.currentKey ? [entry.id] : [])),
  };
}

/**
 * Goes to an item; what the item left showed refused when the user acted there was seen. An item
 * the user opens again is no longer one they are closing; one Zen moves to for its refusal still is.
 */
function go(ctx: Ctx, key: string | null, seen?: ReadonlyArray<string>, reopens = true) {
  if (ctx.s.currentKey === key) return;
  if (ctx.s.currentKey !== null) dropRefusals(ctx, ctx.s.currentKey, seen);
  patch(ctx, {
    currentKey: key,
    closing: key === null || !reopens ? ctx.s.closing : without(ctx.s.closing, key),
  });
}

/** Leaves the item the user acted on for the one after it as they saw the list. */
function advance(ctx: Ctx, from: ZenFrom) {
  const s = ctx.s;
  if (s.moves !== from.moves || s.visits !== from.visits) return;
  const live = new Map([...s.queue, ...refusedItems(s)].map((item) => [item.key, item]));
  const closing = closingShown(s);
  const refused = new Set(refusals(s).map((entry) => entry.itemKey));
  go(
    ctx,
    zenFollowingKey({
      items: from.items,
      index: from.index,
      keptShown: from.keptShown,
      currentAtAction: from.currentKey,
      currentKey: s.currentKey,
      // An item that left the list since the user saw it is no place to go; one still listed
      // asks what it asks now, or shows what was refused on it.
      skip: (item) => {
        const now = live.get(item.key);
        if (now === undefined || closing[item.key] !== undefined) return true;
        return answeredItem(s, now) && !refused.has(item.key);
      },
    }),
    from.refused,
    false,
  );
}

function setUndo(
  ctx: Ctx,
  action: ZenUndoAction,
  revert: ZenReopen | null,
  itemKey: string | null,
) {
  patch(ctx, { undo: { id: (ctx.s.undo?.id ?? 0) + 1, action, revert, itemKey } });
}

const liveSections = (s: ZenMachine) => s.card.sections.filter((section) => section.ended === null);
const cardThreadKey = (s: ZenMachine) =>
  s.card.thread === null ? null : zenThreadKey(s.card.thread);
const online = (s: ZenMachine) =>
  s.card.thread !== null && s.connected.has(s.card.thread.environmentId);
/** Whether the user may act on a thread of this machine now. */
const canAct = (s: ZenMachine, environmentId: string) =>
  s.offline || s.connected.has(environmentId);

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
    ownQueued: entry !== undefined && zenCanTakeBack(s, entry),
    /** A window tried to send the waiting answer: it may land, so it can no longer change. */
    fixed: entry !== undefined && !canTakeBackZenOutbox(entry),
    sending: Object.entries(answer?.commands ?? {}).some(
      ([commandId, state]) => state === "sending" && s.commands[commandId]?.kind === "answer",
    ),
  };
}

/** An answer this window sends now, by itself or from the outbox. */
const answerOnItsWay = (s: ZenMachine, thread: ScopedThreadRef, requestId: string) =>
  zenRequestState(s, thread, requestId).sending ||
  s.outbox.sending[zenOutboxAnswerId(thread.environmentId, requestId)]?.sendId != null;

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

/** An entry on its way now, from this window or another. */
export function zenEntrySending(s: ZenMachine, entry: ZenOutboxEntry, now: number) {
  return (
    s.outbox.sending[entry.id]?.sendId != null ||
    zenOutboxHeldUntil(entry, now, s.windowId) !== null
  );
}

/** What this window may take back: an answer or message it queued that no window tried yet. */
export function zenCanTakeBack(s: ZenMachine, entry: ZenOutboxEntry) {
  return (
    (entry.kind === "answer" || entry.kind === "message") &&
    entry.queuedBy === s.windowId &&
    entry.settled === undefined &&
    canTakeBackZenOutbox(entry)
  );
}

/** Takes back an entry this window queued and no window tried yet, with the notes after it. */
function takeBack(ctx: Ctx, id: string): boolean {
  const entry = ctx.s.outbox.entries[id];
  if (entry === undefined || !zenCanTakeBack(ctx.s, entry)) return false;
  const flag = Object.entries(ctx.s.closing).find(
    ([, closing]) => entry.commandId in closing.commands,
  );
  const closed =
    flag === undefined
      ? {}
      : {
          closed: {
            key: flag[0],
            thread: flag[1].thread,
            revision: flag[1].revisions[entry.commandId] ?? "",
          },
        };
  // What it takes back with it, so the store ends those too when it never held them.
  const held =
    applyZenOutboxOps(
      ctx.s.outbox.entries,
      [{ op: "take-back", id, commandId: entry.commandId }],
      ctx.io.now,
    ).results[0]?.removed ?? [];
  const [result] = writeOutbox(
    ctx,
    [
      {
        op: "take-back",
        id,
        commandId: entry.commandId,
        ...(held.length > 0 ? { held } : {}),
      },
    ],
    [{ op: 0, follow: { kind: "taken-back", id, ...closed } }],
  );
  // What it closed waits again at once; its pins come back once the store took it back.
  if (result!.took) dropClosingOf(ctx, entry.commandId);
  return result!.took;
}

/** What the store says this window took back: its marks clear and pinned notes come back. */
function tookBack(ctx: Ctx, removed: ReadonlyArray<ZenOutboxEntry>, adopted: boolean) {
  const others: ZenOutboxEntry[] = [];
  for (const gone of removed) {
    const thread = threadOf(gone);
    if (gone.kind === "answer")
      setCommandState(
        ctx,
        markOf(thread, gone.requestId),
        zenThreadKey(thread),
        gone.commandId,
        null,
      );
    // Notes another window pinned cannot go back to its pages from here; a closed page's come here.
    if (
      gone.kind === "message" &&
      !adopted &&
      gone.queuedBy !== undefined &&
      gone.queuedBy !== ctx.s.windowId
    )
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
        thread: threadOf(others[0]!),
        kept: keepText(ctx, others),
        message: null,
        about: others.map((gone) => gone.commandId),
      },
    });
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
    item,
    requestId: userInput.requestId,
    answers,
    ...(typed.length > 0 ? { text: typed } : {}),
    queuedAt: iso(ctx.io.now),
    queuedBy: ctx.s.windowId,
  };
  if (!queueEntry(ctx, entry).took) return false;
  const mark = markOf(thread, userInput.requestId);
  if (previous !== undefined)
    setCommandState(ctx, mark, zenThreadKey(thread), previous.commandId, null);
  setCommandState(ctx, mark, zenThreadKey(thread), entry.commandId, "waiting");
  return true;
}

/**
 * What the store says came of an entry this window queued. One that went out from here and ended
 * while the store refused changes was dealt with as it ended, whatever the store says of it now.
 */
function queued(ctx: Ctx, entry: ZenOutboxEntry, result: ZenOutboxOpResult, endedHere: boolean) {
  if (!result.took) {
    if (endedHere) return;
    // Notes whose answer did not stay come back to their page, which decides where they go; a
    // closed page's go to the message box, since they were written for that page's answer.
    if (result.orphaned === true && entry.kind === "message" && entry.pins !== undefined) {
      if (entry.queuedBy === undefined || entry.queuedBy === ctx.s.windowId)
        returnPins(ctx, entry.pins.key, {
          thread: threadOf(entry),
          requestId: entry.pins.requestId ?? null,
          pins: entry.pins.pins,
        });
      else
        ctx.effects.push({
          type: "toast",
          toast: {
            kind: "unsent",
            entry: "message",
            thread: threadOf(entry),
            kept: keepText(ctx, [entry]),
            message: null,
            about: [entry.commandId],
          },
        });
    }
    // One that left the outbox already went out or was taken back.
    else if (result.gone !== true) lostEntries(ctx, [entry]);
    return;
  }
  const replaced = result.removed.find((gone) => gone.id === entry.id);
  // A closed page handed it on already ended, before its end reached the store: what that end
  // does happens here, once, where the store first took it (unless the closing page already did it).
  if (
    entry.settled !== undefined &&
    entry.settled.handled !== true &&
    replaced?.commandId !== entry.commandId
  )
    settledHere(
      ctx,
      {
        kind: "settled",
        entry,
        outcome: entry.settled.outcome,
        message: entry.settled.message ?? null,
        notesSent: entry.settled.notesSent === true,
        ...(entry.settled.expired === true ? { expired: true as const } : {}),
      },
      [],
    );
  // Text typed for the answer this one replaces, in any window, goes to the message box.
  if (
    replaced?.kind === "answer" &&
    replaced.settled === undefined &&
    entry.kind === "answer" &&
    replaced.text !== entry.text
  )
    keepText(ctx, [replaced]);
  // Notes another window queued after its own answer were written for that answer, not this one.
  const others = result.removed.filter((gone) => gone.id !== entry.id);
  if (others.length > 0)
    ctx.effects.push({
      type: "toast",
      toast: {
        kind: "unsent",
        entry: "message",
        thread: threadOf(entry),
        kept: keepText(ctx, others),
        message: null,
        about: others.map((gone) => gone.commandId),
      },
    });
}

/** Starts an answer to a request with its machine connected; its section leaves at once. */
function startAnswer(
  ctx: Ctx,
  section: ZenSection,
  step: (commandId: CommandId) => Extract<ZenSendStep, { kind: "respond" | "decide" }>,
  options: {
    readonly notesAfter: boolean;
    readonly dockKey: string | null;
    readonly advance: ZenFrom | null;
    readonly text: string | null;
  },
) {
  const thread = ctx.s.card.thread!;
  const mark = markOf(thread, section.requestId);
  const commandId = newCommandId(ctx);
  setCommandState(ctx, mark, zenThreadKey(thread), commandId, "sending");
  const pinKey = options.dockKey ?? mark;
  const pins = takePins(ctx, pinKey);
  const send = step(commandId);
  sendDirect(
    ctx,
    {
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
      what: send.kind === "respond" ? "answer" : "decision",
      item: ctx.s.view.current!,
      text: options.text ?? (send.kind === "respond" ? answerText(send.answers) : null),
      at: ctx.io.now,
    },
    send,
  );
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
  const from = fromView(ctx);
  // An answer waiting in the outbox is replaced there, never raced by a send from here.
  if (!online(ctx.s) || state.queued) {
    if (state.fixed || !canAct(ctx.s, thread.environmentId)) return;
    if (answers === null) {
      takeBack(ctx, zenOutboxAnswerId(thread.environmentId, userInput.requestId));
      return;
    }
    // What was typed is kept should the machine refuse it.
    const typed = userInput.questions
      .map((question) => drafts[question.id]?.customAnswer?.trim() ?? "")
      .filter(Boolean)
      .join("\n\n");
    if (!queueAnswer(ctx, userInput, answers, typed)) return;
    queueNotes(
      ctx,
      markOf(thread, section.requestId),
      zenOutboxAnswerId(thread.environmentId, userInput.requestId),
      ctx.s.view.current!.key,
      ctx.s.view.current,
    );
    if (online(ctx.s)) ctx.answered = { from, thread, requestId: section.requestId };
    return;
  }
  if (answers === null || state.sending) return;
  const othersWaiting = liveSections(ctx.s).length > 1;
  startAnswer(
    ctx,
    section,
    (commandId) => ({
      kind: "respond",
      commandId,
      thread,
      requestId: userInput.requestId,
      answers,
    }),
    { notesAfter: true, dockKey: null, advance: null, text: null },
  );
  if (!othersWaiting) advance(ctx, from);
  else ctx.answered = { from, thread, requestId: section.requestId };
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

const leaveAction = (entry: Extract<ZenOutboxEntry, { kind: "read" | "snooze" }>) =>
  entry.kind === "snooze"
    ? ("snooze" as const)
    : entry.keep
      ? ("keep" as const)
      : ("done" as const);

const isLeave = (
  entry: ZenOutboxEntry,
): entry is Extract<ZenOutboxEntry, { kind: "read" | "snooze" }> =>
  entry.kind === "read" || entry.kind === "snooze";

/** A Done, Keep or Remind of an item still to settle: on its way now, or waiting to be sent. */
export function zenLeavePending(
  s: ZenMachine,
  itemKey: string,
  now: number,
): { readonly action: "done" | "keep" | "snooze"; readonly sending: boolean } | null {
  for (const entry of Object.values(s.outbox.entries)) {
    if (entry.itemKey !== itemKey || entry.settled !== undefined || !isLeave(entry)) continue;
    const sending =
      s.outbox.sending[entry.id]?.sendId != null ||
      zenOutboxHeldUntil(entry, now, s.windowId) !== null;
    return { action: leaveAction(entry), sending };
  }
  return null;
}

const answerText = (answers: Readonly<Record<string, PendingUserInputAnswer>>) =>
  Object.values(answers)
    .flatMap((answer) => (typeof answer === "string" ? [answer] : answer))
    .join(", ") || null;

/** What a refused entry tells on its item's card; an undo's refusal only a toast tells. */
function refusalOf(entry: ZenOutboxEntry): ZenRefusal | null {
  if (entry.settled?.outcome !== "refused" || !zenOutboxShowsRefusal(entry)) return null;
  const base = {
    id: entry.id,
    message: entry.settled.message ?? null,
    expired: entry.settled.expired === true,
    requestId: null,
  };
  switch (entry.kind) {
    case "answer":
      return {
        ...base,
        action: "answer",
        text: entry.text ?? answerText(entry.answers),
        requestId: entry.requestId,
      };
    case "message":
      return { ...base, action: "message", text: entry.pins === undefined ? entry.text : null };
    case "read":
    case "snooze":
      return { ...base, action: leaveAction(entry), text: null };
    case "refused":
      return { ...base, action: entry.what, text: entry.text ?? null, requestId: entry.requestId };
    case "reopen":
      return null;
  }
}

const refusals = (s: ZenMachine) =>
  Object.values(s.outbox.entries)
    .filter((entry) => refusalOf(entry) !== null)
    .toSorted((left, right) => left.settled!.at.localeCompare(right.settled!.at));

/** What the machine refused on an item, from any window, until the user moves past it. */
export function zenRefusals(s: ZenMachine, itemKey: string): ReadonlyArray<ZenRefusal> {
  return refusals(s).flatMap((entry) => (entry.itemKey === itemKey ? [refusalOf(entry)!] : []));
}

/** Items the server no longer lists that a refusal keeps in Zen, oldest refusal first. */
function refusedItems(s: ZenMachine): ReadonlyArray<ZenItem> {
  const listed = new Set(s.queue.map((item) => item.key));
  const items = new Map<string, ZenItem>();
  for (const entry of refusals(s))
    if (entry.item !== undefined && !listed.has(entry.itemKey) && !items.has(entry.itemKey))
      items.set(entry.itemKey, entry.item);
  return [...items.values()];
}

/** Items the user is closing that stay out of the list: not those with a refusal to see. */
function closingShown(s: ZenMachine): Readonly<Record<string, ZenClosing>> {
  const refused = new Set(refusals(s).map((entry) => entry.itemKey));
  if (refused.size === 0) return s.closing;
  return Object.fromEntries(Object.entries(s.closing).filter(([key]) => !refused.has(key)));
}

/** The user moved past an item: what it showed refused was seen, in every window. */
function dropRefusals(ctx: Ctx, itemKey: string, shown?: ReadonlyArray<string>) {
  const seen = refusals(ctx.s).filter(
    (entry) => entry.itemKey === itemKey && (shown === undefined || shown.includes(entry.id)),
  );
  if (seen.length > 0)
    writeOutbox(
      ctx,
      seen.map((entry) => ({ op: "drop", id: entry.id, commandId: entry.commandId, notes: false })),
    );
}

/** What the user can do with an item: one rule for the buttons and for what the machine takes. */
/** The last Done, Keep or Remind can be taken back now. */
export function zenCanUndo(s: ZenMachine) {
  const revert = s.undo?.revert;
  return revert !== null && revert !== undefined && canAct(s, revert.item.thread.environmentId);
}

export function zenItemActions(s: ZenMachine, item: ZenItem) {
  const info = s.threads.get(zenThreadKey(item.thread));
  // An item the server no longer lists shows only how it ended.
  const open =
    s.doneOn[item.key] === undefined && s.queue.some((listed) => listed.key === item.key);
  // Each goes through the outbox, so only once the machine answers when nothing may wait there.
  const can = open && canAct(s, item.thread.environmentId);
  return {
    done: can && (item.kind === "reply" || item.kind === "openItem"),
    keep: can && item.kind === "reply" && info !== undefined && !info.pinned,
    remind: can && info?.canSnooze === true,
  };
}

/** Queues a Done, Keep or Remind for the item in view; it goes once the store took it. */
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
    item,
    queuedAt: iso(ctx.io.now),
    queuedBy: ctx.s.windowId,
    ...fields,
  } as ZenOutboxEntry;
  // The user acted on the item again: what said an earlier one failed goes.
  const extra = refusals(ctx.s)
    .filter((other) => other.itemKey === item.key)
    .map((other): ZenOutboxOp => ({
      op: "drop",
      id: other.id,
      commandId: other.commandId,
      notes: false,
    }));
  if (!queueEntry(ctx, entry, extra).took) return false;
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
    leaving: { ...ctx.s.leaving, [commandId]: leaving(fromView(ctx)) },
  });
  return true;
}

/** Queues the undo of a Done, Keep or Remind; it goes out like them, and says so if it fails. */
function queueReopen(ctx: Ctx, revert: ZenReopen) {
  const commandId = newCommandId(ctx);
  queueEntry(ctx, {
    id: `reopen:${commandId}`,
    commandId,
    kind: "reopen",
    environmentId: revert.item.thread.environmentId,
    threadId: revert.item.thread.threadId,
    itemKey: revert.item.key,
    item: revert.item,
    queuedAt: iso(ctx.io.now),
    queuedBy: ctx.s.windowId,
    unpin: revert.unpin,
    unsnooze: revert.unsnooze,
    unread: revert.unread,
    openItems: revert.openItems,
  });
}

/** What this window shows once a Done, Keep or Remind of its own settled. */
function leftHere(
  ctx: Ctx,
  commandId: string,
  outcome: "ok" | "refused",
  /** This window's send ended it, so the pins it took are this window's to give back. */
  settledHere: boolean,
  notesSent: boolean,
) {
  const leaving = ctx.s.leaving[commandId];
  if (leaving === undefined) return;
  patch(ctx, { leaving: without(ctx.s.leaving, commandId) });
  const itemKey = leaving.item.key;
  if (outcome === "refused") {
    dropClosingOf(ctx, commandId);
    // Another window's send moved the notes to the message box when it was refused.
    if (settledHere && leaving.kind === "read" && !notesSent)
      returnPins(ctx, itemKey, leaving.pins);
    return;
  }
  if (leaving.kind === "reply") {
    settleClosing(ctx, commandId);
    if (!leaving.staysOpen) setUndo(ctx, "replied", null, null);
    advance(ctx, leaving.from);
    return;
  }
  const thread = zenThreadKey(leaving.item.thread);
  patch(ctx, { doneOn: { ...ctx.s.doneOn, [itemKey]: thread } });
  // Only while the user still holds it: after an undo or a move it is theirs to look at again.
  if (ctx.s.moves === leaving.from.moves)
    patch(ctx, { left: { ...ctx.s.left, [itemKey]: thread } });
  settleClosing(ctx, commandId);
  if (leaving.kind === "read") {
    const item = leaving.item;
    const action = leaving.keep
      ? "kept"
      : item.kind === "openItem" && item.openItems.length > 0
        ? "closed"
        : "done";
    setUndo(
      ctx,
      action,
      {
        item,
        unpin: leaving.keep,
        unsnooze: false,
        unread: item.kind === "reply",
        openItems: item.openItems.map((open) => ({
          environmentId: open.environmentId,
          itemId: open.itemId,
        })),
      },
      itemKey,
    );
  } else
    setUndo(
      ctx,
      "snoozed",
      { item: leaving.item, unpin: false, unsnooze: true, unread: false, openItems: [] },
      itemKey,
    );
  advance(ctx, leaving.from);
}

function dockSend(ctx: Ctx) {
  const s = ctx.s;
  const item = s.view.current;
  const thread = s.card.thread;
  if (item === null || thread === null || s.view.ended) return;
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
  if (!isOnline && (mode === "feedback" || !s.offline)) return;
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
  const from = fromView(ctx);
  const freeQuestion = userInput?.questions[0] ?? null;
  const freeAnswers =
    sendMode === "answer" && userInput !== null && freeQuestion !== null
      ? buildPendingUserInputAnswers(userInput.questions, {
          [freeQuestion.id]: setPendingUserInputCustomAnswer(freeQuestion, undefined, value),
        })
      : null;
  if (sendMode === "answer" && freeAnswers === null) return;
  const waits = sendMode === "answer" && zenRequestState(s, thread, userInput!.requestId).queued;

  if (!isOnline || waits) {
    if (sendMode === "answer") {
      if (!queueAnswer(ctx, userInput!, freeAnswers!, value)) return;
      if (notes !== null)
        queueNotes(
          ctx,
          dockKey,
          zenOutboxAnswerId(thread.environmentId, userInput!.requestId),
          item.key,
          item,
        );
    } else {
      const set = inline === null ? null : (ctx.s.pins[dockKey] ?? null);
      const entry = queueMessage(ctx, {
        thread,
        itemKey: item.key,
        item,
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
        kind: "respond",
        commandId,
        thread,
        requestId: userInput!.requestId,
        answers: freeAnswers!,
      }),
      { notesAfter: true, dockKey, advance: leaves ? from : null, text: typed },
    );
    return;
  }
  if (sendMode === "feedback") {
    // Feedback goes as a decline that carries it; a request that takes none cannot get it.
    if (approval!.supportsFeedback !== true || approval!.responseCapability !== "live") {
      ctx.effects.push({
        type: "toast",
        toast: { kind: "send-failed", what: "decision", thread, message: null, notesKey: null },
      });
      return;
    }
    startAnswer(
      ctx,
      section!,
      (commandId) => ({
        kind: "decide",
        commandId,
        thread,
        requestId: approval!.requestId,
        decision: "decline" as ProviderApprovalDecision,
        feedback: value,
      }),
      { notesAfter: false, dockKey, advance: leaves ? from : null, text: typed },
    );
    return;
  }
  const commandId = newCommandId(ctx);
  const pins = inline === null ? null : takePins(ctx, dockKey);
  if (!staysOpen)
    patch(ctx, {
      closing: {
        ...ctx.s.closing,
        [item.key]: closingWith(
          ctx.s.closing[item.key],
          zenThreadKey(thread),
          commandId,
          item.revision,
        ),
      },
    });
  sendDirect(
    ctx,
    {
      kind: "reply",
      item,
      text: typed,
      dockKey,
      pins,
      staysOpen,
      advance: leaves ? from : null,
      thread,
      at: ctx.io.now,
    },
    {
      kind: "message",
      commandId,
      thread,
      messageId: MessageId.make(ctx.io.newId()),
      message: {
        text: value,
        runtimeMode: info!.runtimeMode,
        interactionMode: info!.interactionMode,
      },
    },
  );
}

/** How a send made while connected ended. */
function settleDirect(ctx: Ctx, commandId: string, result: ZenSendResult | null) {
  const command = ctx.s.commands[commandId];
  if (command === undefined) return;
  patch(ctx, { commands: without(ctx.s.commands, commandId) });
  // No result in time: it may have landed.
  const outcome = result === null ? "unknown" : zenSendOutcome(result, false);
  const movedToOutbox =
    outcome === "unknown" &&
    (command.kind === "notes" || command.kind === "reply") &&
    sendFromOutbox(ctx, command);
  // A failure says so, unless it was only cut off or moved into the outbox to retry.
  if (result?.kind === "failure" && !result.interrupted && !movedToOutbox)
    ctx.effects.push({
      type: "toast",
      toast: {
        kind: "send-failed",
        what:
          command.kind === "answer" ? command.what : command.kind === "notes" ? "notes" : "message",
        thread: command.thread,
        message: result.message,
        notesKey: command.kind === "notes" && command.pins.requestId === null ? command.key : null,
      },
    });
  if (outcome === "refused" && command.kind !== "notes")
    markRefused(ctx, commandId, command, result);
  switch (command.kind) {
    case "answer": {
      const thread = zenThreadKey(command.thread);
      if (outcome !== "ok") {
        setCommandState(
          ctx,
          command.mark,
          thread,
          commandId,
          outcome === "unknown" ? "unsure" : null,
        );
        // Pins in a decision's feedback went with it: a refusal returns them, while an unknown
        // outcome moves them to the message box so they are neither lost nor sent twice.
        if (command.notesAfter || outcome === "refused")
          returnPins(ctx, command.pinKey, command.pins);
        else if (command.pins !== null) {
          const text = zenPinsMessage(command.pins.pins);
          if (text !== null) ctx.effects.push({ type: "composer", thread: command.thread, text });
          ctx.effects.push({
            type: "toast",
            toast: { kind: "pins-moved", thread: command.thread },
          });
        }
        return;
      }
      setCommandState(ctx, command.mark, thread, commandId, "landed");
      if (command.clearsDraft) patch(ctx, { drafts: without(ctx.s.drafts, command.requestId) });
      if (
        command.dockKey !== null &&
        (ctx.s.dock[command.dockKey] ?? "").trim() === (command.text ?? "")
      )
        patch(ctx, { dock: without(ctx.s.dock, command.dockKey) });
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
      if (outcome === "ok" || movedToOutbox) return;
      // Refused notes after an answer would go out again on their own: the message box keeps them.
      if (command.pins.requestId !== null) {
        const text = zenPinsMessage(command.pins.pins);
        if (text !== null) ctx.effects.push({ type: "composer", thread: command.thread, text });
      } else returnPins(ctx, command.key, command.pins);
      return;
    case "reply": {
      const clearDock = (ctx.s.dock[command.dockKey] ?? "").trim() === command.text;
      if (movedToOutbox) {
        patch(ctx, {
          ...(clearDock ? { dock: without(ctx.s.dock, command.dockKey) } : {}),
          ...(command.advance === null
            ? {}
            : {
                leaving: {
                  ...ctx.s.leaving,
                  [commandId]: {
                    kind: "reply",
                    item: command.item,
                    staysOpen: command.staysOpen,
                    from: command.advance,
                  },
                },
              }),
        });
        return;
      }
      if (outcome !== "ok") {
        returnPins(ctx, command.dockKey, command.pins);
        dropClosingOf(ctx, commandId);
        return;
      }
      if (clearDock) patch(ctx, { dock: without(ctx.s.dock, command.dockKey) });
      settleClosing(ctx, commandId);
      if (!command.staysOpen) setUndo(ctx, "replied", null, null);
      if (command.advance !== null) advance(ctx, command.advance);
      return;
    }
  }
}

/**
 * A send made while connected that the machine refused leaves its mark in the outbox, so its item
 * shows the refusal in every window until the user moves past it.
 */
function markRefused(
  ctx: Ctx,
  commandId: string,
  command: Extract<ZenCommand, { kind: "answer" | "reply" }>,
  result: ZenSendResult | null,
) {
  const message = result?.kind === "failure" ? result.message : null;
  const entry: ZenOutboxEntry = {
    id: `refused:${commandId}`,
    commandId: CommandId.make(commandId),
    kind: "refused",
    what: command.kind === "reply" ? "message" : command.what,
    requestId: command.kind === "answer" ? (command.requestId as RuntimeRequestId) : null,
    environmentId: command.thread.environmentId,
    threadId: command.thread.threadId,
    itemKey: command.item.key,
    item: command.item,
    queuedAt: iso(command.at),
    queuedBy: ctx.s.windowId,
    ...(command.text === null || command.text.length === 0 ? {} : { text: command.text }),
    settled: {
      outcome: "refused",
      at: iso(ctx.io.now),
      by: ctx.s.windowId,
      ...(message === null ? {} : { message }),
    },
  };
  writeOutbox(ctx, [{ op: "queue", entry }]);
}

/** The command a step of an entry's send makes; each step has its own id, made from the entry's. */
function stepOf(entry: ZenOutboxEntry, step: string): ZenSendStep {
  const thread = threadOf(entry);
  const stepId = (name: string) => CommandId.make(`${entry.commandId}:${name}`);
  if (step.startsWith("close:") || step.startsWith("reopen:")) {
    const [kind, environmentId, ...itemId] = step.split(":");
    return {
      kind: kind === "close" ? "close-item" : "reopen-item",
      environmentId: environmentId as EnvironmentId,
      itemId: itemId.join(":") as OpenItemId,
    };
  }
  switch (entry.kind) {
    case "answer":
      return {
        kind: "respond",
        commandId: entry.commandId,
        thread,
        requestId: entry.requestId,
        answers: entry.answers,
      };
    case "message":
      return {
        kind: "message",
        commandId: entry.commandId,
        thread,
        messageId: entry.messageId,
        message: {
          text: entry.text,
          runtimeMode: entry.runtimeMode,
          interactionMode: entry.interactionMode,
        },
      };
    case "snooze":
      return { kind: "snooze", commandId: entry.commandId, thread, until: entry.until };
    case "read":
      if (step === "notes" && entry.notes !== undefined)
        return {
          kind: "message",
          commandId: stepId("notes"),
          thread,
          messageId: entry.notes.messageId,
          message: {
            text: entry.notes.text,
            runtimeMode: entry.notes.runtimeMode,
            interactionMode: entry.notes.interactionMode,
          },
        };
      if (step === "visit")
        return { kind: "visit", commandId: stepId("visit"), thread, visitedAt: entry.readAt! };
      return { kind: "pin", commandId: entry.commandId, thread };
    case "reopen":
      return {
        kind: step === "unpin" ? "unpin" : step === "unsnooze" ? "unsnooze" : "unread",
        commandId: stepId(step),
        thread,
      };
    case "refused":
      throw new Error("A refusal mark is never sent.");
  }
}

/** Claims an entry for its next step; the step goes once the store says the claim took. */
function claimStep(ctx: Ctx, entry: ZenOutboxEntry, step: string, landed: ReadonlyArray<string>) {
  setOutbox(ctx, {
    sending: {
      ...ctx.s.outbox.sending,
      [entry.id]: { entry, step, sendId: null, at: ctx.io.now, landed },
    },
  });
  const claim: ZenOutboxOp = {
    op: "claim",
    id: entry.id,
    commandId: entry.commandId,
    by: ctx.s.windowId,
    landed,
  };
  // While the store refuses changes, an entry this window queued and alone holds goes out at once;
  // its claim stays in this window's changes, so the store gets the entry claimed when it recovers.
  if (ctx.s.outbox.storeFailed && ownOnlyHere(ctx.s, entry)) {
    writeOutbox(ctx, [claim]);
    sendStep(ctx, entry.id, entry.commandId);
    return;
  }
  writeOutbox(
    ctx,
    [claim],
    [{ op: 0, follow: { kind: "claim", id: entry.id, commandId: entry.commandId, step, landed } }],
  );
}

/** The claim took: the step goes out, bounded, under an id that tells its result from a late one. */
function sendStep(ctx: Ctx, id: string, commandId: string) {
  const sending = ctx.s.outbox.sending[id];
  if (sending === undefined || sending.entry.commandId !== commandId) return;
  const entry = ctx.s.outbox.entries[id] ?? sending.entry;
  // An end this window took on meanwhile, as from a closed page's hand-off, ends the send too.
  const stored = ctx.s.outbox.entries[id];
  if (
    (entry.commandId === commandId && entry.settled !== undefined) ||
    (stored?.commandId !== commandId && ctx.s.outbox.gone[commandId] !== undefined)
  ) {
    setOutbox(ctx, { sending: without(ctx.s.outbox.sending, id) });
    return;
  }
  const sendId = `${id}#${sending.step}#${ctx.io.newId()}`;
  setOutbox(ctx, {
    sending: { ...ctx.s.outbox.sending, [id]: { ...sending, entry, sendId, at: ctx.io.now } },
  });
  if (entry.kind === "answer" && entry.queuedBy === ctx.s.windowId && sending.landed.length === 0) {
    const thread = threadOf(entry);
    const mark = markOf(thread, entry.requestId);
    setCommandState(ctx, mark, zenThreadKey(thread), entry.commandId, "sending");
    // Pins added since the answer was given go after it too.
    queueNotes(ctx, mark, entry.id, entry.itemKey, entry.item ?? null);
  }
  ctx.effects.push({ type: "send", id: sendId, step: stepOf(entry, sending.step) });
  ctx.effects.push({ type: "wake", at: ctx.io.now + ZEN_STEP_BOUND_MS });
}

/** How one step of an entry's send ended: the next step, a wait before trying again, or the end. */
function stepEnded(ctx: Ctx, id: string, sending: ZenSending, result: ZenSendResult | null) {
  const entry = sending.entry;
  const outcome = result === null ? "unknown" : zenSendOutcome(result, true);
  if (outcome === "unknown") {
    setOutbox(ctx, { sending: without(ctx.s.outbox.sending, id) });
    if (entry.kind === "answer" && entry.queuedBy === ctx.s.windowId) {
      const thread = threadOf(entry);
      setCommandState(
        ctx,
        markOf(thread, entry.requestId),
        zenThreadKey(thread),
        entry.commandId,
        "unsure",
      );
    }
    // It may have landed: it goes again under its same command id, from any window, after a wait.
    const attempts = (ctx.s.outbox.entries[id]?.attempts ?? entry.attempts ?? 0) + 1;
    const at = ctx.io.now + threadOutboxRetryDelayMs(attempts);
    writeOutbox(ctx, [
      {
        op: "release",
        id,
        commandId: entry.commandId,
        by: ctx.s.windowId,
        retryAt: iso(at),
        landed: sending.landed,
      },
    ]);
    ctx.effects.push({ type: "wake", at });
    return;
  }
  const landed = outcome === "ok" ? [...sending.landed, sending.step] : sending.landed;
  const next = outcome === "ok" ? zenOutboxNextStep(entry, landed) : null;
  if (next !== null) {
    claimStep(ctx, entry, next, landed);
    return;
  }
  setOutbox(ctx, { sending: without(ctx.s.outbox.sending, id) });
  // The answer landed now: a look at its request after this tells whether it took it.
  if (outcome === "ok" && entry.kind === "answer" && entry.queuedBy === ctx.s.windowId) {
    const thread = threadOf(entry);
    setCommandState(
      ctx,
      markOf(thread, entry.requestId),
      zenThreadKey(thread),
      entry.commandId,
      "landed",
    );
  }
  finish(
    ctx,
    entry,
    outcome === "ok" ? "ok" : "refused",
    result?.kind === "failure" ? result.message : null,
    landed.includes("notes"),
  );
}

/** Ends an entry in the store; its window reads the mark, or this window ends it for good. */
function finish(
  ctx: Ctx,
  entry: ZenOutboxEntry,
  outcome: "ok" | "refused",
  message: string | null,
  notesSent: boolean,
) {
  const own = entry.queuedBy === ctx.s.windowId;
  // A refusal stays so every window's card says so until the user moves past it, except entries
  // with no card refusal (undos and pins-only notes); a landing is gone once its window knows.
  const drop = own && (outcome === "ok" || !zenOutboxShowsRefusal(entry));
  writeOutbox(
    ctx,
    [
      {
        op: "settle",
        id: entry.id,
        commandId: entry.commandId,
        by: ctx.s.windowId,
        outcome,
        message,
        notesSent,
        drop,
      },
    ],
    [{ op: 0, follow: { kind: "settled", entry, outcome, message, notesSent } }],
  );
}

/**
 * An answer this window sent and heard refused that another window's entry took the place of in
 * the store, as when the device refused the change at first: the refusal still shows on its item.
 */
function refusedAfterLeaving(ctx: Ctx, then: Extract<ZenThen, { kind: "settled" }>) {
  const { entry, outcome, message } = then;
  if (entry.kind !== "answer" || outcome !== "refused") return;
  const thread = threadOf(entry);
  setCommandState(
    ctx,
    markOf(thread, entry.requestId),
    zenThreadKey(thread),
    entry.commandId,
    null,
  );
  const kept = keepText(ctx, [entry]);
  writeOutbox(ctx, [
    {
      op: "queue",
      entry: {
        id: `refused:${entry.commandId}`,
        commandId: entry.commandId,
        kind: "refused",
        what: "answer",
        requestId: entry.requestId,
        environmentId: entry.environmentId,
        threadId: entry.threadId,
        itemKey: entry.itemKey,
        ...(entry.item === undefined ? {} : { item: entry.item }),
        queuedAt: entry.queuedAt,
        queuedBy: ctx.s.windowId,
        ...(entry.text === undefined ? {} : { text: entry.text }),
        settled: {
          outcome: "refused",
          at: iso(ctx.io.now),
          by: ctx.s.windowId,
          ...(message === null ? {} : { message }),
        },
      },
    },
  ]);
  ctx.effects.push({
    type: "toast",
    toast: { kind: "unsent", entry: "answer", thread, kept, message, about: [entry.commandId] },
  });
}

/**
 * What the window whose send ended an entry does about it: only that window moves text to the
 * message box or says it failed, so that happens once whatever window queued it.
 */
function settledHere(
  ctx: Ctx,
  then: Extract<ZenThen, { kind: "settled" }>,
  removed: ReadonlyArray<ZenOutboxEntry>,
) {
  const { entry, outcome, message, notesSent } = then;
  const thread = threadOf(entry);
  const expired = then.expired === true ? { expired: true as const } : {};
  switch (entry.kind) {
    case "answer": {
      if (outcome === "ok") {
        settleClosing(ctx, entry.commandId);
        return;
      }
      // Refused, as when the question was answered elsewhere: it can never go out, nor can the
      // notes after it. Typed text and notes move to the thread's message box.
      // Notes this page handed on before it wrote them here are the page that took them's.
      const notes = removed.filter(
        (gone) =>
          gone.id !== entry.id &&
          !(
            ctx.s.outbox.stored[gone.id]?.commandId !== gone.commandId &&
            ctx.s.outbox.handedOn.some((op) => op.entry.commandId === gone.commandId)
          ),
      );
      const kept = keepText(ctx, [entry, ...notes]);
      dropClosingOf(ctx, entry.commandId);
      ctx.effects.push({
        type: "toast",
        toast: {
          kind: "unsent",
          entry: "answer",
          thread,
          kept,
          message,
          ...expired,
          about: [entry, ...notes].map((gone) => gone.commandId),
        },
      });
      return;
    }
    case "message":
      if (outcome === "ok") {
        if (ctx.s.leaving[entry.commandId]?.kind === "reply")
          leftHere(ctx, entry.commandId, "ok", true, false);
        else settleClosing(ctx, entry.commandId);
        return;
      }
      if (ctx.s.leaving[entry.commandId] !== undefined)
        patch(ctx, { leaving: without(ctx.s.leaving, entry.commandId) });
      dropClosingOf(ctx, entry.commandId);
      ctx.effects.push({
        type: "toast",
        toast: {
          kind: "unsent",
          entry: "message",
          thread,
          kept: keepText(ctx, [entry]),
          message,
          ...expired,
          about: [entry.commandId],
        },
      });
      return;
    case "read":
    case "snooze":
      if (ctx.s.leaving[entry.commandId] !== undefined) {
        leftHere(ctx, entry.commandId, outcome, true, notesSent);
        return;
      }
      // Its window is gone, or another: notes that did not go reach the message box from here.
      if (outcome === "refused" && entry.kind === "read" && entry.notes !== undefined && !notesSent)
        ctx.effects.push({
          type: "toast",
          toast: {
            kind: "unsent",
            entry: "message",
            thread,
            kept: keepText(ctx, [entry]),
            message,
            ...expired,
            about: [entry.commandId],
          },
        });
      return;
    case "reopen":
      if (outcome === "refused")
        ctx.effects.push({
          type: "toast",
          toast: { kind: "undo-failed", thread, message, about: [entry.commandId] },
        });
      return;
  }
}

/** What the store said of one of this window's changes. */
function follow(
  ctx: Ctx,
  write: ZenWrite,
  results: ReadonlyArray<ZenOutboxOpResult>,
  handedOn = ctx.s.outbox.handedOn,
) {
  for (const { op, follow: then } of write.follows) {
    const result = results[op]!;
    switch (then.kind) {
      case "claim":
        if (result.took) sendStep(ctx, then.id, then.commandId);
        else if (ctx.s.outbox.sending[then.id]?.sendId === null)
          setOutbox(ctx, {
            sending: without(ctx.s.outbox.sending, then.id),
            claimRefused: { ...ctx.s.outbox.claimRefused, [then.id]: ctx.io.now },
          });
        break;
      case "settled":
        if (result.took) settledHere(ctx, then, result.removed);
        else if (ctx.s.outbox.entries[then.entry.id]?.commandId !== then.entry.commandId)
          refusedAfterLeaving(ctx, then);
        break;
      case "queued": {
        const queueOp = write.ops[op];
        queued(
          ctx,
          then.entry,
          result,
          write.ops.some(
            (op, opIndex) =>
              op.op === "settle" &&
              (op.commandId === then.entry.commandId ||
                (op.outcome === "refused" &&
                  then.entry.kind === "message" &&
                  then.entry.after === op.id &&
                  ((queueOp?.op === "queue" && queueOp.afterCommand === op.commandId) ||
                    (write.optimistic[opIndex]?.removed.some(
                      (gone) => gone.commandId === then.entry.commandId,
                    ) ??
                      false)) &&
                  !write.follows.some(
                    (item) =>
                      item.follow.kind === "settled" &&
                      item.follow.entry.commandId === op.commandId,
                  ))),
          ) ||
            write.ops.some(
              (other, opIndex) =>
                other.op === "take-back" &&
                !write.follows.some(
                  (item) => item.op === opIndex && item.follow.kind === "taken-back",
                ) &&
                (other.commandId === then.entry.commandId ||
                  (write.optimistic[opIndex]?.removed.some(
                    (gone) => gone.commandId === then.entry.commandId,
                  ) ??
                    false)),
            ),
        );
        break;
      }
      case "taken-back": {
        if (result.took) {
          // Taken back before any copy reached the store: what it held comes back from this
          // window's own copy of it, handed on to another page.
          const copies = handedOn.flatMap((op) => (op.entry.id === then.id ? [op.entry] : []));
          const removed =
            result.removed.length > 0
              ? result.removed
              : copies.length > 0
                ? copies
                : (then.held ?? []);
          tookBack(ctx, removed, then.adopted === true);
          break;
        }
        // Another window was already sending it: the item it closes stays closed.
        const entry = ctx.s.outbox.entries[then.id];
        if (then.closed !== undefined && entry !== undefined && entry.settled === undefined)
          patch(ctx, {
            closing: {
              ...ctx.s.closing,
              [then.closed.key]: closingWith(
                ctx.s.closing[then.closed.key],
                then.closed.thread,
                entry.commandId,
                then.closed.revision,
              ),
            },
          });
        break;
      }
    }
  }
}

/** The store refused a change: it is tried again; one about an entry only this window holds goes on. */
function storeFailed(ctx: Ctx, writeId: number, uncertain = false) {
  const outbox = ctx.s.outbox;
  const write = outbox.writes.find((candidate) => candidate.id === writeId);
  if (write === undefined) return;
  const isUncertain = write.hadUncertain === true || uncertain;
  // A claim goes on without the store only for an entry this window queued and alone holds.
  // A queueing waits for the store's word, which can still refuse it, as notes whose answer went.
  // A write that timed out may still have committed, so its follow-ups wait for its retry receipt.
  // What this page handed on another page may store and send, so a change that takes it out waits.
  const handed = new Set(outbox.handedOn.map((op) => op.entry.commandId as string));
  const takesHanded = (op: number) =>
    (write.optimistic[op]?.removed ?? []).some((gone) => handed.has(gone.commandId));
  const goesNow = ({ op, follow: then }: { readonly op: number; readonly follow: ZenThen }) => {
    if (isUncertain || then.kind === "queued") return false;
    // Only a take-back or settle of a queueing the store refused too ends here; one handed on from
    // a closed page may meet its entry in the store or a stale copy in another window, so it waits.
    if (then.kind === "taken-back")
      // One taken from a hand-off may sit in another page too, as the one that handed it on.
      return (
        then.adopted !== true &&
        onlyHere(outbox, then.id) &&
        !takesHanded(op) &&
        outbox.adopted[then.id] === undefined
      );
    if (then.kind === "settled") return then.adopted !== true && onlyHere(outbox, then.entry.id);
    const entry = outbox.entries[then.id];
    return entry !== undefined && ownOnlyHere(ctx.s, entry);
  };
  const now = write.follows.filter(goesNow);
  const later = write.follows.filter((item) => !goesNow(item));
  const retryAt = outbox.retryStoreAt ?? ctx.io.now + STORE_RETRY_MS;
  setOutbox(ctx, {
    writes: outbox.writes.map((candidate) => {
      if (candidate.id !== writeId) return candidate;
      const { held: _held, resultsAt: _resultsAt, ...rest } = candidate;
      return {
        ...rest,
        follows: later,
        failed: true,
        ...(isUncertain ? { hadUncertain: true as const } : {}),
      };
    }),
    storeFailed: true,
    retryStoreAt: retryAt,
  });
  if (!outbox.storeFailed) ctx.effects.push({ type: "toast", toast: { kind: "store-failed" } });
  ctx.effects.push({ type: "wake", at: retryAt });
  follow(ctx, { ...write, follows: now }, write.optimistic);
}

/**
 * Another page took what this page handed on as it went into the back-forward cache: that page
 * stores and finishes it, so this one, back again, neither retries it, acts on how it went, nor
 * goes on sending an entry only the hand-off carried. Its other claims and sends stay its own.
 */
function handedOff(ctx: Ctx) {
  const s = ctx.s;
  const outbox = s.outbox;
  const gaveAway = (id: string) => onlyHere(outbox, id);
  const ownsStill = ({ follow: then }: { readonly follow: ZenThen }) =>
    then.kind === "claim" && !gaveAway(then.id);
  const ownOf = (write: ZenWrite) => {
    const kept = write.ops.flatMap((op, index) =>
      (op.op === "claim" || op.op === "release") && !gaveAway(op.id) ? [index] : [],
    );
    return {
      resultsAt: kept.map((index) => write.resultsAt?.[index] ?? index),
      ops: kept.map((index) => write.ops[index]!),
      optimistic: kept.map((index) => write.optimistic[index]!),
      follows: write.follows.flatMap((item) =>
        ownsStill(item) && kept.includes(item.op) ? [{ ...item, op: kept.indexOf(item.op) }] : [],
      ),
    };
  };
  const writes = outbox.writes.flatMap((write): ReadonlyArray<ZenWrite> => {
    const { resultsAt, ...own } = ownOf(write);
    // A change on its way may still commit, which the taking page learns from its receipt; this
    // window keeps waiting for it only for what stays its own.
    if (!write.failed) return [{ ...write, ...own, resultsAt }];
    return own.ops.length === 0 ? [] : [{ ...write, ...own }];
  });
  const handed = Object.values(s.commands).filter(
    (command) => sentMessageEntry(s, command) !== null,
  );
  const dock = { ...s.dock };
  const leaving = { ...s.leaving };
  for (const [commandId, command] of Object.entries(s.commands)) {
    if (!handed.includes(command) || command.kind !== "reply") continue;
    if ((dock[command.dockKey] ?? "").trim() === command.text) delete dock[command.dockKey];
    // Its landing, read from the store, still moves the user on, as one moved to the outbox does.
    if (command.advance !== null)
      leaving[commandId] = {
        kind: "reply",
        item: command.item,
        staysOpen: command.staysOpen,
        from: command.advance,
      };
  }
  const handedIds = new Set(
    Object.entries(s.commands).flatMap(([commandId, command]) =>
      handed.includes(command) ? [commandId] : [],
    ),
  );
  patch(ctx, {
    commands: Object.fromEntries(
      Object.entries(s.commands).filter(([, command]) => !handed.includes(command)),
    ),
    dock,
    leaving,
    closing: Object.fromEntries(
      Object.entries(s.closing).map(([key, flag]) => {
        const ids = Object.keys(flag.commands).filter((commandId) => handedIds.has(commandId));
        if (ids.length === 0) return [key, flag];
        return [
          key,
          {
            ...flag,
            handed: { ...flag.handed, ...Object.fromEntries(ids.map((id) => [id, true])) },
          },
        ];
      }),
    ),
  });
  // Each as this window last saw it, so one it already tried stays tried.
  // A take-back this page already dealt with leaves nothing of its entry to hand on.
  const tookBackHere = new Set(
    outbox.writes.flatMap((write) =>
      write.ops.flatMap((op, index) =>
        op.op === "take-back" &&
        !write.follows.some((item) => item.op === index && item.follow.kind === "taken-back")
          ? [op.commandId as string]
          : [],
      ),
    ),
  );
  const handedOn = [
    ...outbox.handedOn,
    ...outbox.writes.flatMap((write) =>
      write.ops.flatMap((op): ReadonlyArray<Extract<ZenOutboxOp, { op: "queue" }>> => {
        // Any queueing the store refused went with the hand-off, one that replaces a stored entry too.
        const given =
          write.failed &&
          write.hadUncertain !== true &&
          outbox.stored[op.op === "queue" ? op.entry.id : ""]?.commandId !==
            (op.op === "queue" ? op.entry.commandId : "");
        if (op.op !== "queue" || !(gaveAway(op.entry.id) || given)) return [];
        if (tookBackHere.has(op.entry.commandId)) return [];
        const seen = outbox.entries[op.entry.id];
        return [seen?.commandId === op.entry.commandId ? { ...op, entry: seen } : op];
      }),
    ),
    // A send still out from here went on as an entry tried once, as the hand-off carries it.
    ...handed.flatMap((command): ReadonlyArray<Extract<ZenOutboxOp, { op: "queue" }>> => {
      const entry = sentMessageEntry(s, command);
      return entry === null ? [] : [{ op: "queue", entry: { ...entry, attempts: 1 } }];
    }),
  ];
  setOutbox(ctx, {
    ...viewOf(
      outbox.stored,
      outbox.storedGone,
      outbox.storedReceipts,
      writes,
      ctx.io.now,
      handedOn,
    ),
    writes,
    handedOn,
    sending: Object.fromEntries(Object.entries(outbox.sending).filter(([id]) => !gaveAway(id))),
  });
  // An answer the other page now sends may land unseen from here, so it is no longer one that waits.
  const given = new Set([
    ...handedOn.map((op) => op.entry.commandId as string),
    ...Object.entries(outbox.sending).flatMap(([id, sending]) =>
      gaveAway(id) ? [sending.entry.commandId as string] : [],
    ),
  ]);
  for (const [mark, answer] of Object.entries(ctx.s.answers))
    for (const [commandId, state] of Object.entries(answer.commands))
      if (given.has(commandId) && (state === "waiting" || state === "sending"))
        setCommandState(ctx, mark, answer.thread, commandId, "unsure");
}

/** Changes made behind a refused one count as refused too, once the step that made them is done. */
function holdBehind(ctx: Ctx) {
  for (const write of ctx.s.outbox.writes) if (write.held === true) storeFailed(ctx, write.id);
}

/** Changes the store refused go again as one, once their wait is over. */
function retryStore(ctx: Ctx) {
  const outbox = ctx.s.outbox;
  if (outbox.retryStoreAt === null || outbox.retryStoreAt > ctx.io.now) return;
  // Wait for any in-flight writes to settle first so failed writes never jump behind newer ones.
  if (outbox.writes.some((write) => !write.failed)) return;
  const failed = outbox.writes.filter((write) => write.failed);
  if (failed.length === 0) {
    setOutbox(ctx, { retryStoreAt: null });
    if (!outbox.loaded && outbox.storeFailed) ctx.effects.push({ type: "read-store" });
    return;
  }
  const ops: ZenOutboxOp[] = [];
  const follows: Array<{ op: number; follow: ZenThen }> = [];
  const optimistic: ZenOutboxOpResult[] = [];
  const settledOk = new Set<string>();
  const replacedBy = new Map<string, string>();
  const queuedByOf = new Map<string, string | undefined>();
  for (const write of failed) {
    for (const [index, op] of write.ops.entries()) {
      if (op.op === "queue") {
        queuedByOf.set(op.entry.commandId, op.entry.queuedBy);
        for (const gone of write.optimistic[index]?.removed ?? [])
          replacedBy.set(gone.commandId, op.entry.commandId);
      } else if (op.op === "settle" && op.outcome === "ok") settledOk.add(op.commandId);
    }
  }
  const finalCommand = (commandId: string) => {
    let current = commandId;
    const visited = new Set<string>();
    while (replacedBy.has(current) && !visited.has(current)) {
      visited.add(current);
      current = replacedBy.get(current)!;
    }
    return current;
  };
  for (const write of failed) {
    for (const item of write.follows)
      follows.push({ op: item.op + ops.length, follow: item.follow });
    for (const op of write.ops) {
      if (
        op.op === "queue" &&
        op.afterCommand !== undefined &&
        op.entry.kind === "message" &&
        op.entry.after !== undefined &&
        settledOk.has(finalCommand(op.afterCommand)) &&
        (finalCommand(op.afterCommand) === op.afterCommand ||
          queuedByOf.get(finalCommand(op.afterCommand)) === op.entry.queuedBy)
      ) {
        const { afterCommand: _afterCommand, ...opRest } = op;
        const { after: _after, ...entryRest } = op.entry;
        ops.push({ ...opRest, entry: entryRest });
      } else {
        ops.push(op);
      }
    }
    optimistic.push(...write.optimistic);
  }
  // An entry on its way from here before the store had it reaches the store claimed.
  for (const [id, sending] of Object.entries(outbox.sending))
    if (sending.sendId !== null && onlyHere(outbox, id)) {
      ops.push({
        op: "claim",
        id,
        commandId: sending.entry.commandId,
        by: ctx.s.windowId,
        landed: sending.landed,
      });
      optimistic.push({ took: true, removed: [] });
    }
  const hadUncertain = failed.some((write) => write.hadUncertain === true);
  const merged: ZenWrite = {
    id: outbox.nextWrite,
    ops,
    follows,
    optimistic,
    failed: false,
    ...(hadUncertain ? { hadUncertain: true as const } : {}),
  };
  setOutbox(ctx, {
    writes: [merged, ...outbox.writes.filter((write) => !write.failed)],
    nextWrite: outbox.nextWrite + 1,
    retryStoreAt: null,
  });
  ctx.effects.push({ type: "store", write: merged.id, ops });
}

/** Updates this window's answers and leaves from what other windows' sends left in the store. */
function readOwnAnswers(ctx: Ctx) {
  const entries = ctx.s.outbox.entries;
  const byCommand = new Map(
    Object.values(entries).map((entry) => [entry.commandId as string, entry]),
  );
  for (const [mark, answer] of Object.entries(ctx.s.answers))
    for (const [commandId, state] of Object.entries(answer.commands)) {
      if (state === "landed") continue;
      if (ctx.s.commands[commandId] !== undefined) continue;
      const entry = byCommand.get(commandId);
      if (entry === undefined) {
        // Gone while still waiting here, it never went: another window's answer took its place,
        // and only an entry no window tried can be replaced. One tried may have landed, unless the
        // store remembers its refusal, which a window that moved past it ended before this read.
        const refused = ctx.s.outbox.gone[`refused:${commandId}`] !== undefined;
        setCommandState(
          ctx,
          mark,
          answer.thread,
          commandId,
          state === "waiting" || refused ? null : "unsure",
        );
        continue;
      }
      if (entry.settled !== undefined) {
        const landed = entry.settled.outcome === "ok";
        setCommandState(
          ctx,
          mark,
          answer.thread,
          commandId,
          !landed
            ? null
            : entry.kind === "answer"
              ? landedState(ctx.s, threadOf(entry), entry.requestId)
              : "landed",
        );
        if (landed && entry.queuedBy === ctx.s.windowId) dropMark(ctx, entry);
        continue;
      }
      const sendingHere = ctx.s.outbox.sending[entry.id]?.sendId != null;
      if (sendingHere || zenOutboxHeldUntil(entry, ctx.io.now, ctx.s.windowId) !== null)
        setCommandState(ctx, mark, answer.thread, commandId, "sending");
      else if (state === "sending") setCommandState(ctx, mark, answer.thread, commandId, "unsure");
    }
  // An answer this window gave and then replaced may still be the one that landed, sent by another
  // window before the replacement reached the store.
  for (const entry of Object.values(entries)) {
    if (entry.kind !== "answer" || entry.queuedBy !== ctx.s.windowId) continue;
    if (entry.settled?.outcome !== "ok") continue;
    const thread = threadOf(entry);
    const mark = markOf(thread, entry.requestId);
    if (ctx.s.answers[mark]?.commands[entry.commandId] === "landed") continue;
    setCommandState(
      ctx,
      mark,
      zenThreadKey(thread),
      entry.commandId,
      landedState(ctx.s, thread, entry.requestId),
    );
    dropMark(ctx, entry);
  }
  // Done, Keep and Remind another window's send ended, as its mark in the store says.
  for (const commandId of Object.keys(ctx.s.leaving)) {
    const entry = byCommand.get(commandId);
    if (entry === undefined) {
      // Its mark went once every window had time to read a landing, or once the user moved past
      // its refusal, which the store remembers.
      if (!ctx.s.outbox.loaded) continue;
      const refused = ctx.s.outbox.gone[`refused:${commandId}`] !== undefined;
      leftHere(ctx, commandId, refused ? "refused" : "ok", false, false);
      continue;
    }
    if (entry.settled === undefined) continue;
    leftHere(ctx, commandId, entry.settled.outcome, false, entry.settled.notesSent === true);
    if (entry.settled.outcome === "ok") dropMark(ctx, entry);
  }
  // A Done, Keep or Remind that landed from any page: its item, listed still from a look before,
  // offers none again until the server lists it anew.
  for (const entry of Object.values(entries))
    if (
      (entry.kind === "read" || entry.kind === "snooze") &&
      entry.settled?.outcome === "ok" &&
      ctx.s.doneOn[entry.itemKey] === undefined &&
      ctx.s.queue.some((item) => item.key === entry.itemKey)
    )
      patch(ctx, { doneOn: { ...ctx.s.doneOn, [entry.itemKey]: zenThreadKey(threadOf(entry)) } });
  // Replies given offline here that another window's send ended.
  for (const flag of Object.values(ctx.s.closing))
    for (const commandId of Object.keys(flag.commands)) {
      const entry = byCommand.get(commandId);
      if (entry === undefined) {
        if (ctx.s.outbox.gone[`refused:${commandId}`] !== undefined) dropClosingOf(ctx, commandId);
        continue;
      }
      if (entry.kind !== "message" || entry.settled === undefined) continue;
      if (entry.settled.outcome === "ok") settleClosing(ctx, commandId);
      else dropClosingOf(ctx, commandId);
      if (entry.settled.outcome === "ok" && entry.queuedBy === ctx.s.windowId) dropMark(ctx, entry);
    }
}

/**
 * How an answer another window's send landed stands here: landed, unless the card lists its
 * request as waiting now, which a look after the landing would not.
 */
function landedState(s: ZenMachine, thread: ScopedThreadRef, requestId: string) {
  const pending =
    s.card.thread !== null && zenThreadKey(s.card.thread) === zenThreadKey(thread)
      ? s.card.pending
      : null;
  const listed =
    pending !== null &&
    [...pending.approvals, ...pending.userInputs].some(
      (request) => request.requestId === requestId,
    );
  return listed ? ("unsure" as const) : ("landed" as const);
}

/** The window that queued an entry read how another window's send ended it; its mark goes. */
function dropMark(ctx: Ctx, entry: ZenOutboxEntry) {
  writeOutbox(ctx, [{ op: "drop", id: entry.id, commandId: entry.commandId, notes: false }]);
}

/** Sends what waits in the outbox for each machine that is ready, one step at a time. */
function deliver(ctx: Ctx) {
  const outbox = ctx.s.outbox;
  if (!outbox.loaded && !outbox.storeFailed) return;
  const now = ctx.io.now;
  // Landings every window had time to read; a refusal stays until the user moves past its item.
  const stale = Object.values(outbox.entries).filter((entry) =>
    isZenOutboxSettledStale(entry, now),
  );
  if (stale.length > 0)
    writeOutbox(
      ctx,
      stale.map((entry) => ({
        op: "drop",
        id: entry.id,
        commandId: entry.commandId,
        notes: false,
      })),
    );
  for (const entry of Object.values(ctx.s.outbox.entries))
    if (ctx.s.outbox.sending[entry.id] === undefined && isZenOutboxExpired(entry, now))
      expire(ctx, entry);
  const rechecks: number[] = [];
  for (const entry of Object.values(ctx.s.outbox.entries)) {
    if (entry.settled !== undefined || ctx.s.outbox.sending[entry.id] !== undefined) continue;
    if (!ctx.s.ready.has(entry.environmentId)) {
      // Waiting on its machine, it shows as not sent once it waited too long.
      if (entry.kind !== "reopen" && canTakeBackZenOutbox(entry))
        rechecks.push(Date.parse(entry.queuedAt) + ZEN_OUTBOX_EXPIRE_MS);
      continue;
    }
    if (ctx.s.outbox.storeFailed && !ownOnlyHere(ctx.s, entry)) continue;
    const refusedAt = ctx.s.outbox.claimRefused[entry.id];
    if (refusedAt !== undefined && refusedAt + CLAIM_PAUSE_MS > now) {
      rechecks.push(refusedAt + CLAIM_PAUSE_MS);
      continue;
    }
    // Notes go once their answer has; the answer's going changes the outbox and runs this again.
    if (zenOutboxWaits(ctx.s.outbox.entries, entry)) continue;
    const until =
      zenOutboxHeldUntil(entry, now, ctx.s.windowId) ?? zenOutboxBackoffUntil(entry, now);
    if (until !== null) {
      rechecks.push(until);
      continue;
    }
    const landed = entry.landed ?? [];
    const step = zenOutboxNextStep(entry, landed);
    if (step === null) finish(ctx, entry, "ok", null, landed.includes("notes"));
    else claimStep(ctx, entry, step, landed);
  }
  if (rechecks.length > 0) ctx.effects.push({ type: "wake", at: Math.min(...rechecks) });
}

/**
 * An entry that waited too long unsent shows as not sent, as a refusal does, instead of landing
 * long after the user moved on. The store ends it only while no window has tried it.
 */
function expire(ctx: Ctx, entry: ZenOutboxEntry) {
  const own = entry.queuedBy === ctx.s.windowId;
  writeOutbox(
    ctx,
    [
      {
        op: "settle",
        id: entry.id,
        commandId: entry.commandId,
        by: ctx.s.windowId,
        outcome: "refused",
        message: null,
        notesSent: false,
        drop: own && !zenOutboxShowsRefusal(entry),
        expired: true,
      },
    ],
    [
      {
        op: 0,
        follow: {
          kind: "settled",
          entry,
          outcome: "refused",
          message: null,
          notesSent: false,
          expired: true,
        },
      },
    ],
  );
}

/** A step that did not answer within its bound counts as one that may have landed. */
function timeOut(ctx: Ctx) {
  const bound = ctx.io.now - ZEN_STEP_BOUND_MS;
  for (const [id, sending] of Object.entries(ctx.s.outbox.sending))
    if (sending.sendId !== null && sending.at <= bound) stepEnded(ctx, id, sending, null);
  for (const [commandId, command] of Object.entries(ctx.s.commands))
    if (command.at <= bound) settleDirect(ctx, commandId, null);
}

/** Closing flags end once the server moved on from the item the user closed. */
function pruneClosing(ctx: Ctx) {
  const live = new Map(ctx.s.queue.map((item) => [item.key, item]));
  const gone = Object.keys(ctx.s.left).filter((key) => !live.has(key) && key !== ctx.s.currentKey);
  if (gone.length > 0)
    patch(ctx, {
      left: Object.fromEntries(Object.entries(ctx.s.left).filter(([key]) => !gone.includes(key))),
    });
  if (Object.keys(ctx.s.doneOn).some((key) => !live.has(key)))
    patch(ctx, {
      doneOn: Object.fromEntries(Object.entries(ctx.s.doneOn).filter(([key]) => live.has(key))),
    });
  const queuedIds = new Set(
    Object.values(ctx.s.outbox.entries).map((entry) => entry.commandId as string),
  );
  const waiting = new Set(
    Object.values(ctx.s.outbox.entries).flatMap((entry) =>
      entry.settled === undefined ? [entry.commandId as string] : [],
    ),
  );
  const closing = Object.fromEntries(
    Object.entries(ctx.s.closing).filter(([key, flag]) => {
      const commands = Object.entries(flag.commands);
      if (commands.some(([commandId]) => ctx.s.commands[commandId] !== undefined)) return true;
      if (
        commands.some(([commandId]) => flag.handed?.[commandId] === true && waiting.has(commandId))
      )
        return true;
      // A reply given offline settles once its entry left the outbox, whichever window sent it.
      const settled = commands.every(([commandId, landed]) => landed || !queuedIds.has(commandId));
      const item = live.get(key);
      if (item === undefined) return !settled || key === ctx.s.currentKey;
      return commands.some(([commandId]) => flag.revisions[commandId] === item.revision);
    }),
  );
  if (Object.keys(closing).length !== Object.keys(ctx.s.closing).length) patch(ctx, { closing });
}

function resolveView(ctx: Ctx) {
  const s = ctx.s;
  // An item with a refusal to see stays in the list, also one the user is closing; one the server
  // no longer lists stays after the rest.
  const items = [...visibleZenItems(s.queue, closingShown(s), s.currentKey), ...refusedItems(s)];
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
  const live = new Set(s.queue.map((item) => item.key));
  const view = {
    items,
    current: resolved.current,
    index: resolved.index,
    keptShown: resolved.keptShown,
    ended: resolved.current !== null && !live.has(resolved.current.key),
    refused: [...new Set(refusals(s).map((entry) => entry.itemKey))],
  };
  const sameView =
    view.current === s.view.current &&
    view.index === s.view.index &&
    view.keptShown === s.view.keptShown &&
    view.ended === s.view.ended &&
    view.refused.join("\n") === s.view.refused.join("\n") &&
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
      (thread !== null && outboxAnswer(s, thread, requestId) !== undefined) ||
      (thread !== null && storeMaySend(s, zenOutboxAnswerId(thread.environmentId, requestId))),
  });
  if (!sameZenSections(sections, card.sections)) card = { ...card, sections };
  if (card !== s.card) patch(ctx, { card });
}

/**
 * A stored entry that this window replaced or took back in a change the store has not run yet:
 * another window may still send it.
 */
function storeMaySend(s: ZenMachine, id: string) {
  if (s.outbox.entries[id]?.settled !== undefined) return false;
  const stored = s.outbox.stored[id];
  if (
    stored !== undefined &&
    stored.settled === undefined &&
    s.outbox.writes.some((write) =>
      write.ops.some((op) =>
        op.op === "queue"
          ? op.entry.id === id && op.entry.commandId !== stored.commandId
          : op.op === "take-back" && op.id === id && op.commandId === stored.commandId,
      ),
    )
  )
    return true;
  // An answer queued in an in-flight or timed-out write may already be in the store for another
  // window to send even after this window replaced or took it back in a later write.
  return s.outbox.writes.some(
    (write) =>
      (!write.failed || write.hadUncertain === true) &&
      write.ops.some(
        (op) => op.op === "queue" && op.entry.id === id && op.entry.settled === undefined,
      ),
  );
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
    // An answer this page handed on goes from the page that took it, which cannot take these pins.
    const handedAway =
      entry !== undefined &&
      ctx.s.outbox.stored[entry.id]?.commandId !== entry.commandId &&
      ctx.s.outbox.handedOn.some((op) => op.entry.commandId === entry.commandId);
    if (
      entry !== undefined &&
      !handedAway &&
      states.some(([commandId]) => commandId === entry.commandId)
    ) {
      queueNotes(ctx, key, entry.id, entry.itemKey, entry.item ?? null);
      continue;
    }
    // Only an answer the machine took has notes to follow; otherwise the user decides.
    if (states.some(([, state]) => state === "landed")) sendNotes(ctx, key);
    else movePinsToComposer(ctx, key);
  }
}

function normalize(ctx: Ctx) {
  holdBehind(ctx);
  timeOut(ctx);
  retryStore(ctx);
  pruneClosing(ctx);
  deliver(ctx);
  readOwnAnswers(ctx);
  resolveView(ctx);
  resolveCard(ctx);
  placePins(ctx);
  readOwnAnswers(ctx);
  resolveCard(ctx);
  // What the card learned can change which item the view holds; it settles in the same step.
  resolveView(ctx);
  resolveCard(ctx);
  holdBehind(ctx);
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
      patch(ctx, { connected: event.environmentIds, ready: event.ready });
      return;
    case "stored": {
      const outbox = s.outbox;
      const write =
        event.write === null
          ? undefined
          : outbox.writes.find((candidate) => candidate.id === event.write);
      const writes = outbox.writes.filter((candidate) => candidate.id !== event.write);
      const handedOn = outbox.handedOn.filter(
        (op) =>
          event.gone[op.entry.commandId] === undefined &&
          !Object.values(event.entries).some((entry) => entry.commandId === op.entry.commandId),
      );
      setOutbox(ctx, {
        loaded: true,
        stored: event.entries,
        adopted: Object.fromEntries(
          Object.entries(outbox.adopted).filter(([id]) => event.entries[id] === undefined),
        ),
        storedGone: event.gone,
        storedReceipts: event.receipts ?? {},
        handedOn,
        ...viewOf(event.entries, event.gone, event.receipts ?? {}, writes, ctx.io.now, handedOn),
        writes,
        storeFailed: writes.some((candidate) => candidate.failed),
        readFailures: 0,
      });
      if (write !== undefined && event.results !== undefined)
        follow(
          ctx,
          write,
          write.resultsAt === undefined
            ? event.results
            : write.resultsAt.map((index) => event.results![index]!),
          outbox.handedOn,
        );
      return;
    }
    case "store-failed":
      storeFailed(ctx, event.write, event.uncertain === true);
      return;
    case "store-read-failed": {
      const outbox = ctx.s.outbox;
      if (outbox.loaded) return;
      const attempts = outbox.readFailures + 1;
      const delay = Math.min(STORE_RETRY_MS * 2 ** Math.min(attempts - 1, 4), 60_000);
      const retryAt = outbox.retryStoreAt ?? ctx.io.now + delay;
      setOutbox(ctx, {
        storeFailed: true,
        readFailures: attempts,
        retryStoreAt: retryAt,
      });
      if (!outbox.storeFailed) ctx.effects.push({ type: "toast", toast: { kind: "store-failed" } });
      ctx.effects.push({ type: "wake", at: retryAt });
      return;
    }
    case "drafts": {
      // What this page did since it opened stays on top of what it kept from before.
      const pins: Record<string, ZenPinSet> = { ...event.saved.pins };
      for (const [key, set] of Object.entries(s.pins)) {
        const kept = pins[key]?.pins.filter((pin) => !set.pins.some((own) => own.id === pin.id));
        pins[key] = { ...set, pins: [...(kept ?? []), ...set.pins] };
      }
      patch(ctx, {
        dock: { ...event.saved.dock, ...s.dock },
        pins,
        drafts: { ...event.saved.drafts, ...s.drafts },
      });
      return;
    }
    case "adopt": {
      const ops = event.ops
        .filter(
          (op): op is Extract<ZenOutboxOp, { op: "queue" | "take-back" | "settle" | "drop" }> =>
            op.op === "queue" ||
            op.op === "take-back" ||
            op.op === "drop" ||
            (op.op === "settle" && (op.outcome === "ok" || op.entry !== undefined)),
        )
        .map((op) => {
          if (op.op === "drop" || op.opId === undefined) return op;
          const { opId, ...rest } = op;
          return { ...rest, claimReceipts: [...(op.claimReceipts ?? []), opId] };
        });
      if (ops.length === 0) return;
      // Even one this window queued before it went into the back-forward cache: another page
      // may hold the same hand-off, so it waits for the store.
      // What it handed on and takes back now is its own again.
      const taken = new Set(
        ops.flatMap((op) => (op.op === "queue" ? [op.entry.commandId as string] : [])),
      );
      setOutbox(ctx, {
        adopted: {
          ...s.outbox.adopted,
          ...Object.fromEntries(
            ops.flatMap((op) => (op.op === "queue" ? [[op.entry.id, op.entry.commandId]] : [])),
          ),
        },
        // A take-back of one still on its way gives back what that copy holds.
        handedOn: s.outbox.handedOn.filter(
          (op) =>
            !taken.has(op.entry.commandId) ||
            s.outbox.writes.some((write) =>
              write.ops.some(
                (pending) => pending.op === "take-back" && pending.commandId === op.entry.commandId,
              ),
            ),
        ),
      });
      writeOutbox(
        ctx,
        ops,
        ops.flatMap((op, index): ReadonlyArray<{ readonly op: number; readonly follow: ZenThen }> =>
          op.op === "queue"
            ? [{ op: index, follow: { kind: "queued" as const, entry: op.entry } }]
            : op.op === "take-back"
              ? [
                  {
                    op: index,
                    follow: {
                      kind: "taken-back" as const,
                      id: op.id,
                      adopted: true as const,
                      ...(op.held === undefined ? {} : { held: op.held }),
                    },
                  },
                ]
              : op.op === "settle" && op.entry !== undefined
                ? [
                    {
                      op: index,
                      follow: {
                        kind: "settled" as const,
                        entry: op.entry,
                        outcome: op.outcome,
                        message: op.message,
                        notesSent: op.notesSent,
                        adopted: true as const,
                        ...(op.expired === true ? { expired: true as const } : {}),
                      },
                    },
                  ]
                : [],
        ),
      );
      return;
    }
    case "handed-off":
      handedOff(ctx);
      return;
    case "sent": {
      if (s.commands[event.id] !== undefined) {
        settleDirect(ctx, event.id, event.result);
        return;
      }
      const found = Object.entries(s.outbox.sending).find(
        ([, sending]) => sending.sendId === event.id,
      );
      // A step that ran past its bound was given up; its late answer changes nothing.
      if (found !== undefined) stepEnded(ctx, found[0], found[1], event.result);
      return;
    }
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
        doneOn: Object.fromEntries(Object.entries(s.doneOn).filter(([, done]) => done !== thread)),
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
      advance(ctx, fromView(ctx));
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
      const from = fromView(ctx);
      startAnswer(
        ctx,
        section,
        (commandId) => ({
          kind: "decide",
          commandId,
          thread,
          requestId: section.approval.requestId,
          decision: event.decision,
          feedback: null,
        }),
        { notesAfter: true, dockKey: null, advance: null, text: null },
      );
      if (!othersWaiting) advance(ctx, from);
      else ctx.answered = { from, thread, requestId: event.requestId };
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
    case "pin-mode":
      patch(ctx, { pinMode: event.on && s.view.current !== null });
      return;
    case "pin-add": {
      const view = zenCardView(s);
      const thread = s.card.thread;
      if (thread === null) return;
      const pins = addZenPin(s.pins[view.dockKey]?.pins ?? [], event.pin, {
        pinMode: s.pinMode,
        userActive: event.active,
      });
      if (pins === null) return;
      patch(ctx, {
        pins: {
          ...s.pins,
          [view.dockKey]: { thread, requestId: view.active?.requestId ?? null, pins },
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
      if (item === null || s.view.ended || s.closing[item.key] !== undefined) return;
      if (!zenItemActions(s, item).remind) return;
      if (zenLeavePending(s, item.key, ctx.io.now) !== null) return;
      queueLeave(ctx, item, { kind: "snooze", until: event.until }, (from) => ({
        kind: "snooze",
        item,
        from,
      }));
      return;
    }
    case "done":
    case "keep": {
      const item = s.view.current;
      if (item === null || s.closing[item.key] !== undefined) return;
      const actions = zenItemActions(s, item);
      if (!(event.type === "keep" ? actions.keep : actions.done)) return;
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
      if (undo === null || undo.revert === null || !zenCanUndo(s)) return;
      if (undo.itemKey !== null)
        patch(ctx, {
          closing: without(s.closing, undo.itemKey),
          left: without(s.left, undo.itemKey),
          doneOn: without(s.doneOn, undo.itemKey),
        });
      // The user brought the item back: what lands later moves them nowhere.
      patch(ctx, { undo: null, moves: s.moves + 1 });
      queueReopen(ctx, undo.revert);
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
  // Sections that showed when the user answered may have gone in the same step, as an answer of
  // theirs sent again: once theirs is on its way and nothing is left, Zen moves on.
  const answered = ctx.answered;
  if (
    answered !== undefined &&
    ctx.s.currentKey === answered.from.currentKey &&
    liveSections(ctx.s).length === 0 &&
    answerOnItsWay(ctx.s, answered.thread, answered.requestId)
  ) {
    advance(ctx, answered.from);
    normalize(ctx);
  }
  // Pinning belongs to the pages of one item; the next item's pages start in use.
  if (ctx.s.currentKey !== state.currentKey)
    patch(ctx, { visits: ctx.s.visits + 1, ...(ctx.s.pinMode ? { pinMode: false } : {}) });
  return { state: ctx.s, effects: ctx.effects };
}
