// Random sequences of what the server, the network, the device and users in two windows do, run
// through Zen's own machine (zenReduce), with Zen's rules checked after every step from what the
// user did and the server holds. A failure shrinks to its shortest sequence; replay it with
// ZEN_MODEL_SEED and ZEN_MODEL_PATH.
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { deriveZenQueue, type ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import * as DateTime from "effect/DateTime";
import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { zenAnswerHides, zenCardEnd, zenRequestMark } from "./zen.logic";
import { resolveTabDrafts } from "./zenDraftStore";
import {
  zenCanTakeBack,
  zenCanUndo,
  zenHandOff,
  zenItemActions,
  zenCardView,
  zenMachine,
  zenReduce,
  zenRefusals,
  zenRequestState,
  zenDrafts,
  zenThreadInfo,
  type ZenDrafts,
  type ZenEffect,
  type ZenEvent,
  type ZenMachine,
  type ZenSendResult,
  type ZenSendStep,
  type ZenThreadInfo,
} from "./zenMachine";
import {
  applyZenOutboxOps,
  type ZenOutboxEntries,
  type ZenOutboxEntry,
  type ZenOutboxGone,
  type ZenOutboxOp,
  type ZenOutboxOpResult,
  type ZenOutboxReceipts,
  zenOutboxAnswerId,
  zenOutboxBackoffUntil,
  zenOutboxHeldUntil,
  zenOutboxNextStep,
  zenOutboxWaits,
  ZEN_OUTBOX_EXPIRE_MS,
} from "./zenOutbox";

const ENV = "env";
const THREADS = ["t1", "t2", "t3"] as const;
const START = Date.parse("2026-12-08T12:00:00.000Z");
const SNOOZED_UNTIL = "2026-12-20T12:00:00.000Z";
const MAX_REQUESTS = 7;
// Longer than a send counts as on its way, so a send whose window went quiet goes out again.
const QUIET_MS = 3 * 60_000;
const MOMENT_MS = 50_000;
// Live windows run their timers in time: each looks at the clock at least this often.

/** Time moves on, every window looking at the clock as it goes. */
function pass(world: World, ms: number) {
  const prevClock = world.clock;
  const until = world.clock + ms;
  for (let calls = 0; ; calls++) {
    const due = world.windows.flatMap((win) => win.alarms.filter((at) => at <= until));
    if (due.length === 0) break;
    if (calls > 1000) {
      violate(world, "reachable", "a window keeps asking to look again at once");
      break;
    }
    world.clock = Math.max(world.clock, Math.min(...due));
    for (const win of world.windows) {
      if (!win.alarms.some((at) => at <= world.clock)) continue;
      win.alarms = win.alarms.filter((at) => at > world.clock);
      dispatch(world, win, { type: "tick" });
    }
  }
  world.clock = until;
  // A snooze whose wake time passed brings its thread back, so the user may act on it anew.
  for (const [thread, th] of world.threads)
    if (th.snoozedUntilMs !== null && prevClock < th.snoozedUntilMs && th.snoozedUntilMs <= until)
      for (const leave of world.leaves.values())
        if (leave.thread === thread)
          world.undoneAt.set(`${leave.window}:${leave.key}`, th.snoozedUntilMs);
  // Wall-clock snooze expiries wake items on the client's queue tick (useZenNow) without a new shell.
  for (const win of world.windows) {
    win.heardNow = world.clock;
    const next = heardQueue(world, win);
    if (
      next.length !== win.machine.queue.length ||
      next.some((item, i) => item.key !== win.machine.queue[i]?.key)
    )
      dispatch(world, win, { type: "queue", items: next, threads: threadInfo(win, world) });
  }
}
const UNSEEN = START - 3_600_000;

type Status = "pending" | "resolved" | "cancelled" | "expired";
/** A window as one page load knows itself, or "elsewhere"; a reloaded window is another author. */
type Author = string;
const RULES = ["reachable", "elsewhere", "once", "pins", "moves", "picked"] as const;
type Rule = (typeof RULES)[number];

interface Req {
  readonly id: string;
  readonly thread: string;
  readonly kind: "question" | "approval";
  readonly questions: 1 | 2;
  /** A question that takes typed text, or an approval that takes feedback. */
  readonly freeText: boolean;
  readonly capability: "live" | "message" | "not_resumable";
  readonly createdMs: number;
  status: Status;
  by: Author | null;
}

interface Th {
  pinned: boolean;
  snoozedAtMs: number | null;
  snoozedUntilMs: number | null;
  wakes: boolean;
  subagent: boolean;
  guests: number;
  archived: boolean;
  deleted: boolean;
  queuedRun: boolean;
  runMs: number | null;
  visitedMs: number;
  updatedMs: number;
  openItemId: string | null;
  openItemClosed: boolean;
  openItemCreatedMs: number;
}

/** One command on its way to the server. */
interface Rpc {
  readonly window: 0 | 1;
  /** The id its result goes back under. */
  readonly id: string;
  readonly step: ZenSendStep;
  /** What the server keeps the outcome of: the step's command id, or its send id. */
  readonly commandId: string;
  /** The command the user gave that this step is part of. */
  readonly base: string;
  /** Sent from the outbox, so it may be one step of several and goes again if cut. */
  readonly outbox: boolean;
  readonly wakes: boolean;
  taken: "ok" | "refused" | null;
  /** Its window reloaded or its socket dropped: it may still land, but nobody hears how. */
  orphan?: boolean;
  /** The server took the answer while still listing its request. */
  stays?: boolean;
}

/** A change to the store one window made that has not run yet. */
interface Txn {
  readonly author: string;
  readonly write: number;
  readonly ops: ReadonlyArray<ZenOutboxOp>;
}

/** An answer or message given in Zen, and how it ended. */
interface Given {
  readonly author: Author;
  readonly requestId: string | null;
  readonly offline: boolean;
  readonly text: string | null;
  /** Answers to its request the window showed waiting in the outbox when it sent this one. */
  readonly passed?: ReadonlyArray<string>;
  end: "taken back" | "replaced" | "refused" | "lost" | "returned" | null;
}

/** The view a leaving action was taken from, as the user saw it. */
interface Expect {
  readonly keys: ReadonlyArray<string>;
  readonly index: number;
  readonly keptShown: boolean;
  /** Items that showed a refusal when the user acted. */
  readonly refused: ReadonlyArray<string>;
  readonly acted: string;
  readonly nav: number;
}

interface Win {
  readonly index: 0 | 1;
  readonly author: Author;
  /** The tab's own draft id in sessionStorage, kept across reloads and unique across live tabs. */
  tabId: string;
  machine: ZenMachine;
  /** Its changes wait to run until a step runs them, as a busy store makes them. */
  slow: boolean;
  committing: boolean;
  /** Whether this window loaded its server's config since it last connected. */
  config: boolean;
  readonly shells: Map<string, string>;
  readonly openItems: Map<string, string>;
  /** How many shell changes of each thread this window heard. */
  readonly heardAt: Map<string, number>;
  /** Wall-clock time of this window's last queue update (mirrors useZenNow). */
  heardNow: number;
  heardStorage: number;
  /** The card and the requests its last detail listed, once heard. */
  detail: { readonly card: string; readonly pending: ReadonlyArray<string> } | null;
  readonly toasts: string[];
  /** How often the user moved between items here. */
  nav: number;
  /** When the machine asked to look again; the page's timers call it back then and only then. */
  alarms: number[];
  /** The section the user last acted in, by thread. */
  readonly chose: Map<string, string>;
  /** Each closing send of the user's, by command id: its item and the change of its thread heard then. */
  readonly closedBy: Map<string, Closer>;
  /** Requests whose answer from here the server accepted while still listing them, until a detail. */
  readonly accepted: Set<string>;
  /** Commands answering each request whose outcome is unknown, until refused. */
  readonly unknown: Map<string, Set<string>>;
  readonly expect: Map<string, Expect>;
  readonly snoozedHere: Set<string>;
  /** Answers given here this window heard another window's stored answer replace. */
  readonly sawReplaced: Set<string>;
  cardKey: string | null;
  readonly seenOnCard: Set<string>;
  /** The item in view after the last step, to tell when the user left it. */
  lastCurrent: string | null;
}

interface World {
  clock: number;
  nextId: number;
  /** The threads of this run: fewer threads put more requests on one card. */
  readonly threadIds: ReadonlyArray<string>;
  readonly requests: Req[];
  readonly threads: Map<string, Th>;
  readonly applied: Set<string>;
  readonly messages: Array<{ readonly thread: string; readonly text: string }>;
  /** What reached the threads' message boxes, which every window of the browser shares. */
  readonly composer: string[];
  online: boolean;
  storageFull: boolean;
  /** IndexedDB exists on this device but fails to open or read. */
  storeOpenFails: boolean;
  /** Commands that left the store, which a late copy of their queueing never brings back. */
  gone: ZenOutboxGone;
  /** Committed one-shot op results kept by the store. */
  receipts: ZenOutboxReceipts;
  /** What closed pages handed on and no window took yet, oldest first. */
  readonly handOffs: Array<ReadonlyArray<ZenOutboxOp>>;
  /** Hand-offs a window took, which a renderer reading a stale copy may take again. */
  readonly adopted: Array<ReadonlyArray<ZenOutboxOp>>;
  /** Commands a closing page could not hand on, as the device refused that too. */
  readonly handOffFailed: Set<string>;
  /** Commands a page back from the back-forward cache left to the page that took its hand-off. */
  readonly givenUp: Set<string>;
  /** Refusal settles a closing page could not hand on because localStorage was full. */
  readonly settleHandOffFailed: Set<string>;
  /** Done, Keep and Remind whose refusal every window's card showed for a while. */
  readonly leavesShownFailed: Set<string>;
  /** Pins whose page closed while the device refused to keep what the tab had not sent. */
  readonly pinsLostWithPage: Set<string>;
  /** What each tab kept of its page's drafts and tab id as the page closed. */
  readonly savedDrafts: Map<0 | 1, { readonly tabId: string; readonly drafts: ZenDrafts }>;
  nextTabId: number;
  /**
   * Refusals a window heard, by command id: the item they belong on, and the windows that had it
   * in view since, knowing of the refusal, with how often the user had moved there by then.
   */
  readonly refusals: Map<
    string,
    { readonly key: string; readonly heardAt: number; readonly seenIn: Map<0 | 1, number> }
  >;
  /** Commands whose refusal a window heard: hearing it again from the receipt is the same refusal. */
  readonly heardRefused: Set<string>;
  /** The step the user last gave a Done, Keep or Remind on each item, which ends its refusals. */
  readonly actedOn: Map<string, number>;
  /** How many steps ran. */
  step: number;
  /** The browser's shared outbox store. */
  readonly store: Map<string, ZenOutboxEntry>;
  storageVersion: number;
  readonly txns: Txn[];
  /** Sends whose result the socket cut, by send id, with their command id. */
  readonly cuts: Map<string, string>;
  readonly windows: [Win, Win];
  readonly rpcs: Rpc[];
  /** Sends that never reached the server, until their window stops waiting on them. */
  readonly dropped: Rpc[];
  readonly given: Map<string, Given>;
  readonly pins: Map<
    string,
    {
      readonly window: 0 | 1;
      readonly author: Author;
      readonly meant: string | null;
      /** Pages the pin came from through a reload; answers they gave count as its own. */
      readonly before?: ReadonlyArray<Author>;
    }
  >;
  /** Pins that went into an outbox entry, which keeps them through a reload. */
  readonly queuedPins: Set<string>;
  /** Commands that reached the device's storage at some point. */
  readonly storedEver: Set<string>;
  /** Steps the server applied, by the command the user gave. */
  readonly landedSteps: Map<string, Set<string>>;
  /** Undos given, by command id, until they land or say they failed. */
  readonly undos: Map<
    string,
    { readonly window: 0 | 1; readonly author: Author; readonly thread: string }
  >;
  readonly removedPins: Set<string>;
  /** Pins the user sent from the dock as a message of their own, with the request left open. */
  readonly sentAlone: Set<string>;
  readonly refused: Set<string>;
  /** Base commands for which any step was refused by the server (including receiptless close-item). */
  readonly refusedBases: Set<string>;
  /** Base commands already settled ok in some window, mapped to that window's author. */
  readonly settledOk: Map<string, Author>;
  readonly violations: Array<{ readonly rule: Rule; readonly text: string }>;
  /** Commands that left a window's outbox with a toast saying so. */
  readonly told: Map<string, "unsent" | "lost">;
  /** The request each queued note was pinned for, by command id; none for a reply's notes. */
  readonly noteTargets: Map<string, string | null>;
  /** Each Done, Keep and Remind given, by command id, until it lands or its card says it failed. */
  readonly leaves: Map<
    string,
    {
      readonly window: 0 | 1;
      readonly author: Author;
      readonly key: string;
      readonly thread: string;
      readonly action: "snooze" | "done" | "keep";
      readonly isReply: boolean;
      readonly hasOpenItem: boolean;
      readonly pressedAt: number;
      /** Pressed while the window could not read IndexedDB, so it could not see prior stored entries. */
      readonly blind?: boolean;
    }
  >;
  /** When the user last brought an item back in a window, by window and item key. */
  readonly undoneAt: Map<string, number>;
  reloads: number;
  /** What settling took, step by step, for ZEN_MODEL_TRACE. */
  readonly settles: string[];
}

const iso = (ms: number) => new Date(ms).toISOString();
const threadKey = (thread: string) => `${ENV}:${thread}`;
const mark = (requestId: string) => zenRequestMark(ENV, requestId);
const label = (pin: string) => `<${pin}>`;

const newWin = (
  index: 0 | 1,
  windowId = index === 0 ? "w0" : "w1",
  tabId = `tab-${index}`,
): Win => ({
  index,
  author: windowId,
  tabId,
  machine: zenMachine(windowId),
  slow: false,
  committing: false,
  config: true,
  shells: new Map(),
  openItems: new Map(),
  heardAt: new Map(),
  heardNow: START,
  heardStorage: 0,
  detail: null,
  toasts: [],
  nav: 0,
  alarms: [],
  chose: new Map(),
  closedBy: new Map(),
  accepted: new Set(),
  unknown: new Map(),
  expect: new Map(),
  snoozedHere: new Set(),
  sawReplaced: new Set(),
  cardKey: null,
  seenOnCard: new Set(),
  lastCurrent: null,
});

function fresh(threadCount: number): World {
  const threadIds = THREADS.slice(0, threadCount);
  return {
    clock: START,
    nextId: 1,
    threadIds,
    requests: [],
    threads: new Map(
      threadIds.map((thread) => [
        thread,
        {
          pinned: false,
          snoozedAtMs: null,
          snoozedUntilMs: null,
          wakes: false,
          subagent: false,
          guests: 0,
          archived: false,
          deleted: false,
          queuedRun: false,
          runMs: null,
          visitedMs: UNSEEN,
          updatedMs: START,
          openItemId: null,
          openItemClosed: false,
          openItemCreatedMs: START,
        },
      ]),
    ),
    applied: new Set(),
    messages: [],
    composer: [],
    online: true,
    storageFull: false,
    storeOpenFails: false,
    gone: {},
    receipts: {},
    handOffs: [],
    adopted: [],
    handOffFailed: new Set(),
    givenUp: new Set(),
    settleHandOffFailed: new Set(),
    pinsLostWithPage: new Set(),
    savedDrafts: new Map(),
    nextTabId: 2,
    refusals: new Map(),
    heardRefused: new Set(),
    actedOn: new Map(),
    step: 0,
    leavesShownFailed: new Set(),
    store: new Map(),
    storageVersion: 0,
    txns: [],
    cuts: new Map(),
    windows: [newWin(0), newWin(1)],
    rpcs: [],
    dropped: [],
    given: new Map(),
    pins: new Map(),
    queuedPins: new Set(),
    storedEver: new Set(),
    landedSteps: new Map(),
    undos: new Map(),
    removedPins: new Set(),
    sentAlone: new Set(),
    refused: new Set(),
    refusedBases: new Set(),
    settledOk: new Map(),
    violations: [],
    noteTargets: new Map(),
    leaves: new Map(),
    undoneAt: new Map(),
    reloads: 0,
    told: new Map(),
    settles: [],
  };
}

const violate = (world: World, rule: Rule, text: string) => world.violations.push({ rule, text });
/** The window an author is, while that page load lasts. */
const windowOf = (world: World, author: Author) =>
  world.windows.find((win) => win.author === author);
const request = (world: World, id: string) =>
  world.requests.find((candidate) => candidate.id === id)!;
const pendingOf = (world: World, thread: string) =>
  world.requests.filter(
    (candidate) => candidate.thread === thread && candidate.status === "pending",
  );

/** How a request ended, as one window should tell it. */
function truth(world: World, requestId: string, author: Author) {
  const found = request(world, requestId);
  if (found.status === "pending") return "waiting";
  if (found.status !== "resolved") return found.status;
  // The server took an answer from here while it kept listing the request: that one may be it.
  const tookOne = [...world.applied].some(
    (commandId) =>
      world.given.get(commandId)?.requestId === requestId &&
      world.given.get(commandId)?.author === author,
  );
  return found.by === author || tookOne ? "here" : "elsewhere";
}

function touch(world: World, thread: string) {
  world.clock += 1_000;
  world.threads.get(thread)!.updatedMs = world.clock;
}

/** The thread's shell as the server sends it; the shell names an approval first, newest first. */
function shellOf(world: World, thread: string) {
  const th = world.threads.get(thread)!;
  const pending = pendingOf(world, thread);
  const named =
    pending.toSorted(
      (left, right) =>
        Number(left.kind === "question") - Number(right.kind === "question") ||
        right.createdMs - left.createdMs,
    )[0] ?? null;
  return {
    environmentId: ENV,
    id: thread,
    lineage: { rootThreadId: thread, parentThreadId: null, relationshipToParent: null },
    archivedAt: th.archived ? iso(START) : null,
    deletedAt: th.deleted ? iso(START) : null,
    settledOverride: null,
    snoozedUntil:
      th.snoozedAtMs === null
        ? null
        : th.snoozedUntilMs === null
          ? SNOOZED_UNTIL
          : iso(th.snoozedUntilMs),
    snoozeWakesOnRequest: th.wakes,
    snoozedAt: th.snoozedAtMs === null ? null : iso(th.snoozedAtMs),
    hasPendingApprovals: named?.kind === "approval",
    hasPendingUserInput: named?.kind === "question",
    pendingUserInputAt: named?.kind === "question" ? iso(named.createdMs) : null,
    pendingSubagentRequest: th.subagent ? "user_input" : null,
    pendingGuestMessageCount: th.guests,
    pinnedAt: th.pinned ? iso(START) : null,
    latestUserAuthoredMessageAt: null,
    latestUserMessageAt: null,
    lastVisitedAt: iso(th.visitedMs),
    latestRun:
      th.runMs === null ? null : { completedAt: iso(th.runMs), status: "completed" as const },
    runtime: th.queuedRun ? { status: "queued" as const } : null,
    runtimeMode: "full-access",
    interactionMode: "default",
    updatedAt: iso(th.updatedMs),
    source: {
      // The thread t3 lives on an older server, whose shell names no request.
      pendingRuntimeRequest:
        named === null || thread === "t3"
          ? null
          : {
              id: named.id,
              kind: named.kind === "question" ? "user_input" : "dynamic_tool_call",
              createdAt: DateTime.makeUnsafe(named.createdMs),
            },
    },
  };
}

type Shell = ReturnType<typeof shellOf>;

function openItemOf(world: World, thread: string) {
  const th = world.threads.get(thread)!;
  if (th.openItemId === null || th.openItemClosed || th.deleted) return null;
  return {
    environmentId: ENV,
    itemId: th.openItemId,
    text: `Open ${th.openItemId}`,
    askerThreadId: thread,
    blockedOnThreadId: null,
    createdAt: iso(th.openItemCreatedMs),
    lastProgressAt: null,
    lastNote: null,
    waitUntil: null,
    waitingFor: null,
  };
}

function heardQueue(world: World, win: Win): ZenItem[] {
  const shells = [...win.shells.values()].map((raw) => JSON.parse(raw) as Shell);
  for (const shell of shells)
    if (shell.source.pendingRuntimeRequest !== null)
      shell.source.pendingRuntimeRequest.createdAt = DateTime.makeUnsafe(
        request(world, shell.source.pendingRuntimeRequest.id).createdMs,
      );
  const openItems = [...win.openItems.values()].flatMap((raw) => {
    const parsed = JSON.parse(raw);
    return parsed === null ? [] : [parsed];
  });
  return deriveZenQueue({ threads: shells as never, openItems, now: iso(win.heardNow) });
}

function threadInfo(win: Win, _world: World): ReadonlyMap<string, ZenThreadInfo> {
  const info = new Map<string, ZenThreadInfo>();
  for (const raw of win.shells.values()) {
    const shell = JSON.parse(raw) as Shell;
    info.set(threadKey(shell.id), zenThreadInfo(shell as never, iso(win.heardNow)));
  }
  return info;
}

function asPending(world: World, thread: string): PendingThreadRequests {
  const requests = pendingOf(world, thread);
  return {
    approvals: requests
      .filter((candidate) => candidate.kind === "approval")
      .map((candidate) => ({
        requestId: candidate.id as never,
        createdAt: iso(candidate.createdMs),
        requestKind: "command" as never,
        responseCapability: candidate.capability === "not_resumable" ? "not_resumable" : "live",
        supportsFeedback: candidate.freeText,
      })),
    userInputs: requests
      .filter((candidate) => candidate.kind === "question")
      .map((candidate) => ({
        requestId: candidate.id as never,
        createdAt: iso(candidate.createdMs),
        questions: Array.from({ length: candidate.questions }, (_, index) => ({
          id: `q${index + 1}`,
          header: "",
          question: "Which?",
          options: [{ label: "A" }, { label: "B" }],
          allowCustomAnswer: candidate.freeText,
          multiSelect: false,
        })) as never,
        responseCapability: candidate.capability,
        ...(candidate.capability === "message" ? { responseMode: "message" as const } : {}),
        dismissible: false,
      })),
  };
}

// The browser's outbox store, shared by both windows. A change runs whole, at one time, as an
// IndexedDB transaction does; a full device refuses it.

/** A window's own change brings it up to date; others hear of it with a storage step. */
function changed(world: World, win: Win) {
  const caughtUp = win.heardStorage === world.storageVersion;
  world.storageVersion += 1;
  if (caughtUp) win.heardStorage = world.storageVersion;
}

const snapshot = (world: World) => Object.fromEntries(world.store);

/** Runs the oldest change a window made. */
function commit(world: World, win: Win, late = false) {
  const index = world.txns.findIndex((txn) => txn.author === win.author);
  if (index < 0) return;
  const [txn] = world.txns.splice(index, 1);
  // What the user took back, or replaced with a later answer, is gone once the store ran it, or
  // at once when only this window held it.
  const judgeOps = (
    ops: ReadonlyArray<ZenOutboxOp>,
    results: ReadonlyArray<ZenOutboxOpResult>,
    onlyHere: boolean,
    after?: ZenOutboxEntries,
  ) =>
    ops.forEach((op, index) => {
      const result = results[index];
      if (result === undefined) return;
      // An answer replaced or taken back where it was made stays out of a store that never held it.
      const ended =
        onlyHere || after === undefined
          ? []
          : op.op === "queue" && result.took
            ? (op.ends ?? [])
            : op.op === "take-back" && world.store.get(op.id)?.commandId !== op.commandId
              ? [op.commandId]
              : [];
      for (const commandId of ended) {
        if (Object.values(after!).some((entry) => entry.commandId === commandId)) continue;
        const given = world.given.get(commandId);
        const own =
          given?.author === win.author ||
          (given !== undefined && windowOf(world, given.author) === undefined) ||
          world.givenUp.has(commandId);
        if (given === undefined || given.end !== null || !own) continue;
        given.end = op.op === "take-back" ? "taken back" : "replaced";
      }
      if (!result.took) return;
      // Taking back an entry the store holds waits for the store, which may find it sent, and
      // with it the notes after it.
      if (onlyHere && op.op === "take-back" && world.store.has(op.id)) return;
      for (const gone of result.removed) {
        // Refused by the device, the change ends nothing another copy of the entry still holds.
        if (
          onlyHere &&
          (world.store.has(gone.id) ||
            world.windows.some(
              (other) =>
                other !== win && entriesOf(other).some((kept) => kept.commandId === gone.commandId),
            ) ||
            world.handOffs.some((ops) =>
              ops.some(
                (handed) => handed.op === "queue" && handed.entry.commandId === gone.commandId,
              ),
            ))
        )
          continue;
        const given = world.given.get(gone.commandId);
        // A closed page's changes reach the store through the window that took its hand-off.
        const own =
          given?.author === win.author ||
          (given !== undefined && windowOf(world, given.author) === undefined) ||
          world.givenUp.has(gone.commandId);
        if (given === undefined || given.end !== null || !own) continue;
        if (op.op === "take-back") given.end = "taken back";
        if (op.op === "queue" && gone.kind === "answer") given.end = "replaced";
      }
    });
  if (world.storageFull || world.storeOpenFails) {
    // The runner refuses the changes waiting behind a refused one too, so none lands ahead of it.
    const refused = [txn!, ...world.txns.filter((other) => other.author === win.author)];
    world.txns.splice(
      0,
      world.txns.length,
      ...world.txns.filter((other) => other.author !== win.author),
    );
    for (const each of refused) {
      const write = win.machine.outbox.writes.find((candidate) => candidate.id === each.write);
      judgeOps(each.ops, write?.optimistic ?? [], true);
      dispatch(world, win, { type: "store-failed", write: each.write, uncertain: false });
    }
    return;
  }
  const { entries, results, gone, receipts } = applyZenOutboxOps(
    snapshot(world),
    txn!.ops,
    world.clock,
    world.gone,
    world.receipts,
  );
  judgeOps(txn!.ops, results, false, entries);
  world.gone = gone;
  world.receipts = receipts;
  world.store.clear();
  for (const entry of Object.values(entries)) world.store.set(entry.id, entry);
  if (late) {
    // ZenEffects bounds a change at 10 s: the transaction commits, the window hears it failed,
    // and the changes queued behind it fail too without running.
    world.storageVersion += 1;
    const behind = world.txns.filter((other) => other.author === win.author);
    world.txns.splice(
      0,
      world.txns.length,
      ...world.txns.filter((other) => other.author !== win.author),
    );
    dispatch(world, win, { type: "store-failed", write: txn!.write, uncertain: true });
    for (const each of behind) {
      const write = win.machine.outbox.writes.find((candidate) => candidate.id === each.write);
      judgeOps(each.ops, write?.optimistic ?? [], true);
      dispatch(world, win, { type: "store-failed", write: each.write, uncertain: false });
    }
    return;
  }
  changed(world, win);
  dispatch(world, win, { type: "stored", write: txn!.write, entries, gone, receipts, results });
}

/** A window with a store that keeps up runs its changes as it makes them. */
function settleStore(world: World, win: Win) {
  if (win.slow || win.committing) return;
  win.committing = true;
  try {
    let rounds = 0;
    while (
      world.windows[win.index] === win &&
      world.txns.some((txn) => txn.author === win.author)
    ) {
      // A machine that changes the store on every change it hears never settles.
      if (++rounds > 200)
        throw new Error(
          `w${win.index} keeps changing the store: ${JSON.stringify(world.txns.slice(0, 3))}`,
        );
      commit(world, win);
    }
  } finally {
    win.committing = false;
  }
}

/** What a send of the machine's is part of: the command the user gave. */
const baseOf = (id: string) => id.split(/[:#]/)[0]!;
const threadOfStep = (step: ZenSendStep) => ("thread" in step ? step.thread.threadId : "");
const answerOf = (step: ZenSendStep) =>
  step.kind === "respond" || step.kind === "decide" ? (step.requestId as string) : null;

/** The server's word on a step, as the client hands it to the machine. */
const okResult: ZenSendResult = { kind: "ok" };
const refusedResult: ZenSendResult = {
  kind: "failure",
  error: { _tag: "OrchestrationDispatchCommandError" },
  interrupted: false,
  outcomeUnknown: false,
  message: "refused",
};
/** The client gave up waiting for the host to confirm; the host may still apply the command. */
const unconfirmedResult: ZenSendResult = {
  kind: "failure",
  error: { _tag: "EnvironmentRpcUnavailableError" },
  interrupted: false,
  outcomeUnknown: false,
  message: "host did not confirm the message within 60 seconds.",
};
const cutResult: ZenSendResult = {
  kind: "failure",
  error: { _tag: "ConnectionTransientError" },
  interrupted: false,
  outcomeUnknown: true,
  message: "the socket closed",
};

/**
 * A copy of the entry that can still reach the store besides this window's own changes, which a
 * change the device refused leaves be. What a window shows of a hand-off it gave away is no copy.
 */
const heldElsewhere = (world: World, win: Win, commandId: string) =>
  [...world.store.values()].some((entry) => entry.commandId === commandId) ||
  world.windows.some(
    (other) =>
      other !== win &&
      other.machine.outbox.writes.some((write) =>
        write.ops.some((op) => op.op === "queue" && op.entry.commandId === commandId),
      ),
  ) ||
  world.handOffs.some((ops) =>
    ops.some((handed) => handed.op === "queue" && handed.entry.commandId === commandId),
  );

/** Runs one event through a window's machine and plays the store and the server for its effects. */
function dispatch(world: World, win: Win, event: ZenEvent, wakes = false) {
  const { state, effects } = zenReduce(win.machine, event, {
    now: world.clock,
    newId: () => `c${world.nextId++}`,
  });
  win.machine = state;
  // A take-back or answer replacement on an entry held only in this window completes locally while the store fails.
  for (const write of win.machine.outbox.writes) {
    for (const [index, op] of write.ops.entries()) {
      if (op.op === "queue") {
        if (!write.failed || write.hadUncertain === true) continue;
        for (const gone of write.optimistic[index]?.removed ?? []) {
          if (gone.kind !== "answer" || heldElsewhere(world, win, gone.commandId)) continue;
          const g = world.given.get(gone.commandId);
          if (g !== undefined && g.end === null && g.author === win.author) g.end = "replaced";
        }
        continue;
      }
      if (op.op !== "take-back" || heldElsewhere(world, win, op.commandId)) continue;
      if (write.follows.some((item) => item.op === index && item.follow.kind === "taken-back"))
        continue;
      for (const gone of write.optimistic[index]?.removed ?? []) {
        const g = world.given.get(gone.commandId);
        if (g !== undefined && g.end === null && g.author === win.author) g.end = "taken back";
      }
    }
  }
  // A step whose outcome nobody knows waits for its backoff before it goes again.
  const cut =
    event.type === "sent" && event.result.kind === "failure" ? world.cuts.get(event.id) : undefined;
  if (
    cut !== undefined &&
    effects.some(
      (effect) =>
        effect.type === "send" && "commandId" in effect.step && effect.step.commandId === cut,
    )
  )
    violate(world, "once", `w${win.index} sent ${cut} again at once, with no backoff`);
  for (const effect of effects) {
    if (effect.type === "wake") win.alarms.push(effect.at);
    if (effect.type === "send") {
      const step = effect.step;
      const commandId = "commandId" in step ? (step.commandId as string) : effect.id;
      const outbox = effect.id.includes("#");
      const entryId = outbox ? effect.id.split("#")[0]! : "";
      const base = outbox
        ? ((win.machine.outbox.entries[entryId]?.commandId as string | undefined) ??
          baseOf(commandId))
        : commandId;
      const settledBy = world.settledOk.get(base);
      const stillUnsettledInStore = [...world.store.values()].some(
        (entry) => entry.commandId === base && entry.settled === undefined,
      );
      // A landing whose end died with a page that could not hand it on goes again under its own
      // command id, which the server answers as the first delivery.
      if (
        outbox &&
        settledBy !== undefined &&
        !world.settleHandOffFailed.has(base) &&
        (settledBy === win.author || !stillUnsettledInStore)
      )
        violate(world, "once", `${base} was sent again after it had already settled ok`);
      // One command is on its way from one window at a time.
      if (
        world.rpcs.some(
          (rpc) =>
            rpc.orphan !== true &&
            rpc.window !== win.index &&
            rpc.taken === null &&
            rpc.commandId === commandId,
        )
      )
        violate(world, "once", `${commandId} went out from both windows at once`);
      world.rpcs.push({
        window: win.index,
        id: effect.id,
        step,
        commandId,
        base,
        outbox,
        wakes,
        taken: null,
      });
      const closed = win.closedBy.get(baseOf(commandId));
      if (closed !== undefined && closed.sentClosed === undefined)
        closed.sentClosed = closed.heard === (win.heardAt.get(closed.thread) ?? 0);
      const command = win.machine.commands[commandId];
      if (
        !outbox &&
        command !== undefined &&
        (step.kind === "message" || answerOf(step) !== null)
      ) {
        if (command.kind === "notes")
          world.noteTargets.set(commandId, pinsTargetRequest(world, command.key));
        else
          world.given.set(commandId, {
            author: win.author,
            requestId: answerOf(step),
            offline: false,
            text: null,
            passed: entriesOf(win).flatMap((entry) =>
              entry.kind === "answer" &&
              entry.requestId === answerOf(step) &&
              entry.settled === undefined
                ? [entry.commandId as string]
                : [],
            ),
            end: null,
          });
      }
      continue;
    }
    if (effect.type === "store") {
      for (const op of effect.ops)
        if (op.op === "settle" && op.outcome === "ok")
          world.settledOk.set(op.commandId, win.author);
      world.txns.push({ author: win.author, write: effect.write, ops: effect.ops });
      continue;
    }
    if (effect.type === "read-store") {
      if (world.storeOpenFails) dispatch(world, win, { type: "store-read-failed" });
      else {
        win.heardStorage = world.storageVersion;
        dispatch(world, win, {
          type: "stored",
          write: null,
          entries: snapshot(world),
          gone: world.gone,
          receipts: world.receipts,
        });
      }
      continue;
    }
    if (effect.type === "composer") {
      for (const typed of effect.text.match(/typed-\d+\b/g) ?? [])
        if (world.composer.some((prev) => new RegExp(`${typed}\\b`).test(prev)))
          violate(world, "once", `${typed} was moved to the message box twice`);
      for (const pin of effect.text.match(/<p\d+>/g) ?? [])
        if (world.composer.some((prev) => prev.includes(pin)))
          violate(world, "pins", `pin ${pin} was moved to the message box twice`);
      world.composer.push(effect.text);
    } else if (effect.type === "toast") {
      win.toasts.push(effect.toast.kind);
      if ("about" in effect.toast)
        for (const commandId of effect.toast.about)
          world.told.set(commandId, effect.toast.kind === "lost" ? "lost" : "unsent");
    }
  }
  settleStore(world, win);
  // A send the machine gave up on after its bound runs on at the server, unheard. A direct send
  // given up no longer closes its item: nobody knows whether it landed, so the item shows again.
  // One that never arrived is given up the same way: its window cannot tell it from one cut off.
  if (world.windows[win.index] === win)
    for (const rpc of [...world.rpcs, ...world.dropped])
      if (rpc.window === win.index && rpc.orphan !== true && !awaited(win, rpc)) {
        rpc.orphan = true;
        // Whether it took is unknown here until a retry of the same command is refused.
        const answered = answerOf(rpc.step);
        if (answered !== null)
          win.unknown.set(answered, new Set([...(win.unknown.get(answered) ?? []), rpc.base]));
        if (rpc.outbox || rpc.step.kind === "message") continue;
        win.closedBy.delete(rpc.base);
        // Nothing tells this window of its landing any more, so nothing moves on its account.
        win.expect.delete(rpc.base);
      }
  // A refusal another window marked in storage opens what this window's send closed, once read,
  // even while its own send of the same stored command is still out.
  // A refused Done, Keep or Remind keeps its mark in storage, which is how the window reads it.
  for (const commandId of win.closedBy.keys()) {
    const read = entriesOf(win).find((entry) => entry.commandId === commandId);
    if (
      (read?.settled?.outcome === "refused" ||
        (read === undefined && world.refused.has(commandId))) &&
      !sentDirectly(world, win, commandId)
    ) {
      win.closedBy.delete(commandId);
      win.expect.delete(commandId);
    }
  }
}

function entriesOf(win: Win): ReadonlyArray<ZenOutboxEntry> {
  return Object.values(win.machine.outbox.entries);
}

function stored(world: World): ReadonlyArray<ZenOutboxEntry> {
  return [...world.store.values()];
}

/** Entries a window still open queued in a change its store has not run yet. */
/** Entries on their way to the store: in a window's unstored changes, or handed on by a closed page. */
function pendingEntries(world: World): ReadonlyArray<ZenOutboxEntry> {
  const queued = (ops: ReadonlyArray<ZenOutboxOp>) =>
    ops.flatMap((op) => (op.op === "queue" ? [op.entry] : []));
  return [
    ...world.windows.flatMap((win) =>
      win.machine.outbox.writes.flatMap((write) => queued(write.ops)),
    ),
    ...world.handOffs.flatMap(queued),
  ];
}

/** Entries closed pages handed on that no window took yet. */
const handedOn = (world: World): ReadonlyArray<ZenOutboxEntry> =>
  world.handOffs.flatMap((ops) => ops.flatMap((op) => (op.op === "queue" ? [op.entry] : [])));

/** Notes entries and answers given offline, as each window queues them. */
function trackGiven(world: World) {
  for (const entry of stored(world)) world.storedEver.add(entry.commandId);
  for (const entry of stored(world))
    for (const [id] of world.pins)
      if (
        (entry.kind === "message" && entry.text.includes(label(id))) ||
        (entry.kind === "read" && entry.notes?.text.includes(label(id)) === true)
      )
        world.queuedPins.add(id);
  for (const win of world.windows)
    for (const entry of entriesOf(win)) {
      if (entry.kind === "message" && entry.pins !== undefined)
        world.noteTargets.set(entry.commandId, entry.pins.requestId ?? null);
      if (entry.kind !== "answer" && entry.kind !== "message") continue;
      if (!world.given.has(entry.commandId))
        world.given.set(entry.commandId, {
          author: entry.queuedBy ?? "w0",
          requestId: entry.kind === "answer" ? entry.requestId : null,
          offline: true,
          text: entry.text ?? null,
          end: null,
        });
    }
}

const viewKeys = (win: Win) => win.machine.view.items.map((item) => item.key);
const liveSections = (win: Win) =>
  zenCardView(win.machine).sections.filter((section) => section.ended === null);

/** A section the dock can answer: a lone question that takes text, or an approval that takes feedback. */
function dockAnswers(world: World, requestId: string) {
  const found = request(world, requestId);
  if (found.kind === "approval") return found.freeText && found.capability !== "not_resumable";
  return found.questions === 1 && found.freeText && found.capability !== "not_resumable";
}

/** The section the user is in: the one they last acted in while it waits, else the dock's first. */
function meant(world: World, win: Win) {
  const live = liveSections(win);
  const thread = win.machine.view.current?.thread.threadId ?? "";
  const chose = win.chose.get(thread);
  return (
    live.find((section) => section.requestId === chose) ??
    live.find((section) => dockAnswers(world, section.requestId)) ??
    live[0] ??
    null
  );
}

function snapshotView(win: Win): Omit<Expect, "acted" | "nav"> {
  return {
    keys: viewKeys(win),
    index: win.machine.view.index,
    keptShown: win.machine.view.keptShown,
    refused: [...refusedKeys(win)],
  };
}

function expectMove(win: Win, from: Omit<Expect, "acted" | "nav">, acted: string): Expect {
  return { ...from, acted, nav: win.nav };
}

/** An item one of the user's closing sends closes: still on its way, or no change heard since. */
const closedNow = (world: World, win: Win, key: string) =>
  [...win.closedBy].some(
    ([commandId, closer]) =>
      closer.key === key &&
      // A leave the server refused closes nothing.
      ![...world.refused].some((refused) => baseOf(refused) === commandId) &&
      (closer.heard === (win.heardAt.get(closer.thread) ?? 0) ||
        // A send on its way keeps its item closed, if the item was still closed when it went and
        // is still the item the user closed.
        (closer.sentClosed === true &&
          revisionOf(world, win, key) === closer.revision &&
          world.rpcs.some((rpc) => rpc.window === win.index && rpc.base === commandId))),
  );

const closedHere = (win: Win, key: string) =>
  [...win.closedBy.values()].some((closer) => closer.key === key);

/** The user opened an item again: none of their sends closes it any more. */
function reopen(win: Win, key: string) {
  for (const [commandId, closer] of win.closedBy)
    if (closer.key === key) win.closedBy.delete(commandId);
}

/** One of the user's closing sends: its item, and the change of its thread heard then. */
interface Closer {
  readonly key: string;
  readonly thread: string;
  readonly heard: number;
  /** The item as the user closed it. */
  readonly revision: string | null;
  /** Whether the item was still closed when the send went out; unset until it does. */
  sentClosed?: boolean | undefined;
}

function closer(world: World, win: Win, key: string, thread: string): Closer {
  return {
    key,
    thread,
    heard: win.heardAt.get(thread) ?? 0,
    revision: revisionOf(world, win, key),
  };
}

/** An item's revision as a window heard the queue. */
const revisionOf = (world: World, win: Win, key: string) =>
  heardQueue(world, win).find((item) => item.key === key)?.revision ?? null;

/** Items a window keeps for a refusal it read in the store, until the user moves past them. */
const refusedKeys = (win: Win) =>
  new Set(
    entriesOf(win)
      .filter(
        (entry) =>
          entry.settled?.outcome === "refused" &&
          entry.kind !== "reopen" &&
          !(entry.kind === "message" && !entry.text.includes("typed-")),
      )
      .map((entry) => entry.itemKey),
  );

/** Where Zen should go after leaving `acted`: the next item the user saw that they did not close or answer. */
function expectedKeys(
  world: World,
  win: Win,
  expect: Expect,
  thenRefused = false,
): ReadonlyArray<string | null> {
  const refused = new Set([...refusedKeys(win), ...(thenRefused ? expect.refused : [])]);
  const listed = new Set([...heardQueue(world, win).map((item) => item.key), ...refused]);
  const requestOf = (key: string) =>
    heardQueue(world, win).find((candidate) => candidate.key === key)?.requestId ?? null;
  // Its own answer on its way, sent from here or by another window from storage. A direct send
  // the window gave up on may have landed, so its item shows again.
  const sends = (requestId: string) =>
    world.rpcs.filter(
      (rpc) =>
        answerOf(rpc.step) === requestId &&
        !(rpc.orphan === true && !rpc.outbox) &&
        (rpc.window === win.index || world.given.get(rpc.base)?.author === win.author),
    );
  // Another window's send of it is known here once this window's store shows it tried.
  const known = (rpc: Rpc) =>
    rpc.window === win.index ||
    entriesOf(win).some((entry) => entry.commandId === rpc.base && entry.attemptedAt !== undefined);
  // One cut off from the outbox goes again by itself, so the item may be passed or shown.
  const cut = (rpc: Rpc) => rpc.outbox && rpc.orphan === true;
  const answered = (requestId: string) =>
    win.accepted.has(requestId) || sends(requestId).some((rpc) => known(rpc) && !cut(rpc));
  const sentUnheard = (requestId: string) =>
    sends(requestId).some((rpc) => !known(rpc) || cut(rpc));
  // The server took an answer from here that the window may not have heard of yet.
  const tookOne = (requestId: string) =>
    [...world.applied].some(
      (commandId) =>
        world.given.get(commandId)?.requestId === requestId &&
        world.given.get(commandId)?.author === win.author,
    );
  const { keys, index } = expect;
  const after = expect.keptShown
    ? [...keys.slice(index), ...keys.slice(0, index)]
    : [...keys.slice(index + 1), ...keys.slice(0, index)];
  const fine: Array<string | null> = [];
  for (const key of after) {
    if (key === expect.acted || !listed.has(key)) continue;
    if (closedNow(world, win, key) && !refused.has(key)) continue;
    const requestId = requestOf(key);
    // An item with a refusal to show is a place to go, though its request is answered now.
    if (requestId !== null && answered(requestId) && !refused.has(key)) continue;
    fine.push(key);
    if (requestId === null || (!tookOne(requestId) && !sentUnheard(requestId))) return fine;
  }
  return [...fine, null];
}

/** An item the user closed or answered that the server no longer lists: the view cannot stay on it. */
const closedAndGone = (world: World, win: Win, key: string) =>
  !heardQueue(world, win).some((item) => item.key === key) &&
  (closedHere(win, key) ||
    [...world.given.values()].some(
      (given) =>
        given.author === win.author &&
        given.requestId !== null &&
        request(world, given.requestId).thread === key.split(":")[2],
    ));

/** Text or pins the user left on the card in view, which keep the card in view. */
function cardHasWork(win: Win) {
  const { card, dock, pins } = win.machine;
  if (card.key === null) return false;
  const keys = [card.key, ...card.known.map((section) => mark(section.requestId))];
  return keys.some((key) => dock[key] !== undefined || pins[key] !== undefined);
}

/** A send of this window still out that no stored entry stands for, so only its reply tells. */
const sentDirectly = (world: World, win: Win, commandId: string) =>
  world.rpcs.some((rpc) => rpc.window === win.index && rpc.base === commandId && !rpc.outbox);

/**
 * A write reads storage first, so any step can bring word that a send this window is waiting on
 * landed from another window; the view then leaves the item as on its own reply.
 */
function heardLanding(world: World, win: Win, before: string | null): boolean {
  let heard = false;
  for (const [commandId, expect] of win.expect) {
    if (
      !landedCommand(world, commandId) ||
      entriesOf(win).some(
        (entry) => entry.commandId === commandId && entry.settled === undefined,
      ) ||
      sentDirectly(world, win, commandId)
    )
      continue;
    win.expect.delete(commandId);
    checkMove(world, win, expect, before);
    heard = true;
  }
  return heard;
}

function checkMove(world: World, win: Win, expect: Expect, before: string | null) {
  const now = win.machine.currentKey;
  // The view leaves an item once; another action on it that settles later leaves nothing more.
  if (now !== before)
    for (const [commandId, other] of win.expect)
      if (other.acted === expect.acted && other !== expect)
        win.expect.set(commandId, { ...other, nav: -1 });
  // The view left that item already, as when the server took it off the list first.
  if (win.nav !== expect.nav || before !== expect.acted) {
    // An empty view taking up an item that waits moves nobody, nor does leaving one gone.
    if (now !== before && before !== null && !closedAndGone(world, win, before))
      violate(
        world,
        "moves",
        `w${win.index} moved to ${now} after the user went on from ${expect.acted}`,
      );
    return;
  }
  // An item that showed a refusal when the user acted is a place to go, though another window may
  // end the refusal meanwhile.
  const wants = [
    ...new Set([...expectedKeys(world, win, expect), ...expectedKeys(world, win, expect, true)]),
  ];
  // With nothing after it, the view stays on whatever still waits that the user did not close.
  const stays =
    wants.includes(null) &&
    (now === null ||
      (heardQueue(world, win).some((item) => item.key === now) && !closedNow(world, win, now)) ||
      refusedKeys(win).has(now));
  if (!wants.includes(now) && !stays)
    violate(
      world,
      "moves",
      `w${win.index} left ${expect.acted} for ${now ?? "nothing"}, not ${wants.map((want) => want ?? "nothing").join(" or ")}${
        env.ZEN_MODEL_TRACE === undefined
          ? ""
          : ` ${JSON.stringify({ from: expect, queue: win.machine.queue.map((item) => item.key), closing: win.machine.closing })}`
      }`,
    );
}

/** The server takes a command; a command id it saw before is answered from its receipt. */
function take(world: World, rpc: Rpc, stays: boolean) {
  const step = rpc.step;
  const commandId = rpc.commandId;
  const given = world.given.get(rpc.base);
  // A copy that went before, which the server answers from its receipt, changes nothing.
  if (
    (given?.end === "taken back" || given?.end === "replaced") &&
    !world.applied.has(commandId) &&
    !world.refused.has(commandId)
  )
    violate(world, "once", `${rpc.base}, ${given.end}, was sent`);
  const requestId = answerOf(step);
  // An answer the window showed waiting goes out no more once the user sent a later one past it.
  const later = [...world.given].find(([, other]) => other.passed?.includes(rpc.base) === true);
  if (later !== undefined && !world.applied.has(rpc.base) && !world.refused.has(rpc.base))
    violate(world, "once", `${rpc.base} went out after ${later[0]}, a later answer to its request`);
  // A command id keeps the outcome the server gave it first; close-item and reopen-item carry no
  // command id on the wire and run idempotently on the server instead of replaying a receipt.
  const hasReceipt = "commandId" in step;
  if (hasReceipt && world.refused.has(commandId)) {
    rpc.taken = "refused";
    return;
  }
  if (hasReceipt && world.applied.has(commandId)) {
    // Answered from its receipt: a request the server still lists took the answer and waits on.
    rpc.taken = "ok";
    if (requestId !== null && request(world, requestId).status === "pending") rpc.stays = true;
    return;
  }
  const author = given?.author ?? world.windows[rpc.window].author;
  if (requestId !== null) {
    const found = request(world, requestId);
    if (found.status !== "pending") {
      rpc.taken = "refused";
      world.refused.add(commandId);
      world.refusedBases.add(rpc.base);
      return;
    }
    if (stays) rpc.stays = true;
    else {
      found.status = "resolved";
      found.by = author;
    }
    if (step.kind === "decide" && step.feedback !== null)
      deliverText(world, found.thread, step.feedback, requestId);
    world.applied.add(commandId);
    touch(world, found.thread);
    rpc.taken = "ok";
    return;
  }
  const thread = threadOfStep(step);
  const th = world.threads.get(thread);
  const refuse = () => {
    rpc.taken = "refused";
    world.refusedBases.add(rpc.base);
    if (hasReceipt) world.refused.add(commandId);
  };
  const leave = world.leaves.get(rpc.base);
  switch (step.kind) {
    case "message": {
      if (th!.deleted || th!.archived) {
        refuse();
        return;
      }
      // Notes of a Done or Keep go with its reply; other notes with what they were pinned for.
      const target = commandId.endsWith(":notes")
        ? null
        : (world.noteTargets.get(commandId) ?? null);
      deliverText(world, thread, step.message.text, target);
      th!.visitedMs = world.clock;
      break;
    }
    case "snooze":
      if (
        th!.deleted ||
        th!.archived ||
        Date.parse(step.until) <= world.clock ||
        pendingOf(world, thread).some((candidate) => candidate.kind === "approval") ||
        th!.queuedRun
      ) {
        refuse();
        return;
      }
      th!.snoozedAtMs = world.clock;
      th!.snoozedUntilMs = Date.parse(step.until);
      th!.wakes = rpc.wakes;
      break;
    case "unsnooze":
      if (th!.deleted || th!.archived) {
        refuse();
        return;
      }
      th!.snoozedAtMs = null;
      th!.snoozedUntilMs = null;
      break;
    case "pin":
      if (th!.deleted || th!.archived) {
        refuse();
        return;
      }
      th!.pinned = true;
      break;
    case "unpin":
      if (th!.deleted || th!.archived) {
        refuse();
        return;
      }
      th!.pinned = false;
      break;
    case "visit":
      if (th!.deleted) {
        refuse();
        return;
      }
      // A reply is read as of when the user pressed Done or Keep.
      if (leave !== undefined && Date.parse(step.visitedAt) !== leave.pressedAt)
        violate(
          world,
          "once",
          `${rpc.base} marks ${thread} read as of ${step.visitedAt}, not when the user pressed ${leave.action}`,
        );
      th!.visitedMs = Math.max(th!.visitedMs, Date.parse(step.visitedAt) + 1);
      break;
    case "unread":
      if (th!.deleted) {
        refuse();
        return;
      }
      th!.visitedMs = UNSEEN;
      break;
    case "close-item": {
      const owner = [...world.threads.entries()].find(
        ([, candidate]) => candidate.openItemId === step.itemId,
      );
      if (owner === undefined || owner[1].deleted) {
        refuse();
        return;
      }
      owner[1].openItemClosed = true;
      touch(world, owner[0]);
      break;
    }
    case "reopen-item": {
      const owner = [...world.threads.entries()].find(
        ([, candidate]) => candidate.openItemId === step.itemId,
      );
      if (owner === undefined || owner[1].deleted) {
        refuse();
        return;
      }
      owner[1].openItemClosed = false;
      touch(world, owner[0]);
      break;
    }
    default:
      break;
  }
  const landed = world.landedSteps.get(rpc.base) ?? new Set<string>();
  landed.add(step.kind);
  world.landedSteps.set(rpc.base, landed);
  // One press of Done, Keep or Remind lands once, until the user brings the item back. One a
  // closing page could not hand on is gone as far as its window knows, though a stale copy of an
  // earlier hand-off may still send it.
  if (
    leave !== undefined &&
    (step.kind === "visit" ||
      step.kind === "snooze" ||
      (step.kind === "close-item" && leave.key.startsWith("open:")))
  ) {
    const since = world.undoneAt.get(`${leave.window}:${leave.key}`) ?? -1;
    const twice = [...world.leaves].find(
      ([other, earlier]) =>
        other !== rpc.base &&
        earlier.window === leave.window &&
        earlier.key === leave.key &&
        earlier.pressedAt > since &&
        !world.handOffFailed.has(other) &&
        !world.handOffFailed.has(rpc.base) &&
        !world.refusedBases.has(other) &&
        !world.refusedBases.has(rpc.base) &&
        earlier.blind !== true &&
        leave.blind !== true &&
        leaveLanded(world, other),
    );
    if (twice !== undefined)
      violate(
        world,
        "once",
        `${leave.key} was left twice from w${leave.window}: ${twice[0]} and ${rpc.base}`,
      );
  }
  if (hasReceipt) world.applied.add(commandId);
  if (thread !== "") touch(world, thread);
  rpc.taken = "ok";
}

/** The step of a send an rpc is: an outbox step names itself in its send id. */
const stepName = (rpc: Rpc) => (rpc.outbox ? rpc.id.split("#")[1]! : rpc.step.kind);

/** A command the user gave landed: whole, or the step that ends a Done, Keep or Remind. */
const landedCommand = (world: World, commandId: string) =>
  world.applied.has(commandId) || leaveLanded(world, commandId);

/** A Done or Keep lands once its reply is read and its open items are closed; a Remind with snooze. */
function leaveLanded(world: World, commandId: string) {
  const leave = world.leaves.get(commandId);
  const steps = world.landedSteps.get(commandId);
  if (leave === undefined || steps === undefined) return false;
  if (leave.action === "snooze") return steps.has("snooze");
  return (!leave.isReply || steps.has("visit")) && (!leave.hasOpenItem || steps.has("close-item"));
}

/** The request pins kept under a key were made for, or null for an item's reply. */
const pinsTargetRequest = (world: World, key: string) => {
  const id = key.slice(`request:${ENV}:`.length);
  return world.requests.some((candidate) => candidate.id === id) ? id : null;
};

/** A message reaches its thread: every pin in it was made for the request it goes with, after its answer. */
function deliverText(world: World, thread: string, text: string, target: string | null) {
  const before = world.messages.map((message) => message.text);
  world.messages.push({ thread, text });
  // What the user typed reaches the agent once, however often a send of it was cut or retried.
  for (const typed of text.match(/typed-\d+\b/g) ?? [])
    if (before.some((earlier) => new RegExp(`${typed}\\b`).test(earlier)))
      violate(world, "once", `${typed} reached the agent twice`);
  for (const [id, pin] of world.pins) {
    if (!text.includes(label(id))) continue;
    if (before.some((earlier) => earlier.includes(label(id))))
      violate(world, "pins", `pin ${id} reached the agent twice`);
    // Pins the user sent as a reply of their own go where they sent them.
    if (world.sentAlone.has(id)) continue;
    const authors = [pin.author, ...(pin.before ?? [])];
    if (pin.meant !== target)
      violate(
        world,
        "pins",
        `pin ${id} for ${pin.meant ?? "the reply"} went with ${target ?? "a reply"}`,
      );
    else if (
      target !== null &&
      authors.every((author) => truth(world, target, author) !== "here") &&
      ![...world.applied].some(
        (commandId) =>
          world.given.get(commandId)?.requestId === target &&
          authors.includes(world.given.get(commandId)!.author),
      )
    )
      violate(world, "pins", `notes for ${target} went out without its answer`);
  }
}

/**
 * A refusal the machine hears of something the user gave on an item: an answer, a message, a Done,
 * Keep or Remind. Pinned notes alone go to the message box instead, and an undo says so in a toast.
 */
function noteRefusal(world: World, win: Win, rpc: Rpc) {
  if (world.heardRefused.has(rpc.base)) return;
  world.heardRefused.add(rpc.base);
  const direct = win.machine.commands[rpc.commandId];
  if (!rpc.outbox) {
    if (direct?.kind === "answer" || direct?.kind === "reply")
      world.refusals.set(rpc.commandId, {
        key: direct.item.key,
        heardAt: world.step,
        seenIn: new Map(),
      });
    return;
  }
  const entry = entriesOf(win).find((candidate) => candidate.commandId === rpc.base);
  if (entry === undefined || entry.kind === "reopen" || entry.kind === "refused") return;
  if (entry.kind === "message" && !entry.text.includes("typed-")) return;
  world.refusals.set(rpc.base, { key: entry.itemKey, heardAt: world.step, seenIn: new Map() });
}

const refusedMark = (commandId: string) => (entry: ZenOutboxEntry) =>
  entry.commandId === commandId && entry.settled?.outcome === "refused";

/** The user acts on an item with its refusals in view: those were seen. */
function actWithRefusals(world: World, win: Win, key: string) {
  for (const [commandId, refusal] of world.refusals)
    if (refusal.key === key && refusal.seenIn.has(win.index)) world.refusals.delete(commandId);
}

/**
 * Ends the refusals the user saw and left, or acted on since. Runs after every step, the ones
 * that settle everything included, since a reply landing moves the window too.
 */
function watchRefusals(world: World) {
  for (const [commandId, refusal] of world.refusals) {
    const marked = refusedMark(commandId);
    // A Done, Keep or Remind given on the item since, or a later answer to the same request,
    // takes the refusal's place, as does another answer the store put in its place.
    const given = world.given.get(commandId);
    const number = (id: string) => Number(id.slice(1));
    const replacedBy = (entry: ZenOutboxEntry) =>
      entry.kind === "answer" &&
      entry.requestId === given?.requestId &&
      entry.commandId !== commandId;
    if (
      (world.actedOn.get(refusal.key) ?? -1) >= refusal.heardAt ||
      (given?.requestId != null &&
        ([...world.given].some(
          ([later, other]) =>
            other.requestId === given.requestId && number(later) > number(commandId),
        ) ||
          (!world.windows.some((win) => entriesOf(win).some(marked)) &&
            [...stored(world), ...pendingEntries(world), ...world.windows.flatMap(entriesOf)].some(
              replacedBy,
            ))))
    ) {
      world.refusals.delete(commandId);
      continue;
    }
    for (const win of world.windows) {
      const knows = entriesOf(win).some(marked);
      // The user saw it and then moved, though Zen may have had nowhere else to go.
      const seen = refusal.seenIn.get(win.index);
      if (
        seen !== undefined &&
        win.lastCurrent === refusal.key &&
        (win.machine.currentKey !== refusal.key || win.nav > seen)
      ) {
        world.refusals.delete(commandId);
        break;
      }
      if (knows && win.machine.currentKey === refusal.key && seen === undefined)
        refusal.seenIn.set(win.index, win.nav);
    }
  }
  for (const win of world.windows) win.lastCurrent = win.machine.currentKey;
}

/**
 * A refusal stays on its item, in every window that knows of it, until the user had the item in
 * view and left it.
 */
function checkRefusals(world: World) {
  watchRefusals(world);
  // Not counted is said only of what the server turned down; one it may have taken may have landed.
  for (const entry of [
    ...stored(world),
    ...pendingEntries(world),
    ...world.windows.flatMap(entriesOf),
  ])
    if (
      entry.settled?.outcome === "refused" &&
      !world.refusedBases.has(entry.commandId) &&
      ![...world.refused].some(
        (id) => id === entry.commandId || id.startsWith(`${entry.commandId}:`),
      )
    )
      violate(
        world,
        "once",
        `${entry.commandId} shows as not counted, but the server did not refuse it`,
      );
  for (const [commandId, refusal] of world.refusals) {
    const marked = refusedMark(commandId);
    const holders = world.windows.filter((win) => entriesOf(win).some(marked));
    if (
      holders.length === 0 &&
      !stored(world).some(marked) &&
      !pendingEntries(world).some(marked)
    ) {
      // One whose mark went with a page that could not store it goes out again and is refused again.
      const again =
        [...stored(world), ...pendingEntries(world), ...world.windows.flatMap(entriesOf)].some(
          (entry) => entry.commandId === commandId && entry.settled === undefined,
        ) || world.rpcs.some((rpc) => rpc.base === commandId && rpc.orphan !== true);
      if (!again && !lostWithClosedPage(world, commandId) && !leaveLanded(world, commandId))
        violate(
          world,
          "once",
          `the refusal of ${commandId} left ${refusal.key} before the user saw it`,
        );
      world.refusals.delete(commandId);
      continue;
    }
    for (const win of holders)
      if (!viewKeys(win).includes(refusal.key) && win.machine.view.current?.key !== refusal.key)
        violate(
          world,
          "once",
          `w${win.index} knows ${commandId} was refused but does not show ${refusal.key}`,
        );
  }
}

/** What a window does with how its send ended. */
function settle(world: World, rpc: Rpc, outcome: "ok" | "refused" | "unknown") {
  // The window that sent it reloaded: nobody hears how it ended.
  if (rpc.orphan === true) return;
  settleRpc(world, rpc, outcome);
}

/** The machine still waits on a send's word: it did not give it up after its bound. */
const awaited = (win: Win, rpc: Rpc) =>
  win.machine.commands[rpc.commandId] !== undefined ||
  Object.values(win.machine.outbox.sending).some((sending) => sending.sendId === rpc.id);

function settleRpc(world: World, rpc: Rpc, heard: "ok" | "refused" | "unknown" | "unconfirmed") {
  const outcome = heard === "unconfirmed" ? "unknown" : heard;
  const win = world.windows[rpc.window];
  const before = win.machine.currentKey;
  const waited = awaited(win, rpc);
  if (outcome === "unknown") world.cuts.set(rpc.id, rpc.commandId);
  if (outcome === "refused" && waited) noteRefusal(world, win, rpc);
  dispatch(world, win, {
    type: "sent",
    id: rpc.id,
    result:
      heard === "ok"
        ? okResult
        : heard === "refused"
          ? refusedResult
          : heard === "unconfirmed"
            ? unconfirmedResult
            : cutResult,
  });
  if (!waited) return;
  // A step that landed before the last one of its send leaves the item where it is.
  if (
    outcome === "ok" &&
    rpc.outbox &&
    (["notes", "pin"].includes(stepName(rpc)) ||
      (stepName(rpc) === "visit" && world.leaves.get(rpc.base)?.hasOpenItem === true))
  )
    return;
  const expect = win.expect.get(rpc.base);
  win.expect.delete(rpc.base);
  const answered = answerOf(rpc.step);
  // The window that gave the answer hears of it too, from the deliverer's mark in storage.
  if (answered !== null && outcome === "ok" && rpc.stays === true) {
    win.accepted.add(answered);
    const author = world.given.get(rpc.base)?.author;
    if (author !== undefined) windowOf(world, author)?.accepted.add(answered);
  }
  // A send whose outcome is unknown said so in its failure; how its request ended is unclear.
  const commandId = rpc.base;
  // The window that gave the answer cannot know either, whichever window sent it.
  const givenBy = world.given.get(commandId)?.author;
  const knowers = new Set([
    win,
    ...(givenBy === undefined
      ? []
      : [windowOf(world, givenBy)].filter((other) => other !== undefined)),
  ]);
  for (const knower of knowers) {
    if (answered !== null && outcome === "unknown")
      knower.unknown.set(answered, new Set([...(knower.unknown.get(answered) ?? []), commandId]));
    // A refusal of a command id proves no earlier send of that command landed.
    if (answered !== null && outcome === "refused") knower.unknown.get(answered)?.delete(commandId);
  }
  // A queued reply or direct reply moving to the outbox still waits to go, so its item stays closed.
  const waits = (rpc.outbox || rpc.step.kind === "message") && outcome === "unknown";
  // It goes again later; whether its item is still closed then is decided then.
  const closed = win.closedBy.get(rpc.base);
  if (waits && closed !== undefined) closed.sentClosed = undefined;
  // Another window's word in storage that the same command landed moves this one as well.
  const heardLanded =
    waits &&
    landedCommand(world, commandId) &&
    !entriesOf(win).some((entry) => entry.commandId === commandId);
  if (outcome !== "ok" && !heardLanded) {
    if (!waits) win.closedBy.delete(rpc.base);
    // Its retry still leaves the item once it lands.
    else if (expect !== undefined) win.expect.set(rpc.base, expect);
    // An empty view takes up an item that waits again, this send's or one whose refusal the
    // window read from storage meanwhile.
    const shown = win.machine.view.current;
    const returned =
      before === null &&
      shown !== null &&
      (!closedNow(world, win, shown.key) || refusedKeys(win).has(shown.key));
    // The view cannot stay on an item the server stopped listing meanwhile.
    const gone = before !== null && !heardQueue(world, win).some((item) => item.key === before);
    if (
      win.machine.currentKey !== before &&
      !returned &&
      !gone &&
      !heardLanding(world, win, before)
    )
      violate(world, "moves", `w${win.index} moved on a send that did not land`);
    return;
  }
  const settling =
    rpc.outbox &&
    outcome === "ok" &&
    win.machine.outbox.writes.some(
      (write) =>
        !write.failed && write.ops.some((op) => op.op === "settle" && op.commandId === rpc.base),
    );
  if (settling) {
    if (expect !== undefined) win.expect.set(rpc.base, expect);
    return;
  }
  if (expect !== undefined) checkMove(world, win, expect, before);
  else if (
    win.machine.currentKey !== before &&
    before !== null &&
    !closedAndGone(world, win, before) &&
    !heardLanding(world, win, before)
  )
    violate(world, "moves", `w${win.index} moved to ${win.machine.currentKey} without the user`);
}

type Step = readonly [name: string, run: (world: World, n: number) => void];
type Group = "server" | "hear" | "network" | "device" | "user0" | "user1";

function hearShell(world: World, win: Win, thread: string) {
  win.shells.set(thread, JSON.stringify(shellOf(world, thread)));
  win.openItems.set(thread, JSON.stringify(openItemOf(world, thread)));
  win.heardAt.set(thread, (win.heardAt.get(thread) ?? 0) + 1);
  win.heardNow = world.clock;
  dispatch(world, win, {
    type: "queue",
    items: heardQueue(world, win),
    threads: threadInfo(win, world),
  });
  for (const [commandId, expect] of win.expect)
    if (expect.acted !== win.machine.currentKey) win.expect.set(commandId, { ...expect, nav: -1 });
}

function detailOf(world: World, thread: string) {
  return pendingOf(world, thread).map((candidate) => candidate.id);
}

function hearDetail(world: World, win: Win, thread: string) {
  const outcomes = new Map(
    world.requests
      .filter((candidate) => candidate.thread === thread && candidate.status !== "pending")
      .map((candidate) => [candidate.id, candidate.status as "resolved" | "cancelled" | "expired"]),
  );
  for (const id of win.accepted) if (request(world, id).thread === thread) win.accepted.delete(id);
  win.detail = { card: win.machine.card.key ?? "", pending: detailOf(world, thread) };
  dispatch(world, win, {
    type: "detail",
    thread: { environmentId: ENV, threadId: thread } as never,
    pending: asPending(world, thread),
    outcomes,
  });
}

function connect(world: World) {
  for (const win of world.windows) connectWindow(world, win);
}

/** A window hears which machines it reaches and which of them it knows the config of. */
function connectWindow(world: World, win: Win) {
  const reached = new Set(world.online ? [ENV] : []);
  dispatch(world, win, {
    type: "connected",
    environmentIds: reached,
    ready: win.config ? reached : new Set(),
  });
}

/**
 * A window reloads: its memory is gone, it comes back under a new id with what the store holds
 * now, and what it had on its way may still land at the server, unheard. A change of its store
 * that had not run yet goes with the page.
 */
/**
 * A page closes and a new one opens in its window. What it had not stored goes to localStorage as
 * it closes, unless the device refuses that too; its unfinished transactions abort.
 */
function reload(world: World, index: 0 | 1, handOffFails: boolean) {
  const old = world.windows[index];
  // The tab keeps what its page had not sent, unless the device refuses that too.
  const kept = zenDrafts(old.machine);
  const handed = zenHandOff(old.machine);
  // Pins inside an in-flight approval decline cannot be retried or restored without risking double
  // delivery; if the page closes before it answers, those pins go with it if the decline misses.
  for (const command of Object.values(old.machine.commands))
    if (command.kind === "answer" && !command.notesAfter && command.pins !== null)
      for (const pin of command.pins.pins) world.pinsLostWithPage.add(pin.id);
  const recordFailedHandOff = (ops: ReadonlyArray<ZenOutboxOp>) => {
    for (const op of ops) {
      if (op.op === "queue") {
        world.handOffFailed.add(op.entry.commandId);
        const pins =
          op.entry.kind === "message"
            ? op.entry.pins?.pins
            : op.entry.kind === "read"
              ? op.entry.notes?.pins.pins
              : undefined;
        for (const pin of pins ?? []) world.pinsLostWithPage.add(pin.id);
      } else if (op.op === "settle" && op.outcome === "ok") {
        world.settleHandOffFailed.add(op.commandId);
      } else if (op.op === "settle" && op.outcome === "refused") {
        world.settleHandOffFailed.add(op.commandId);
        const pins =
          op.entry?.kind === "message"
            ? op.entry.pins?.pins
            : op.entry?.kind === "read"
              ? op.entry.notes?.pins.pins
              : undefined;
        for (const pin of pins ?? []) world.pinsLostWithPage.add(pin.id);
      } else if (op.op === "take-back") {
        const receipt =
          op.opId !== undefined
            ? world.receipts[op.opId]
            : op.claimReceipts?.map((id) => world.receipts[id]).find((r) => r !== undefined);
        const removed = receipt?.result.removed ?? [];
        for (const entry of removed) {
          const pins =
            entry.kind === "message"
              ? entry.pins?.pins
              : entry.kind === "read"
                ? entry.notes?.pins.pins
                : undefined;
          for (const pin of pins ?? []) world.pinsLostWithPage.add(pin.id);
        }
      }
    }
  };
  if (world.storageFull && handOffFails) {
    world.savedDrafts.delete(index);
    for (const set of Object.values(kept.pins))
      for (const pin of set.pins) world.pinsLostWithPage.add(pin.id);
    recordFailedHandOff(handed);
  } else world.savedDrafts.set(index, { tabId: old.tabId, drafts: kept });
  if (handed.length > 0 && world.storageFull && handOffFails) {
    recordFailedHandOff(handed);
  } else if (handed.length > 0) world.handOffs.push(handed);
  for (const write of old.machine.outbox.writes)
    for (const [idx, op] of write.ops.entries())
      if (op.op === "queue")
        for (const gone of write.optimistic[idx]?.removed ?? []) {
          if (gone.kind !== "answer" || heldElsewhere(world, old, gone.commandId)) continue;
          const g = world.given.get(gone.commandId);
          if (g !== undefined && g.end === null && g.author === old.author) g.end = "replaced";
        }
  for (const rpc of [...world.rpcs, ...world.dropped]) if (rpc.window === index) rpc.orphan = true;
  for (let at = world.txns.length - 1; at >= 0; at--)
    if (world.txns[at]!.author === old.author) world.txns.splice(at, 1);
  world.reloads += 1;
  for (const refusal of world.refusals.values()) refusal.seenIn.delete(index);
  const otherTab = world.windows[1 - index]!.tabId;
  const savedRecord = world.savedDrafts.get(index);
  const claimed = resolveTabDrafts(
    savedRecord?.drafts ?? null,
    savedRecord?.tabId ?? null,
    savedRecord !== undefined && otherTab === savedRecord.tabId,
    () => `tab-${++world.nextTabId}`,
  );
  const win = newWin(index, `w${index}.${world.reloads}`, claimed.tabId);
  win.config = false;
  win.heardStorage = world.storageVersion;
  world.windows[index] = win;
  // The new page takes what closed pages handed on as it mounts, before its first read returns.
  adoptHandOffs(world, win);
  const saved = claimed.drafts;
  if (saved !== null) {
    dispatch(world, win, { type: "drafts", saved });
    // Pins the new page holds now are its own, for the answers it gives.
    for (const set of Object.values(win.machine.pins))
      for (const pin of set.pins) {
        const made = world.pins.get(pin.id);
        if (made !== undefined)
          world.pins.set(pin.id, {
            ...made,
            author: win.author,
            before: [...(made.before ?? []), made.author],
          });
      }
    // Typed text and picks come back as they were.
    for (const [key, text] of Object.entries(saved.dock))
      if (win.machine.dock[key] !== text)
        violate(
          world,
          "once",
          `w${index}'s text typed for ${key} did not come back after a reload`,
        );
    for (const [requestId, draft] of Object.entries(saved.drafts))
      if (JSON.stringify(win.machine.drafts[requestId]) !== JSON.stringify(draft))
        violate(
          world,
          "picked",
          `w${index}'s picks in ${requestId} did not come back after a reload`,
        );
  }
  if (world.storeOpenFails) {
    dispatch(world, win, { type: "store-read-failed" });
    if (!win.toasts.includes("store-failed"))
      violate(world, "once", `w${win.index} gave no word when the store failed to open`);
  } else
    dispatch(world, win, {
      type: "stored",
      write: null,
      entries: snapshot(world),
      gone: world.gone,
      receipts: world.receipts,
    });
  connectWindow(world, win);
}

/**
 * Duplicates a live tab into the other window slot: the browser copies sessionStorage (both drafts
 * and tab id) while the source tab stays open. The new tab must see the source tab is alive and
 * drop the copied drafts so two windows never hold the same pins or text.
 */
function duplicateTab(world: World, fromIndex: 0 | 1) {
  const toIndex: 0 | 1 = fromIndex === 0 ? 1 : 0;
  const from = world.windows[fromIndex];
  const old = world.windows[toIndex];
  // Closing the replaced slot hands off what it had not stored yet; its own unsent pins go with it.
  for (const set of Object.values(zenDrafts(old.machine).pins))
    for (const pin of set.pins) world.pinsLostWithPage.add(pin.id);
  for (const command of Object.values(old.machine.commands))
    if (command.kind === "answer" && !command.notesAfter && command.pins !== null)
      for (const pin of command.pins.pins) world.pinsLostWithPage.add(pin.id);
  const handed = zenHandOff(old.machine);
  if (handed.length > 0 && world.storageFull) {
    for (const op of handed) {
      if (op.op === "queue") {
        world.handOffFailed.add(op.entry.commandId);
        const pins =
          op.entry.kind === "message"
            ? op.entry.pins?.pins
            : op.entry.kind === "read"
              ? op.entry.notes?.pins.pins
              : undefined;
        for (const pin of pins ?? []) world.pinsLostWithPage.add(pin.id);
      } else if (op.op === "settle" && op.outcome === "ok") {
        world.settleHandOffFailed.add(op.commandId);
      } else if (op.op === "settle" && op.outcome === "refused") {
        world.settleHandOffFailed.add(op.commandId);
        const pins =
          op.entry?.kind === "message"
            ? op.entry.pins?.pins
            : op.entry?.kind === "read"
              ? op.entry.notes?.pins.pins
              : undefined;
        for (const pin of pins ?? []) world.pinsLostWithPage.add(pin.id);
      } else if (op.op === "take-back") {
        const receipt =
          op.opId !== undefined
            ? world.receipts[op.opId]
            : op.claimReceipts?.map((id) => world.receipts[id]).find((r) => r !== undefined);
        const removed = receipt?.result.removed ?? [];
        for (const entry of removed) {
          const pins =
            entry.kind === "message"
              ? entry.pins?.pins
              : entry.kind === "read"
                ? entry.notes?.pins.pins
                : undefined;
          for (const pin of pins ?? []) world.pinsLostWithPage.add(pin.id);
        }
      }
    }
  } else if (handed.length > 0) world.handOffs.push(handed);
  for (const write of old.machine.outbox.writes)
    for (const [idx, op] of write.ops.entries())
      if (op.op === "queue")
        for (const gone of write.optimistic[idx]?.removed ?? []) {
          if (gone.kind !== "answer" || heldElsewhere(world, old, gone.commandId)) continue;
          const g = world.given.get(gone.commandId);
          if (g !== undefined && g.end === null && g.author === old.author) g.end = "replaced";
        }
  for (const rpc of [...world.rpcs, ...world.dropped])
    if (rpc.window === toIndex) rpc.orphan = true;
  for (let at = world.txns.length - 1; at >= 0; at--)
    if (world.txns[at]!.author === old.author) world.txns.splice(at, 1);
  world.reloads += 1;
  for (const refusal of world.refusals.values()) refusal.seenIn.delete(toIndex);
  // The browser copies sessionStorage from the live source tab.
  const copied = { tabId: from.tabId, drafts: zenDrafts(from.machine) };
  const claimed = resolveTabDrafts(
    copied.drafts,
    copied.tabId,
    world.windows[fromIndex].tabId === copied.tabId,
    () => `tab-${++world.nextTabId}`,
  );
  const win = newWin(toIndex, `w${toIndex}.${world.reloads}`, claimed.tabId);
  win.config = false;
  win.heardStorage = world.storageVersion;
  world.windows[toIndex] = win;
  adoptHandOffs(world, win);
  if (claimed.drafts !== null) {
    dispatch(world, win, { type: "drafts", saved: claimed.drafts });
  }
  if (world.storeOpenFails) {
    dispatch(world, win, { type: "store-read-failed" });
    if (!win.toasts.includes("store-failed"))
      violate(world, "once", `w${win.index} gave no word when the store failed to open`);
  } else
    dispatch(world, win, {
      type: "stored",
      write: null,
      entries: snapshot(world),
      gone: world.gone,
      receipts: world.receipts,
    });
  connectWindow(world, win);
}

/**
 * A page goes into the back-forward cache and comes back with its memory intact: as it hides it
 * hands on what it has not stored, as any closing page does; as it shows it takes its own hand-off
 * back, or, when the other window heard it and took it meanwhile (n odd), leaves it to that one.
 */
function backForward(world: World, index: 0 | 1, n: number) {
  const win = world.windows[index];
  const handed = zenHandOff(win.machine);
  const kept = handed.length > 0 && !world.storageFull;
  if (kept && n % 2 === 1) {
    // The page finds its hand-off taken once it shows; frozen until then, it does nothing else.
    const sends = (machine: ZenMachine) =>
      new Set([
        ...Object.keys(machine.commands),
        ...Object.values(machine.outbox.sending).flatMap((sending) =>
          sending.sendId === null ? [] : [sending.sendId],
        ),
      ]);
    const before = sends(win.machine);
    dispatch(world, win, { type: "handed-off" });
    const after = sends(win.machine);
    // What the page gave up is still on its way, as a closed page's sends are, unheard.
    for (const rpc of [...world.rpcs, ...world.dropped])
      if (rpc.window === index && before.has(rpc.id) && !after.has(rpc.id)) rpc.orphan = true;
    for (const op of handed) {
      if (op.op !== "claim" && op.op !== "release")
        world.givenUp.add(op.op === "queue" ? op.entry.commandId : op.commandId);
      // An answer the other page now sends may land unseen from here: how its request ended is
      // unknown to this page, as after a send whose outcome it never heard.
      if (op.op === "queue" && op.entry.kind === "answer")
        win.unknown.set(
          op.entry.requestId,
          new Set([...(win.unknown.get(op.entry.requestId) ?? []), op.entry.commandId]),
        );
    }
    world.handOffs.push(handed);
    adoptHandOffs(world, world.windows[1 - index]!);
  }
  adoptHandOffs(world, win);
  // The page reads the store again, as it may have changed while the page was frozen.
  if (world.storeOpenFails) dispatch(world, win, { type: "store-read-failed" });
  else {
    win.heardStorage = world.storageVersion;
    dispatch(world, win, {
      type: "stored",
      write: null,
      entries: snapshot(world),
      gone: world.gone,
      receipts: world.receipts,
    });
  }
}

function adoptHandOffs(world: World, win: Win) {
  const taken = world.handOffs.splice(0);
  world.adopted.push(...taken);
  for (const ops of taken) dispatch(world, win, { type: "adopt", ops });
}

/** A send of a new answer, not a retry of one given before that went out meanwhile. */
const answers = (world: World, rpc: Rpc, known: ReadonlySet<string>) =>
  answerOf(rpc.step) !== null && !known.has(rpc.base);

/** A user step of one window: the step itself and what its leaving should do. */
function userSteps(
  world: World,
  win: Win,
  add: (name: string, run: (w: World, n: number) => void) => void,
) {
  const w = `w${win.index}`;
  const card = win.machine.view.current;
  for (const key of viewKeys(win))
    if (key !== card?.key)
      add(`${w} goes to ${key}`, (world) => {
        win.nav += 1;
        reopen(win, key);
        dispatch(world, win, { type: "go", key });
      });
  if (card === null) return;
  const thread = card.thread.threadId;
  const before = () => ({ from: snapshotView(win), current: win.machine.currentKey });
  /** A user event that answers; it leaves at once when it was the last section waiting. */
  const answering = (name: string, event: ZenEvent, section: string | null) =>
    add(name, (world, n) => {
      const { from, current } = before();
      const lastLive = liveSections(win).length === 1;
      if (section !== null) win.chose.set(thread, section);
      const sent = world.rpcs.length;
      const known = new Set(world.given.keys());
      actWithRefusals(world, win, card.key);
      dispatch(world, win, event, n % 2 === 0);
      const answered = world.rpcs.slice(sent).find((rpc) => answers(world, rpc, known));
      // An answer from here that went again in the same step can leave nothing to answer either;
      // text or pins the user left on the card keep it.
      if (
        answered !== undefined &&
        (lastLive || liveSections(win).length === 0) &&
        !(win.machine.currentKey === current && cardHasWork(win))
      )
        checkMove(world, win, expectMove(win, from, card.key), current);
      else if (
        win.machine.currentKey !== current &&
        event.type !== "dock-send" &&
        !heardLanding(world, win, current)
      )
        violate(world, "moves", `${w} moved on ${name}`);
    });
  if (viewKeys(win).length > 0)
    add(`${w} next`, (world) => {
      const { from, current } = before();
      dispatch(world, win, { type: "next" });
      checkMove(world, win, expectMove(win, from, card.key), current);
      win.nav += 1;
    });
  for (const section of liveSections(win)) {
    const id = section.requestId;
    add(`${w} chooses ${id}`, (world) => {
      win.chose.set(thread, id);
      dispatch(world, win, { type: "choose", requestId: id });
    });
    if (section.kind === "question") {
      const several = section.userInput.questions.length > 1;
      for (const question of section.userInput.questions)
        for (const value of ["A", "B"])
          answering(
            `${w} picks ${value} in ${id}${several ? ` ${question.id}` : ""}`,
            { type: "toggle", requestId: id, questionId: question.id, value },
            id,
          );
      if (several) answering(`${w} sends ${id}`, { type: "send-answer", requestId: id }, id);
    } else
      answering(
        `${w} approves ${id}`,
        { type: "decide", requestId: id, decision: "accept" as never },
        id,
      );
  }
  if (liveSections(win).some((section) => section.kind === "question"))
    add(`${w} number key`, (world, n) => {
      const want = meant(world, win);
      const state =
        want === null ? null : zenRequestState(win.machine, card.thread, want.requestId);
      const keyable =
        want?.kind === "question" &&
        want.userInput.responseCapability !== "not_resumable" &&
        state?.fixed === false &&
        state.sending === false;
      const sections = liveSections(win).map((section) => section.requestId);
      // What a key edits; a send that went out meanwhile, as a retry does, is no key's doing.
      const per = (machine: ZenMachine) =>
        sections.map((id) => JSON.stringify(machine.drafts[id] ?? null));
      const picked = (id: string) =>
        Object.values(win.machine.drafts[id] ?? {}).some(
          (draft) => (draft.selectedOptionValues?.length ?? 0) > 0,
        );
      const beforeAll = per(win.machine);
      const fresh = want !== null && !picked(want.requestId);
      const { from, current } = before();
      const lastLive = sections.length === 1;
      const sent = world.rpcs.length;
      const known = new Set(world.given.keys());
      actWithRefusals(world, win, card.key);
      dispatch(world, win, { type: "key", digit: 1 + (n % 2) });
      const afterAll = per(win.machine);
      const changed = sections.filter((_, index) => beforeAll[index] !== afterAll[index]);
      // A key that picked puts the user in that section.
      if (changed.length > 0) win.chose.set(thread, changed[0]!);
      const offTarget = changed.filter((id) => id !== want?.requestId);
      if (offTarget.length > 0 || (keyable && fresh && changed.length === 0))
        violate(
          world,
          "picked",
          `a number key acted on ${changed.join() || "nothing"}, the user is in ${want?.requestId ?? "nothing"}`,
        );
      const answered = world.rpcs.slice(sent).some((rpc) => answers(world, rpc, known));
      if (
        answered &&
        (lastLive || liveSections(win).length === 0) &&
        !(win.machine.currentKey === current && cardHasWork(win))
      )
        checkMove(world, win, expectMove(win, from, card.key), current);
      else if (win.machine.currentKey !== current && !heardLanding(world, win, current))
        violate(world, "moves", `${w} moved on a number key`);
    });
  const dockKey = zenCardView(win.machine).dockKey;
  add(`${w} types`, (world, n) => {
    const dock = zenCardView(win.machine).dockSection;
    if (dock !== null) win.chose.set(thread, dock.requestId);
    const pad = n % 3 === 0 ? " " : n % 3 === 1 ? "\n" : "";
    dispatch(world, win, { type: "dock-text", text: `typed-${world.nextId++}${pad}` });
  });
  if (win.machine.dock[dockKey] !== undefined || win.machine.pins[dockKey] !== undefined)
    add(`${w} sends the dock`, (world) => {
      const { from, current } = before();
      const live = liveSections(win).length;
      const view = zenCardView(win.machine);
      if (view.dockSection === null || win.machine.dock[view.dockKey] === undefined)
        for (const pin of win.machine.pins[view.dockKey]?.pins ?? []) world.sentAlone.add(pin.id);
      const sent = world.rpcs.length;
      const queuedBefore = new Set(entriesOf(win).map((entry) => entry.commandId as string));
      actWithRefusals(world, win, card.key);
      dispatch(world, win, { type: "dock-send" });
      const rpc = world.rpcs.slice(sent).find((candidate) => !candidate.outbox);
      // A reply leaves a card where nothing waits, once a card that asks has loaded its requests.
      const asking = card.kind === "question" || card.kind === "approval";
      const nothingWaits = live === 0 && (!asking || view.heard);
      const leaves =
        rpc === undefined ? false : answerOf(rpc.step) !== null ? live <= 1 : nothingWaits;
      if (rpc !== undefined && leaves) {
        win.expect.set(rpc.base, expectMove(win, from, card.key));
        if (answerOf(rpc.step) === null)
          win.closedBy.set(rpc.base, closer(world, win, card.key, thread));
      }
      const queued = entriesOf(win).filter(
        (entry) =>
          entry.queuedBy === win.machine.windowId &&
          entry.attemptedAt === undefined &&
          !queuedBefore.has(entry.commandId as string),
      );
      if (rpc === undefined && queued.length > 0 && nothingWaits) {
        for (const entry of queued)
          win.closedBy.set(entry.commandId, closer(world, win, card.key, thread));
        checkMove(world, win, expectMove(win, from, card.key), current);
      } else if (win.machine.currentKey !== current && !heardLanding(world, win, current))
        violate(world, "moves", `${w} moved on sending the dock`);
    });
  add(`${w} pins`, (world) => {
    const id = `p${world.nextId++}`;
    const target = meant(world, win);
    world.pins.set(id, { window: win.index, author: win.author, meant: target?.requestId ?? null });
    if (!win.machine.pinMode) dispatch(world, win, { type: "pin-mode", on: true });
    dispatch(world, win, {
      type: "pin-add",
      pin: {
        id,
        page: "page",
        pageTitle: "Page",
        state: null,
        stateTitle: null,
        x: 1,
        y: 1,
        label: label(id),
      },
      active: true,
    });
  });
  for (const pin of win.machine.pins[dockKey]?.pins ?? [])
    add(`${w} removes ${pin.id}`, (world) => {
      world.removedPins.add(pin.id);
      dispatch(world, win, { type: "pin-remove", key: dockKey, id: pin.id });
    });
  const closing = (name: string, event: Extract<ZenEvent, { type: "snooze" | "done" | "keep" }>) =>
    add(name, (world, n) => {
      const { from } = before();
      const blind = !win.machine.outbox.loaded;
      const queuedBefore = new Set(entriesOf(win).map((entry) => entry.commandId as string));
      dispatch(world, win, event, n % 2 === 0);
      // The entry of this action, sent at once or waiting until the machine is back. A settled
      // one is an older leave whose mark another window wrote back to storage meanwhile.
      const kind = event.type === "snooze" ? "snooze" : "read";
      const entry = entriesOf(win).find(
        (candidate) =>
          candidate.kind === kind &&
          candidate.queuedBy === win.machine.windowId &&
          candidate.settled === undefined &&
          !queuedBefore.has(candidate.commandId),
      );
      if (entry === undefined) return;
      const commandId = entry.commandId as string;
      world.actedOn.set(card.key, world.step);
      win.expect.set(commandId, expectMove(win, from, card.key));
      const closed = closer(world, win, card.key, thread);
      if (world.rpcs.some((rpc) => rpc.base === commandId)) closed.sentClosed = true;
      win.closedBy.set(commandId, closed);
      world.leaves.set(commandId, {
        window: win.index,
        author: win.author,
        key: card.key,
        thread,
        action: event.type,
        isReply: card.kind === "reply",
        hasOpenItem: card.openItems.length > 0,
        pressedAt: world.clock,
        ...(blind ? { blind: true } : {}),
      });
      if (event.type === "snooze") win.snoozedHere.add(thread);
    });
  if (!win.machine.view.ended) {
    closing(`${w} snoozes`, { type: "snooze", until: SNOOZED_UNTIL });
    closing(`${w} snoozes briefly`, { type: "snooze", until: iso(world.clock + 60_000) });
  }
  if (card.kind === "reply" || card.kind === "openItem") closing(`${w} done`, { type: "done" });
  if (card.kind === "reply") closing(`${w} keeps`, { type: "keep" });
  if (win.machine.undo?.revert != null)
    add(`${w} undoes`, (world) => {
      const item = win.machine.undo?.itemKey;
      if (item != null) {
        reopen(win, item);
        world.undoneAt.set(`${win.index}:${item}`, world.clock);
      }
      win.nav += 1;
      const queuedBefore = new Set(entriesOf(win).map((entry) => entry.commandId as string));
      dispatch(world, win, { type: "undo" });
      for (const entry of entriesOf(win))
        if (entry.kind === "reopen" && !queuedBefore.has(entry.commandId))
          world.undos.set(entry.commandId, {
            window: win.index,
            author: win.author,
            thread: entry.threadId,
          });
    });
  for (const entry of entriesOf(win))
    if (zenCanTakeBack(win.machine, entry))
      add(`${w} takes back ${entry.commandId}`, (world) => {
        // What it closed waits again, unless another of the user's actions still closes it.
        const closed = win.closedBy.get(entry.commandId);
        const expected = win.expect.get(entry.commandId);
        win.closedBy.delete(entry.commandId);
        win.expect.delete(entry.commandId);
        dispatch(world, win, { type: "take-back", id: entry.id });
        // A device that cannot store the change keeps the entry, and what it closes stays closed.
        if (!entriesOf(win).some((kept) => kept.commandId === entry.commandId)) return;
        if (closed !== undefined) win.closedBy.set(entry.commandId, closed);
        if (expected !== undefined) win.expect.set(entry.commandId, expected);
      });
}

/** Every step that applies now, by who takes it, so each kind of actor gets its turns. */
function steps(world: World): Record<Group, Step[]> {
  const out: Record<Group, Step[]> = {
    server: [],
    hear: [],
    network: [],
    device: [],
    user0: [],
    user1: [],
  };
  let group: Group = "server";
  // A renderer reads a stale copy of storage only for a moment: never after a user acts or time
  // passes.
  const add = (name: string, run: (world: World, n: number) => void) =>
    out[group].push([
      name,
      group === "user0" || group === "user1"
        ? (w, n) => {
            w.adopted.length = 0;
            run(w, n);
          }
        : run,
    ]);

  // The server, the agents and other devices.
  if (world.requests.length < MAX_REQUESTS)
    add("new request", (w, n) => {
      const thread = w.threadIds[n % w.threadIds.length]!;
      touch(w, thread);
      w.requests.push({
        id: `r${w.requests.length + 1}`,
        thread,
        kind: Math.floor(n / 3) % 3 === 0 ? "approval" : "question",
        questions: Math.floor(n / 9) % 4 === 0 ? 2 : 1,
        freeText: Math.floor(n / 36) % 2 === 0,
        capability: (["live", "live", "live", "message", "not_resumable"] as const)[
          Math.floor(n / 72) % 5
        ]!,
        createdMs: w.clock,
        status: "pending",
        by: null,
      });
    });
  for (const found of world.requests.filter((candidate) => candidate.status === "pending")) {
    add(`${found.id} answered elsewhere`, (w) => {
      found.status = "resolved";
      found.by = "elsewhere";
      touch(w, found.thread);
    });
    add(`${found.id} cancelled`, (w) => {
      found.status = "cancelled";
      touch(w, found.thread);
    });
    add(`${found.id} expired`, (w) => {
      found.status = "expired";
      touch(w, found.thread);
    });
    for (const win of world.windows)
      if (win.accepted.has(found.id))
        add(`${found.id} takes the answer it accepted`, (w) => {
          found.status = "resolved";
          // The answer is its author's, whichever window carried it.
          const given = [...w.applied]
            .map((commandId) => w.given.get(commandId))
            .find((candidate) => candidate?.requestId === found.id);
          found.by = given?.author ?? win.author;
          touch(w, found.thread);
        });
  }
  for (const thread of world.threadIds) {
    const th = world.threads.get(thread)!;
    add(`a reply arrives on ${thread}`, (w) => {
      touch(w, thread);
      th.runMs = w.clock;
    });
    if (th.openItemId === null && !th.deleted)
      add(`an open item arrives on ${thread}`, (w) => {
        touch(w, thread);
        th.openItemId = `oi-${w.nextId++}`;
        th.openItemClosed = false;
        th.openItemCreatedMs = w.clock;
      });
    add(th.subagent ? `subagent on ${thread} done` : `subagent asks on ${thread}`, (w) => {
      th.subagent = !th.subagent;
      touch(w, thread);
    });
    add(`guest writes on ${thread}`, (w) => {
      th.guests += 1;
      touch(w, thread);
    });
    if (!th.archived && !th.deleted)
      add(`${thread} archived`, (w) => {
        th.archived = true;
        touch(w, thread);
      });
    if (th.archived && !th.deleted)
      add(`${thread} unarchived`, (w) => {
        th.archived = false;
        touch(w, thread);
      });
    if (!th.deleted)
      add(`${thread} deleted`, (w) => {
        th.deleted = true;
        touch(w, thread);
      });
    if (!th.queuedRun && !th.archived && !th.deleted)
      add(`a run queues on ${thread}`, (w) => {
        th.queuedRun = true;
        touch(w, thread);
      });
    if (th.queuedRun)
      add(`run clears on ${thread}`, (w) => {
        th.queuedRun = false;
        touch(w, thread);
      });
    for (const win of world.windows)
      if (th.snoozedAtMs !== null && win.snoozedHere.has(thread))
        add(`w${win.index} undoes the snooze of ${thread}`, (w) => {
          th.snoozedAtMs = null;
          touch(w, thread);
          win.snoozedHere.delete(thread);
          // The thread is back for every window, so a press in any of them leaves it anew.
          for (const leave of w.leaves.values())
            if (leave.thread === thread) w.undoneAt.set(`${leave.window}:${leave.key}`, w.clock);
          // The thread's items wait again, and the user brought them back: nothing moves them on.
          for (const [commandId, closed] of win.closedBy)
            if (closed.thread === thread) win.closedBy.delete(commandId);
          win.nav += 1;
          const before = win.machine.currentKey;
          const shown = win.machine.view.current;
          dispatch(w, win, {
            type: "thread-undone",
            thread: { environmentId: ENV, threadId: thread } as never,
          });
          // An empty view takes up what came back, as does one left on an item no longer listed.
          if (
            win.machine.currentKey !== before &&
            shown !== null &&
            heardQueue(w, win).some((item) => item.key === shown.key)
          )
            violate(w, "moves", `w${win.index} moved on undoing a snooze`);
        });
  }

  // What each window hears.
  group = "hear";
  for (const win of world.windows) {
    for (const thread of world.threadIds)
      if (
        win.shells.get(thread) !== JSON.stringify(shellOf(world, thread)) ||
        win.openItems.get(thread) !== JSON.stringify(openItemOf(world, thread))
      )
        add(`w${win.index} hears ${thread}`, (w) => hearShell(w, win, thread));
    const thread = win.machine.card.thread?.threadId;
    if (
      thread !== undefined &&
      (win.detail === null ||
        win.detail.card !== win.machine.card.key ||
        win.machine.card.pending === null ||
        win.detail.pending.join() !== detailOf(world, thread).join())
    )
      add(`w${win.index} hears detail ${thread}`, (w) => hearDetail(w, win, thread));
    if (win.heardStorage !== world.storageVersion)
      add(`w${win.index} hears storage`, (w) => {
        if (w.storeOpenFails) {
          dispatch(w, win, { type: "store-read-failed" });
          return;
        }
        win.heardStorage = w.storageVersion;
        dispatch(w, win, {
          type: "stored",
          write: null,
          entries: snapshot(w),
          gone: w.gone,
          receipts: w.receipts,
        });
        for (const entry of stored(w))
          for (const [commandId, given] of w.given)
            if (
              entry.kind === "answer" &&
              entry.queuedBy !== win.machine.windowId &&
              given.author === win.author &&
              given.requestId === entry.requestId &&
              commandId !== entry.commandId
            )
              win.sawReplaced.add(commandId);
      });
  }

  // The network.
  group = "network";
  for (const rpc of world.rpcs) {
    const id = rpc.commandId;
    if (rpc.orphan === true && rpc.taken !== null) {
      add(`${id} ends unheard`, (w) => void w.rpcs.splice(w.rpcs.indexOf(rpc), 1));
      continue;
    }
    if (rpc.taken === null) {
      add(`server takes ${id}`, (w) => take(w, rpc, false));
      if (rpc.step.kind === "respond")
        add(`server accepts ${id}, the request stays`, (w) => take(w, rpc, true));
      // The agent turns an answer down while its request waits on, as a provider error does, or
      // the server any other command.
      if (!world.applied.has(id))
        add(`server refuses ${id}`, (w) => {
          rpc.taken = "refused";
          w.refusedBases.add(rpc.base);
          if ("commandId" in rpc.step) w.refused.add(id);
        });
      if (rpc.orphan === true)
        add(`${id} never arrives`, (w) => {
          w.rpcs.splice(w.rpcs.indexOf(rpc), 1);
          w.dropped.push(rpc);
        });
    } else
      add(`reply ${id}`, (w) => {
        w.rpcs.splice(w.rpcs.indexOf(rpc), 1);
        settle(w, rpc, rpc.taken!);
      });
    // dispatchConfirmed gives up after 60 s, whether or not the host took the command.
    if (
      rpc.orphan !== true &&
      (rpc.step.kind === "respond" || rpc.step.kind === "decide" || rpc.step.kind === "message")
    )
      add(`${id} is not confirmed in time`, (w) => {
        rpc.orphan = true;
        settleRpc(w, rpc, "unconfirmed");
      });
  }
  for (const win of world.windows)
    if (world.rpcs.some((rpc) => rpc.window === win.index && rpc.orphan !== true))
      add(`w${win.index} socket drops`, (w) => {
        for (const rpc of w.rpcs.filter(
          (candidate) => candidate.window === win.index && candidate.orphan !== true,
        )) {
          // One the server did not take yet may still arrive after the cut, unheard.
          if (rpc.taken === null) rpc.orphan = true;
          else w.rpcs.splice(w.rpcs.indexOf(rpc), 1);
          settleRpc(w, rpc, "unknown");
        }
      });
  add(world.online ? "offline" : "online", (w) => {
    w.online = !w.online;
    // A window that connects again loads its server's config again.
    if (w.online) for (const win of w.windows) win.config = false;
    connect(w);
  });
  for (const win of world.windows)
    if (world.online && !win.config)
      add(`w${win.index} loads its config`, (w) => {
        win.config = true;
        connectWindow(w, win);
      });

  // The device and its windows.
  group = "device";
  add("time passes", (w) => {
    w.adopted.length = 0;
    pass(w, QUIET_MS);
  });
  // Less than a step's bound, so one window can look while another's step is still out.
  add("a moment passes", (w) => {
    w.adopted.length = 0;
    pass(w, MOMENT_MS);
  });
  add(world.storageFull ? "storage recovers" : "storage full", (w) => {
    w.storageFull = !w.storageFull;
  });
  add(world.storeOpenFails ? "store open recovers" : "store open fails", (w) => {
    w.storeOpenFails = !w.storeOpenFails;
  });
  for (const win of world.windows) {
    add(`w${win.index} reloads`, (w, n) => reload(w, win.index, n % 2 === 1));
    add(`w${win.index} duplicated`, (w) => duplicateTab(w, win.index));
    // Browsers keep no page in the back-forward cache in the middle of an IndexedDB transaction.
    if (!world.txns.some((txn) => txn.author === win.author))
      add(`w${win.index} goes back and forward`, (w, n) => backForward(w, win.index, n));
    if (world.handOffs.length > 0)
      add(`w${win.index} takes what closed pages handed on`, (w) => adoptHandOffs(w, win));
    if (world.adopted.length > 0)
      add(`w${win.index} takes a stale copy of a hand-off`, (w, n) =>
        dispatch(w, win, { type: "adopt", ops: w.adopted[n % w.adopted.length]! }),
      );
    add(win.slow ? `w${win.index}'s store keeps up` : `w${win.index}'s store falls behind`, (w) => {
      win.slow = !win.slow;
      settleStore(w, win);
    });
    if (
      world.txns.some((txn) => txn.author === win.author) &&
      !world.storageFull &&
      !world.storeOpenFails
    )
      add(`w${win.index}'s store commits a change after its bound`, (w) => {
        commit(w, win, true);
      });
    if (world.txns.some((txn) => txn.author === win.author))
      add(`w${win.index}'s store runs a change`, (w) => {
        const before = win.machine.currentKey;
        commit(w, win);
        heardLanding(w, win, before);
      });
  }

  // The user in each window.
  group = "user0";
  userSteps(world, world.windows[0], add);
  group = "user1";
  userSteps(world, world.windows[1], add);
  return out;
}

const hides = (win: Win, requestId: string) => zenAnswerHides(win.machine.answers[mark(requestId)]);

/** An answer given here that the other window's answer replaced before this window heard it. */
const unseenReplacement = (world: World, win: Win, requestId: string) =>
  [...world.given].some(
    ([commandId, given]) =>
      given.author === win.author &&
      given.requestId === requestId &&
      given.end === "replaced" &&
      !win.sawReplaced.has(commandId),
  );

/** A Done, Keep or Remind lands, waits on the device to go out, or its card says it did not. */
function endLeaves(world: World) {
  const number = (commandId: string) => Number(commandId.slice(1));
  for (const [commandId, leave] of world.leaves) {
    // A failure shows on the item's card in every window that reads the store, or, while the
    // device cannot store it, in the window that holds it; a window that read the store before
    // still holds it as waiting.
    const refused = (entry: ZenOutboxEntry) =>
      entry.commandId === commandId && entry.settled?.outcome === "refused";
    const shown =
      stored(world).some(refused) || world.windows.some((win) => entriesOf(win).some(refused));
    if (shown) world.leavesShownFailed.add(commandId);
    // A window's own unstored changes count as its view shows them, a settle included.
    const held =
      leaveLanded(world, commandId) ||
      world.rpcs.some((rpc) => rpc.base === commandId && rpc.orphan !== true) ||
      [...stored(world), ...handedOn(world)].some(
        (entry) => entry.commandId === commandId && entry.settled === undefined,
      ) ||
      world.windows.some((win) =>
        entriesOf(win).some(
          (entry) => entry.commandId === commandId && entry.settled === undefined,
        ),
      );
    if (held) continue;
    if (lostWithClosedPage(world, commandId)) {
      world.leaves.delete(commandId);
      continue;
    }
    // A later Done, Keep or Remind on the item, from any window, takes the failure's place.
    const again = [...world.leaves].some(
      ([other, later]) => later.key === leave.key && number(other) > number(commandId),
    );
    // Once shown, the mark goes when its item left the list and every window had time to read it.
    if (!shown && !again && !world.leavesShownFailed.has(commandId))
      violate(
        world,
        "once",
        `${commandId}, ${leave.action} on ${leave.key}, was lost without a word`,
      );
    // Only the server refuses for good; a window that never sent it has nothing to refuse.
    if (
      shown &&
      !world.refusedBases.has(commandId) &&
      !world.refused.has(`${commandId}:notes`) &&
      !world.refused.has(commandId) &&
      !world.refused.has(`${commandId}:visit`)
    )
      violate(
        world,
        "once",
        `${commandId}, ${leave.action} on ${leave.key}, shows as failed though the server never refused it`,
      );
    if (!shown) world.leaves.delete(commandId);
  }
}

/**
 * Given while the device could store neither the change nor, as its page closed, the hand-off,
 * it went with its page: nothing of the page runs after that to say so.
 */
function lostWithClosedPage(world: World, commandId: string) {
  return !world.storedEver.has(commandId) && world.handOffFailed.has(commandId);
}

/** Every undo lands, waits to go out, or says it failed. */
function endUndos(world: World) {
  for (const [commandId, undo] of world.undos) {
    const held =
      world.rpcs.some((rpc) => rpc.base === commandId && rpc.orphan !== true) ||
      [...stored(world), ...pendingEntries(world)].some(
        (entry) => entry.commandId === commandId && entry.settled === undefined,
      ) ||
      world.windows.some((win) => entriesOf(win).some((entry) => entry.commandId === commandId));
    if (held) continue;
    if (lostWithClosedPage(world, commandId)) {
      world.undos.delete(commandId);
      continue;
    }
    const landed = world.landedSteps.get(commandId);
    const failed = world.told.get(commandId) === "unsent";
    if (landed === undefined && !failed)
      violate(world, "once", `the undo ${commandId} on ${undo.thread} was lost without a word`);
    world.undos.delete(commandId);
  }
}

/** Pinned notes whose pins came back to a page, which the pin rules follow from there. */
function pinsBack(world: World, text: string | null) {
  const pins = text?.match(/<p\d+>/g) ?? [];
  if (text === null || !text.startsWith("Notes pinned") || pins.length === 0) return false;
  const held = new Set(
    world.windows.flatMap((win) =>
      Object.values(win.machine.pins).flatMap((set) => set.pins.map((pin) => label(pin.id))),
    ),
  );
  const said = [...world.composer, ...world.messages.map((message) => message.text)];
  return pins.every((pin) => held.has(pin) || said.some((text) => text.includes(pin)));
}

/** How each answer or message given offline ended, once nothing holds it any more. */
function endGiven(world: World) {
  // Nothing given is lost: it is delivered, kept, refused with word, or a later answer to its
  // request from this device took its place.
  // Held where it can still go out: in storage, in the window that queued it, or on its way. A
  // copy another window has not heard is gone already.
  const stores = new Set(
    [...stored(world), ...pendingEntries(world)].map((entry) => entry.commandId as string),
  );
  const sending = new Set(world.rpcs.map((rpc) => rpc.base));
  // A take-back still on its way to the store ends the entry once it lands.
  const takingBack = new Set(
    [
      ...world.windows.flatMap((win) => win.machine.outbox.writes.flatMap((write) => write.ops)),
      ...world.handOffs.flat(),
    ].flatMap((op) => (op.op === "take-back" ? [op.commandId] : [])),
  );
  const holds = (commandId: string, author: Author) =>
    stores.has(commandId) ||
    sending.has(commandId) ||
    takingBack.has(commandId) ||
    entriesOf(windowOf(world, author) ?? world.windows[0]).some(
      (entry) => entry.commandId === commandId,
    );
  const held = {
    has: (commandId: string) => holds(commandId, world.given.get(commandId)?.author ?? "w0"),
  };
  const number = (commandId: string) => Number(commandId.slice(1));
  for (const [commandId, given] of world.given) {
    if (!given.offline || given.end !== null || held.has(commandId) || world.applied.has(commandId))
      continue;
    if (lostWithClosedPage(world, commandId)) {
      given.end = "lost";
      continue;
    }
    if (
      given.requestId !== null &&
      [...world.given].some(
        ([later, other]) =>
          other.offline &&
          other.requestId === given.requestId &&
          number(later) > number(commandId) &&
          (held.has(later) ||
            world.applied.has(later) ||
            other.end === "taken back" ||
            other.end === "replaced" ||
            other.end === "lost" ||
            lostWithClosedPage(world, later)),
      )
    )
      given.end = "replaced";
    else if (
      world.refused.has(commandId) ||
      world.told.get(commandId) === "unsent" ||
      world.windows.some((win) => win.toasts.includes("unsent"))
    )
      given.end = "refused";
    else if (
      world.told.get(commandId) === "lost" ||
      world.windows.some((win) => win.toasts.includes("lost"))
    )
      given.end = "lost";
    else if (pinsBack(world, given.text)) given.end = "returned";
    else {
      violate(world, "once", `${commandId} for ${given.requestId ?? "a reply"} was lost`);
      continue;
    }
    // Pinned notes may reach the message box together with others pinned since, or come back to
    // their page, where the pin rules follow them.
    // A refusal whose end the closing page could neither store nor hand on dies with that page.
    if (
      (given.end === "refused" || given.end === "lost") &&
      given.text !== null &&
      !world.settleHandOffFailed.has(commandId) &&
      ![...world.composer, ...world.messages.map((message) => message.text)].some((held) =>
        held.includes(given.text!),
      ) &&
      !pinsBack(world, given.text)
    )
      violate(world, "once", `${commandId}'s text was lost`);
  }
  for (const entry of stored(world)) {
    if (
      entry.settled?.outcome !== "refused" ||
      (entry.kind !== "answer" && entry.kind !== "message") ||
      entry.text === undefined
    )
      continue;
    const settling =
      world.windows.some((win) =>
        win.machine.outbox.writes.some((write) =>
          write.ops.some((op) => op.op === "settle" && op.commandId === entry.commandId),
        ),
      ) ||
      world.handOffs.some((ops) =>
        ops.some((op) => op.op === "settle" && op.commandId === entry.commandId),
      );
    if (
      settling ||
      lostWithClosedPage(world, entry.commandId) ||
      world.settleHandOffFailed.has(entry.commandId)
    )
      continue;
    if (
      ![...world.composer, ...world.messages.map((message) => message.text)].some((held) =>
        held.includes(entry.text!),
      ) &&
      !pinsBack(world, entry.text)
    )
      violate(world, "once", `${entry.commandId}'s text was not moved to the message box`);
  }
}

/** The rules that hold after every step, for each window. */
function check(world: World) {
  trackGiven(world);
  endGiven(world);
  endLeaves(world);
  endUndos(world);
  checkRefusals(world);
  for (const win of world.windows) {
    const w = `w${win.index}`;
    const card = win.machine.view.current;
    // A card shows each request it showed; the card changing starts over.
    if ((card?.key ?? null) !== win.cardKey) {
      win.cardKey = card?.key ?? null;
      win.seenOnCard.clear();
    }
    for (const section of liveSections(win)) win.seenOnCard.add(section.requestId);

    // A broken store that never loaded must still send entries this window holds when ready.
    if (
      win.machine.outbox.storeFailed &&
      !win.machine.outbox.loaded &&
      world.online &&
      win.config &&
      !win.alarms.some((at) => at <= world.clock)
    )
      for (const entry of entriesOf(win)) {
        if (
          entry.settled !== undefined ||
          entry.queuedBy !== win.machine.windowId ||
          // A hand-off another page may hold too waits for the store.
          win.machine.outbox.adopted[entry.id] === entry.commandId ||
          win.machine.outbox.handedOn.some((op) => op.entry.commandId === entry.commandId) ||
          win.machine.outbox.stored[entry.id] !== undefined ||
          win.machine.outbox.sending[entry.id] !== undefined ||
          win.machine.outbox.writes.some(
            (write) =>
              (!write.failed || write.hadUncertain === true) &&
              write.ops.some((op) => op.op === "queue" && op.entry.id === entry.id),
          ) ||
          zenOutboxWaits(win.machine.outbox.entries, entry) ||
          zenOutboxHeldUntil(entry, world.clock, win.machine.windowId) !== null ||
          zenOutboxBackoffUntil(entry, world.clock) !== null ||
          zenOutboxNextStep(entry, entry.landed ?? []) === null
        )
          continue;
        violate(world, "once", `${w} never sent ${entry.commandId} while its store could not open`);
      }

    // A request still waiting is reachable in Zen, unless an answer from here is on its way, or
    // the user closed its card and the server has not been heard to change it since.
    const answering = (requestId: string) =>
      win.accepted.has(requestId) ||
      world.rpcs.some(
        (rpc) =>
          answerOf(rpc.step) === requestId &&
          (rpc.window === win.index || world.given.get(rpc.base)?.author === win.author),
      ) ||
      // Tried once and kept to try again: still on its way.
      stored(world).some(
        (entry) =>
          entry.kind === "answer" &&
          entry.requestId === requestId &&
          entry.queuedBy === win.machine.windowId &&
          entry.attemptedAt !== undefined &&
          entry.settled === undefined,
      ) ||
      // On its way as far as the store this window last read says; it learns more on its next read.
      (win.heardStorage !== world.storageVersion &&
        entriesOf(win).some(
          (entry) =>
            entry.kind === "answer" &&
            entry.requestId === requestId &&
            entry.queuedBy === win.machine.windowId &&
            entry.settled === undefined,
        ));
    for (const item of heardQueue(world, win)) {
      if (item.kind !== "question" && item.kind !== "approval") continue;
      const thread = item.thread.threadId;
      const waiting = pendingOf(world, thread).filter((found) => !answering(found.id));
      if (waiting.length === 0) continue;
      if (
        [...win.closedBy.values()].some(
          (closed) => closed.key === item.key && closed.heard === (win.heardAt.get(thread) ?? 0),
        )
      )
        continue;
      if (
        world.rpcs.some(
          (rpc) =>
            rpc.window === win.index &&
            win.closedBy.has(rpc.base) &&
            threadOfStep(rpc.step) === thread,
        )
      )
        continue;
      if (!viewKeys(win).includes(item.key) && card?.key !== item.key)
        violate(
          world,
          "reachable",
          `${w}: ${waiting.map((found) => found.id).join()} waits, out of Zen`,
        );
      if (
        card?.thread.threadId !== thread ||
        win.detail === null ||
        win.machine.card.pending === null
      )
        continue;
      for (const found of waiting)
        if (
          win.detail.pending.includes(found.id) &&
          !liveSections(win).some((section) => section.requestId === found.id)
        )
          violate(world, "reachable", `${w}: ${found.id} waits, but its card does not show it`);
    }

    // Answered elsewhere only for a request answered somewhere else; a request the card showed
    // that ended without an answer from here says how.
    const shown = zenCardView(win.machine).sections;
    // An outcome stays unknown here until the store says the command was not counted; one
    // handed on to another page stays unknown only once that page lost it unstored.
    const unknownOf = (id: string) =>
      [...(win.unknown.get(id) ?? [])].filter(
        (commandId) =>
          world.gone[`refused:${commandId}`] === undefined &&
          !world.refused.has(commandId) &&
          (!world.givenUp.has(commandId) || lostWithClosedPage(world, commandId)),
      );
    for (const section of shown) {
      if (section.ended === null || section.ended === "gone") continue;
      const was = truth(world, section.requestId, win.author);
      // Only a window that cannot tell says it cannot, and such a window never guesses.
      if (section.ended === "unknown") {
        if (was !== "here" && was !== "elsewhere")
          violate(
            world,
            "elsewhere",
            `${w}: ${section.requestId} shows unknown, but it was ${was}`,
          );
        continue;
      }
      // Only an answer this window gave marks its card.
      if (
        section.ended === "elsewhere" &&
        unknownOf(section.requestId).some(
          (commandId) => world.given.get(commandId)?.author === win.author,
        )
      )
        violate(
          world,
          "elsewhere",
          `${w}: ${section.requestId} shows elsewhere, though an answer from here may have taken it`,
        );
      if (section.ended !== was)
        violate(
          world,
          "elsewhere",
          `${w}: ${section.requestId} shows ${section.ended}, but it was ${was}`,
        );
    }
    // A card that left the list says how its own request ended in its banner.
    const banner =
      card !== null && win.machine.view.ended
        ? zenCardEnd(
            shown,
            card.requestId === null ? undefined : win.machine.card.outcomes.get(card.requestId),
          )
        : null;
    if (
      card !== null &&
      win.detail?.card === win.machine.card.key &&
      win.machine.card.pending !== null
    )
      for (const id of win.seenOnCard) {
        const was = truth(world, id, win.author);
        if (was === "waiting" || was === "here" || win.detail.pending.includes(id)) continue;
        if (id === card.requestId && banner === was) continue;
        // The other window's answer took the place of one given here while this one did not look.
        if (was === "elsewhere" && unseenReplacement(world, win, id)) continue;
        // An answer waiting in the outbox may yet be the one that took it, whichever window sends it,
        // as may one this window took back while the store has not run that yet.
        if (
          was === "elsewhere" &&
          (entriesOf(win).some(
            (entry) =>
              entry.kind === "answer" && entry.requestId === id && entry.settled === undefined,
          ) ||
            win.machine.outbox.writes.some((write) =>
              write.ops.some(
                (op) =>
                  (op.op === "take-back" && op.id === zenOutboxAnswerId(ENV, id)) ||
                  // A queueing whose commit is unknown may have reached the store and gone out.
                  (op.op === "queue" &&
                    op.entry.id === zenOutboxAnswerId(ENV, id) &&
                    (!write.failed || write.hadUncertain === true)),
              ),
            ))
        )
          continue;
        // An answer from here still on its way may yet be the one that took it.
        if (
          world.rpcs.some(
            (rpc) =>
              answerOf(rpc.step) === id &&
              (rpc.window === win.index || world.given.get(rpc.base)?.author === win.author),
          )
        )
          continue;
        if (!shown.some((section) => section.requestId === id && section.ended !== null))
          violate(world, "elsewhere", `${w}: ${id} was ${was}, and nothing on its card says so`);
      }
    if (win.machine.view.ended && card !== null && win.machine.card.pending !== null) {
      const ended = shown.filter(
        (section) =>
          section.ended !== null && section.ended !== "gone" && section.ended !== "unknown",
      );
      for (const section of ended)
        if (truth(world, section.requestId, win.author) === "here")
          violate(
            world,
            "elsewhere",
            `${w}: ${card.key} shows ${section.ended}, but ${section.requestId} was answered here`,
          );
    }
  }

  for (const win of world.windows) win.toasts.length = 0;
}

/** Each window's state after a step, for ZEN_MODEL_TRACE. */
function traceOf(world: World) {
  const windows = world.windows.map((win) => {
    const thread = win.machine.card.thread?.threadId ?? "";
    const sections = win.machine.card.sections.map(
      (section) => `${section.requestId}${section.ended === null ? "" : `:${section.ended}`}`,
    );
    const answers = Object.entries(win.machine.answers).map(
      ([key, answer]) =>
        `${key.split(":").pop()}=${Object.entries(answer.commands).map((pair) => pair.join(":"))}`,
    );
    const entries = entriesOf(win).map(
      (entry) =>
        `${entry.commandId}${entry.settled === undefined ? "" : `:${entry.settled.outcome}`}${entry.claim === undefined ? "" : `@${entry.claim.by}`}${entry.retryAt === undefined ? "" : `+${Date.parse(entry.retryAt) - world.clock}`}`,
    );
    return `${win.machine.currentKey} view=${win.machine.view.current?.key ?? null} [${sections}] chosen=${win.machine.chosen[`${ENV}:${thread}`] ?? "-"} answers={${answers}} outbox=${entries} closing=${Object.keys(win.machine.closing)} leaving=${Object.keys(win.machine.leaving)} failed=${entriesOf(
      win,
    )
      .filter((entry) => entry.settled?.outcome === "refused")
      .map(
        (entry) => entry.itemKey,
      )} sending=${Object.keys(win.machine.outbox.sending)} writes=${win.machine.outbox.writes.map((write) => `${write.ops.map((op) => op.op)}${write.failed ? "!" : ""}`).join("|")} clock=${world.clock} pins=${Object.entries(win.machine.pins).map(([key, set]) => `${key}:${set.pins.map((pin) => pin.id)}`)}`;
  });
  const rpcs = world.rpcs.map(
    (rpc) => `w${rpc.window}:${rpc.step.kind}:${rpc.commandId}:${rpc.taken ?? "-"}`,
  );
  return `\n    w0: ${windows[0]}\n    w1: ${windows[1]}\n    rpcs: ${rpcs}`;
}

/** Brings every window up to date: online, every send answered, everything heard. */
function quiesce(world: World) {
  world.storageFull = false;
  world.storeOpenFails = false;
  world.online = true;
  for (const win of world.windows) {
    win.config = true;
    win.slow = false;
  }
  connect(world);
  for (const win of world.windows) settleStore(world, win);
  for (let round = 0; round < 400; round++) {
    // The next page to open takes what closed pages handed on.
    if (world.handOffs.length > 0) {
      adoptHandOffs(world, world.windows[0]);
      continue;
    }
    const all = steps(world);
    const pick =
      all.hear[0] ??
      all.network.find(
        ([name]) =>
          name.startsWith("reply") ||
          name.endsWith("ends unheard") ||
          (name.startsWith("server takes") && !name.includes("stays")),
      ) ??
      null;
    if (pick !== null) {
      pick[1](world, 0);
      trackGiven(world);
      watchRefusals(world);
      if (env.ZEN_MODEL_TRACE !== undefined)
        world.settles.push(`\n  settles: ${pick[0]} ${traceOf(world)}`);
      continue;
    }
    // Something still waits to go: a claim of a window that is gone, a wait after a cut send, or a
    // change the device refused, which goes again after its wait.
    if (
      world.windows.some(
        (win) =>
          Object.keys(win.machine.outbox.sending).length > 0 ||
          win.machine.outbox.writes.some((write) => write.failed) ||
          entriesOf(win).some((entry) => entry.settled === undefined),
      ) ||
      stored(world).some((entry) => entry.settled === undefined)
    ) {
      pass(world, QUIET_MS);
      continue;
    }
    return;
  }
}

/** Every pin went out with what it was made for, sits in a message box, or is shown where the user finds it. */
function checkPins(world: World) {
  for (const [id, pin] of world.pins) {
    if (world.removedPins.has(id)) continue;
    const holders = world.windows.filter((win) =>
      Object.values(win.machine.pins).some((set) => set.pins.some((held) => held.id === id)),
    );
    if (holders.length > 1) violate(world, "pins", `pin ${id} is held in both windows at once`);
    if (world.messages.some((message) => message.text.includes(label(id)))) continue;
    if (world.composer.some((text) => text.includes(label(id)))) continue;
    // Notes of a Done or Keep still waiting to go out, which carry the pin or give it back; a
    // refused one's mark holds them no longer.
    const waiting = [
      ...stored(world),
      ...pendingEntries(world),
      ...world.windows.flatMap((other) => entriesOf(other)),
    ];
    if (
      waiting.some(
        (entry) =>
          entry.kind === "read" &&
          entry.settled === undefined &&
          entry.notes?.text.includes(label(id)) === true,
      )
    )
      continue;
    // A pin only a page's memory held went with that page when the device could not keep it.
    if (world.pinsLostWithPage.has(id)) continue;
    // A take-back handed on gives its pins to the window that stores it, which may be another.
    const holds = (other: Win) =>
      Object.values(other.machine.pins).some((set) => set.pins.some((held) => held.id === id));
    const win =
      [world.windows[pin.window], ...world.windows].find(holds) ?? world.windows[pin.window];
    const kept = Object.entries(win.machine.pins).find(([, set]) =>
      set.pins.some((candidate) => candidate.id === id),
    );
    if (kept === undefined) {
      violate(world, "pins", `pin ${id} for ${pin.meant ?? "the reply"} was lost`);
      continue;
    }
    const [key, set] = kept;
    const thread = set.thread.threadId;
    const cardListed =
      viewKeys(win).some(
        (itemKey) => itemKey.endsWith(`:${thread}`) && itemKey.startsWith("request:"),
      ) || win.machine.view.current?.thread.threadId === thread;
    const th = world.threads.get(thread)!;
    const unlisted = th.snoozedAtMs !== null || th.archived || th.deleted;
    const reachable =
      set.requestId === null
        ? viewKeys(win).includes(key) || win.machine.view.current?.key === key || unlisted
        : (request(world, set.requestId).status === "pending" && !hides(win, set.requestId)) ||
          (cardListed && win.machine.view.current?.thread.threadId !== thread) ||
          unlisted;
    if (!reachable)
      violate(
        world,
        "pins",
        `pin ${id} for ${pin.meant ?? "the reply"} is kept where nothing shows it`,
      );
  }
}

/**
 * Runs a sequence: numbers that pick among the steps that apply, or a recorded script of step
 * names, each with the number it ran with after "#" (0 when left out).
 */
function run(
  threadCount: number,
  choices: ReadonlyArray<number> | { readonly script: ReadonlyArray<string> },
  rules: ReadonlySet<Rule>,
  /** The steps a sequence takes from; all of them unless narrowed. */
  only?: (kind: Group, name: string) => boolean,
): {
  readonly names: ReadonlyArray<string>;
  readonly failure: string | null;
  /** The first step of a script that was not offered where the script takes it. */
  readonly missing?: string;
} {
  const world = fresh(threadCount);
  const names: string[] = [];
  const trail: string[] = [];
  // The steps taken, each with the number it ran with, to record a failure as a regression.
  const script: string[] = [];
  for (const win of world.windows)
    dispatch(world, win, { type: "stored", write: null, entries: {}, gone: {} });
  connect(world);
  const fail = () => {
    const only = env.ZEN_MODEL_ONLY === undefined ? null : new RegExp(env.ZEN_MODEL_ONLY);
    const found = world.violations.find(
      (violation) => rules.has(violation.rule) && (only === null || only.test(violation.text)),
    );
    if (found === undefined) return null;
    const trace =
      env.ZEN_MODEL_TRACE === undefined
        ? ""
        : `\n${JSON.stringify(
            world.windows.map((win) => ({
              current: win.machine.currentKey,
              view: win.machine.view.current?.key ?? null,
              kept: win.machine.view.keptShown,
              known: win.machine.card.known.map((section) => [section.requestId, section.ended]),
              shown: win.machine.card.sections.map((section) => section.requestId),
              answers: win.machine.answers,
              entries: entriesOf(win).map((entry) => [
                entry.commandId,
                entry.queuedBy,
                entry.settled,
              ]),
            })),
          )}`;
    return `${trail.join(" → ")}\n  ✗ ${found.text}${trace}${world.settles.join("")}\n  script: ${JSON.stringify(script)}`;
  };
  const picks: ReadonlyArray<number | string> = "script" in choices ? choices.script : choices;
  for (const choice of picks) {
    let name: string;
    let step: Step[1];
    let n: number;
    if (typeof choice === "string") {
      const [wanted, number] = choice.split("#");
      const offered = Object.values(steps(world)).flat();
      const found = offered.find(([candidate]) => candidate === wanted);
      if (found === undefined)
        return {
          names,
          failure: null,
          missing: `the script's step "${wanted}" is not offered after ${names.join(" → ")}; offered: ${offered.map(([candidate]) => candidate).join(", ")}`,
        };
      [name, step] = found;
      n = Number(number ?? 0);
    } else {
      const groups = Object.entries(steps(world))
        .map(([kind, group]) =>
          only === undefined
            ? ([kind, group] as const)
            : ([kind, group.filter(([candidate]) => only(kind as Group, candidate))] as const),
        )
        .filter(([, group]) => group.length > 0);
      const [, group] = groups[choice % groups.length]!;
      const rest = Math.floor(choice / groups.length);
      [name, step] = group[rest % group.length]!;
      n = Math.floor(rest / group.length);
    }
    names.push(name);
    trail.push(name);
    script.push(n === 0 ? name : `${name}#${n}`);
    world.step += 1;
    // A machine that never settles throws from the store; the script replays it.
    try {
      step(world, n);
    } catch (error) {
      throw new Error(`${String(error)}\n  script: ${JSON.stringify(script)}`, { cause: error });
    }
    trackGiven(world);
    if (env.ZEN_MODEL_TRACE !== undefined) trail[trail.length - 1] += ` ${traceOf(world)}`;
    check(world);
    const found = fail();
    if (found !== null) return { names, failure: found };
  }
  names.push("(everything settles)");
  trail.push("(everything settles)");
  try {
    quiesce(world);
  } catch (error) {
    throw new Error(`${String(error)}\n  script: ${JSON.stringify(script)}`, { cause: error });
  }
  if (env.ZEN_MODEL_TRACE !== undefined)
    world.settles.push(
      `\n  settled: ${traceOf(world)}\n    message boxes: ${JSON.stringify(world.composer)}`,
    );
  check(world);
  checkPins(world);
  return { names, failure: fail() };
}

const sequences = fc.tuple(
  fc.integer({ min: 1, max: THREADS.length }),
  fc.array(fc.nat({ max: 1_000_000 }), { minLength: 1, maxLength: 80, size: "max" }),
);
const env = typeof process === "undefined" ? {} : process.env;
// A fixed seed keeps CI repeatable; ZEN_MODEL_SEED=random explores new sequences.
const replay =
  env.ZEN_MODEL_SEED === "random"
    ? {}
    : env.ZEN_MODEL_SEED === undefined
      ? { seed: 20261208 }
      : { seed: Number(env.ZEN_MODEL_SEED), path: env.ZEN_MODEL_PATH ?? "" };
// ZEN_MODEL_NOSHRINK reports the first failing sequence as found, for one that shrinks too slowly.
const shrink = env.ZEN_MODEL_NOSHRINK === undefined ? {} : { endOnFailure: true };

describe.each<[string, Rule]>([
  ["a request still waiting is reachable in Zen", "reachable"],
  ["a request that ended says how, and answered elsewhere only when it was", "elsewhere"],
  ["what is given is delivered once, kept or shown as failed", "once"],
  ["pins reach the agent with the answer they were made for, or stay shown", "pins"],
  ["Zen moves on to the item after the one the user left", "moves"],
  ["keys answer the section the user is in", "picked"],
])("Zen model: %s", (_name, rule) => {
  it("holds for random sequences", () => {
    fc.assert(
      fc.property(sequences, ([threadCount, choices]) => {
        const { failure } = run(threadCount, choices, new Set([rule]));
        if (failure !== null) throw new Error(failure);
      }),
      { numRuns: Number(env.ZEN_MODEL_RUNS ?? 300), ...replay, ...shrink },
    );
  });
});

// One window answering while the network cuts its sends and the server turns them down, retries
// included: rare among everything two windows do, common here.
const ONE_WINDOW = (kind: Group, name: string) =>
  kind === "network" ||
  kind === "device" ||
  (kind === "server" && name === "new request") ||
  (kind === "hear" && name.startsWith("w0 ")) ||
  (kind === "user0" && /^w0 (picks|sends r|approves|number key|chooses)/.test(name));

describe.each<[string, Rule]>([
  ["a request still waiting is reachable in Zen", "reachable"],
  ["a request that ended says how, and answered elsewhere only when it was", "elsewhere"],
  ["what is given is delivered once, kept or shown as failed", "once"],
])("Zen model, one window and its network: %s", (_name, rule) => {
  it("holds for random sequences", () => {
    fc.assert(
      fc.property(sequences, ([threadCount, choices]) => {
        const { failure } = run(threadCount, choices, new Set([rule]), ONE_WINDOW);
        if (failure !== null) throw new Error(failure);
      }),
      { numRuns: Number(env.ZEN_MODEL_RUNS ?? 300), ...replay, ...shrink },
    );
  });
});

/** Sequences the model failed on once, each replayed step by step. */
const REGRESSIONS: ReadonlyArray<{
  readonly name: string;
  readonly rule: Rule;
  readonly threads: number;
  readonly script: ReadonlyArray<string>;
}> = [
  {
    name: "P1: a refusal heard after the sender reloaded",
    rule: "once",
    threads: 1,
    script: [
      "new request#12",
      "w1 hears t1",
      "w1 snoozes",
      "w0 hears t1",
      "w1 reloads",
      "w0 snoozes",
      "w0 next",
      "server refuses c1",
      "c1 ends unheard",
      "new request",
    ],
  },
  {
    name: "P1: the same with notes pinned",
    rule: "once",
    threads: 1,
    script: [
      "storage full",
      "a reply arrives on t1",
      "storage recovers",
      "w0 hears t1",
      "offline",
      "new request#12",
      "w1 hears t1",
      "w0 pins",
      "w0 keeps",
      "w0 reloads",
      "w1 snoozes",
      "w1 reloads",
      "w0 hears storage",
    ],
  },
  {
    name: "P2: a reload forgets the backoff",
    rule: "once",
    threads: 1,
    script: [
      "new request#12",
      "w1 hears t1",
      "w1 snoozes",
      "w1 socket drops",
      "w1 reloads",
      "w1 loads its config",
      "a moment passes",
    ],
  },
  {
    name: "P3: Done in another window drops pinned notes",
    rule: "once",
    threads: 2,
    script: [
      "a reply arrives on t2",
      "w0 hears t2",
      "offline",
      "w0 pins",
      "w0 sends the dock",
      "w1 hears t2",
      "w1 done",
      "w0 hears storage",
    ],
  },
  {
    name: "5: a send refused before the server saw it",
    rule: "once",
    threads: 1,
    script: ["new request", "w1 hears t1", "offline", "w1 snoozes", "online", "new request"],
  },
  {
    name: "6: both windows send one entry",
    rule: "once",
    threads: 1,
    script: ["new request", "w1 hears t1", "w1 snoozes", "time passes"],
  },
  {
    name: "7: an undo that fails says so",
    rule: "once",
    threads: 3,
    script: [
      "a reply arrives on t2",
      "w0 hears t2",
      "w0 reloads",
      "new request#2",
      "w1 hears t2",
      "w1 hears t3",
      "w1 keeps",
      "server takes c1",
      "reply c1",
      "server takes c1:visit",
      "offline",
      "reply c1:visit",
      "w1 undoes",
    ],
  },
  {
    name: "M5: Done marks read as of the press",
    rule: "once",
    threads: 1,
    script: ["a reply arrives on t1", "w1 hears t1", "w1 done"],
  },
  {
    name: "M7: one Done per item",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "new request",
      "w1 hears t1",
      "w0 snoozes",
      "w0 keeps",
      "new request",
    ],
  },
  {
    name: "M9: an unknown outcome keeps the entry",
    rule: "once",
    threads: 1,
    script: [
      "new request#12",
      "storage full",
      "w0 hears t1",
      "w0 snoozes",
      "w0 reloads",
      "w1 reloads",
      "server refuses c1",
      "c1 ends unheard",
    ],
  },
  {
    name: "P1: a refusal after both windows reloaded",
    rule: "once",
    threads: 1,
    script: [
      "new request",
      "w0 hears t1",
      "w1 hears t1",
      "w0 reloads",
      "offline",
      "w1 snoozes",
      "w1 reloads",
      "w1 hears t1",
      "w0 hears t1",
      "online",
      "w0 snoozes",
    ],
  },
  {
    name: "a reload while the store is full",
    rule: "once",
    threads: 1,
    script: ["new request", "storage full", "w0 hears t1", "w0 snoozes", "w0 next", "w0 reloads"],
  },
  {
    name: "a take-back while the store is full",
    rule: "once",
    threads: 1,
    script: [
      "new request#12",
      "w0 hears t1",
      "storage full",
      "w0 hears detail t1",
      "offline",
      "w0 picks B in r1",
      "w0 number key",
    ],
  },
  {
    name: "a refusal while the store is full",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "storage full",
      "w1 hears t1",
      "w1 keeps",
      "server refuses c1",
      "reply c1",
    ],
  },
  {
    name: "a reload before the store ran the change",
    rule: "once",
    threads: 1,
    script: [
      "offline",
      "w0's store falls behind",
      "new request#12",
      "w0 hears t1",
      "new request",
      "w0 hears detail t1",
      "w0 picks A in r1",
      "w0 reloads",
    ],
  },
  {
    name: "a send cut twice while the store recovers",
    rule: "once",
    threads: 3,
    script: [
      "new request#23315",
      "storage full#14702",
      "w1 hears t3#10302",
      "w1 snoozes#41864",
      "a reply arrives on t2#5834",
      "w0 hears t2#25684",
      "w0 snoozes#3666",
      "w0 socket drops#16625",
      "storage recovers#17404",
      "new request",
      "w0 hears t3#6003",
      "w0 socket drops#7022",
    ],
  },
  {
    name: "a change still on its way when an earlier one is refused",
    rule: "once",
    threads: 3,
    script: [
      "new request#23315",
      "w0 hears t3#14775",
      "a reply arrives on t3#3157",
      "offline#89268",
      "w1 hears t3#14037",
      "w1 pins#29095",
      "storage full#17404",
      "online#45887",
      "w1's store falls behind#10553",
      "offline#23409",
      "w1 snoozes#20192",
      "w1 sends the dock#6134",
      "w1's store runs a change#20422",
    ],
  },
  {
    name: "a hand-off taken while the store is full, then closed again",
    rule: "once",
    threads: 2,
    script: [
      "new request",
      "new request#1597",
      "w1 hears t2#37024",
      "w1 hears detail t2#25140",
      "w1's store falls behind#3675",
      "w0 hears t1#44442",
      "offline#5802",
      "w1 picks B in r2#11450",
      "storage full#3147",
      "w1 reloads#11290",
      "w1 hears t2#4043",
      "w1 reloads#18153",
    ],
  },
  {
    name: "a hand-off taken by two windows while the store is full",
    rule: "once",
    threads: 3,
    script: [
      "new request#23315",
      "storage full#14702",
      "w1 hears t3#38377",
      "w1 snoozes#10259",
      "w1 reloads#4014",
      "w0 takes a stale copy of a hand-off#12006",
      "w1 hears t3#18437",
      "new request",
    ],
  },
  {
    name: "a Done that landed while the list was behind",
    rule: "once",
    threads: 1,
    script: [
      "offline#183496",
      "a reply arrives on t1#30040",
      "w0 hears t1#77178",
      "subagent asks on t1#28996",
      "online#98427",
      "w0 done#3639",
      "w0 loads its config#54683",
      "w0 hears t1#7317",
      "server takes c1:visit#37529",
      "reply c1:visit#16747",
      "w0 done#16966",
      "new request",
    ],
  },
  {
    name: "next after a message nobody heard back from",
    rule: "moves",
    threads: 3,
    script: [
      "a reply arrives on t2#18418",
      "offline#202936",
      "w1 hears t3#7064",
      "w1 hears t2#24151",
      "w1 types#2740",
      "online#64710",
      "w1 sends the dock#21410",
      "time passes#25113",
      "w1 next#85",
    ],
  },
  {
    name: "an answer queued before a reload, sent by the new page",
    rule: "elsewhere",
    threads: 2,
    script: [
      "new request#11901",
      "offline#86176",
      "w0 hears t2#8491",
      "w0 hears detail t2#15291",
      "new request",
      "w0 picks A in r1#33580",
      "w0 reloads#4729",
      "new request#136664",
      "new request",
      "w0 hears t2#59121",
      "w0 hears detail t2#40778",
      "online#23186",
      "new request",
      "new request#83783",
      "new request",
      "w0 hears t1",
      "w0 hears t2",
      "w0 hears detail t2",
      "w0 picks A in r1#26853",
      "time passes#1895",
    ],
  },
  {
    name: "a Done that landed after the user went on",
    rule: "once",
    threads: 1,
    script: [
      "offline#183496",
      "a reply arrives on t1#30040",
      "w0 hears t1#77178",
      "subagent asks on t1#28996",
      "online#98427",
      "w0 done#3639",
      "w0 loads its config#54683",
      "w0 hears t1#7317",
      "offline#11288",
      "online#13280",
      "w0 next",
      "server takes c1:visit#32391",
      "w1 loads its config#37527",
      "reply c1:visit#16747",
      "w0 done#16966",
      "new request",
    ],
  },
  {
    name: "a Remind another window sent and the server refused",
    rule: "moves",
    threads: 3,
    script: [
      "a reply arrives on t2#20970",
      "w0 hears t3#17509",
      "w0 hears t2#10991",
      "a reply arrives on t1#13866",
      "w1 hears t2#10895",
      "w1's store falls behind#10690",
      "w0 done#8561",
      "w1 hears t1#16019",
      "w1 snoozes#2643",
      "w1's store runs a change#1617",
      "w1 goes to reply:env:t1:2026-12-08T12:00:02.000Z#7587",
      "server refuses c1:visit#36783",
      "reply c1:visit#9628",
      "server refuses c3#33359",
      "w1 keeps#4488",
    ],
  },
  {
    name: "an answer given offline before a reload",
    rule: "elsewhere",
    threads: 1,
    script: [
      "new request#38721",
      "w0 hears t1#192686",
      "w0 hears detail t1#83553",
      "offline#1",
      "w0 number key#45511",
      "w0 reloads",
      "new request",
    ],
  },
  {
    name: "an undo handed on by a closing page",
    rule: "once",
    threads: 1,
    script: [
      "offline#183496",
      "a reply arrives on t1#30040",
      "w0 hears t1#77178",
      "online#116086",
      "new request",
      "w0 done#3639",
      "w0 loads its config#54683",
      "storage full",
      "w0 hears t1#7317",
      "offline#11288",
      "server takes c1:visit#15178",
      "reply c1:visit#64877",
      "w0 undoes#21912",
      "w0 reloads#902",
    ],
  },
  {
    name: "a Keep handed on, then Remind on the reloaded page",
    rule: "once",
    threads: 2,
    script: [
      "storage full#21683",
      "a reply arrives on t2#18527",
      "w0 hears t2#49061",
      "w0 keeps#29851",
      "w0 next#5171",
      "w0's store falls behind#3695",
      "time passes#23320",
      "w0 reloads#4518",
      "w0 hears t2#24555",
      "w1 hears t2#17756",
      "storage recovers#3877",
      "w0 snoozes#18231",
      "new request",
    ],
  },
  {
    name: "a stale hand-off taken while the store is full",
    rule: "once",
    threads: 1,
    script: [
      "w1's store falls behind#20437",
      "a reply arrives on t1#11781",
      "w1 hears t1#37917",
      "w1 snoozes#25541",
      "w1 reloads#38",
      "w1 hears t1#4211",
      "storage full#6059",
      "w0 takes a stale copy of a hand-off#8931",
    ],
  },
  {
    name: "a claim running out while its window waits",
    rule: "once",
    threads: 1,
    script: [
      "w1's store falls behind#20437",
      "a reply arrives on t1#11781",
      "w1 hears t1#37917",
      "offline#27319",
      "online#171600",
      "w1 snoozes#25541",
      "w0 hears t1#165",
      "w0 loads its config#41722",
      "w0 snoozes#1662",
      "w1 reloads#1684",
      "w1 loads its config#38830",
      "time passes#6123",
    ],
  },
  {
    name: "a claim made before an earlier change was refused",
    rule: "once",
    threads: 3,
    script: [
      "new request",
      "a reply arrives on t2#16550",
      "w0 hears t2#15916",
      "offline#81276",
      "online#110198",
      "w0 keeps#25711",
      "w0 reloads#13131",
      "w0 loads its config#10973",
      "w1's store falls behind#22227",
      "w0's store falls behind#2593",
      "w1 hears t3#27353",
      "w0 socket drops#34953",
      "w0 hears t2#16093",
      "storage full#4662",
      "w1 hears t1#23176",
      "new request",
      "w1 hears t2#12258",
      "w0 hears t3#12110",
      "w1 goes to reply:env:t2:2026-12-08T12:00:02.000Z#30694",
      "w1 keeps#8771",
      "w0's store runs a change#9713",
      "w1's store keeps up#15871",
      "w1's store falls behind#16969",
      "a moment passes#11346",
      "new request",
    ],
  },
  {
    name: "a refused answer offline",
    rule: "reachable",
    threads: 1,
    script: [
      "offline",
      "new request#12",
      "new request#12",
      "new request#12",
      "new request#12",
      "new request#12",
      "new request#12",
      "new request#12",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 picks A in r3",
      "online",
      "w0 loads its config",
      "server refuses c1",
      "w0 socket drops",
      "offline",
    ],
  },
  {
    name: "a pinned snooze",
    rule: "reachable",
    threads: 1,
    script: [
      "new request",
      "w0 hears t1",
      "w0 hears detail t1",
      "r1 answered elsewhere",
      "a reply arrives on t1",
      "w0 hears t1",
      "w0 goes to reply:env:t1:2026-12-08T12:00:03.000Z",
      "new request",
      "w0 hears detail t1",
      "offline",
      "w0 pins",
      "w0 snoozes",
      "w0 hears t1",
    ],
  },
  {
    name: "an undone snooze",
    rule: "moves",
    threads: 1,
    script: [
      "new request",
      "w0 hears t1",
      "r1 cancelled",
      "a reply arrives on t1",
      "w1 hears t1",
      "w1 snoozes",
      "w0 hears t1",
      "server takes c1",
      "w1 undoes the snooze of t1",
      "new request",
    ],
  },
  {
    name: "answers from both windows while the store was full",
    rule: "once",
    threads: 1,
    script: [
      "storage full",
      "new request",
      "w1 hears t1",
      "offline",
      "w0 hears t1",
      "w1 hears detail t1",
      "w0 hears detail t1",
      "storage recovers",
      "new request#12",
      "w0 hears detail t1",
      "w1 hears detail t1",
      "w1 picks A in r2",
      "w0 snoozes",
      "w0 picks A in r2",
      "w1 picks A in r2",
      "new request",
    ],
  },
  {
    name: "pins and answers from both windows",
    rule: "pins",
    threads: 1,
    script: [
      "new request#12",
      "w1 hears t1",
      "storage full",
      "offline",
      "w0 hears t1",
      "storage recovers",
      "w0 hears detail t1",
      "w0 pins",
      "w1 hears detail t1",
      "new request",
      "w0 picks A in r1",
      "w1 picks B in r1",
      "new request",
    ],
  },
  {
    name: "a page closes with an answer it already sent while the device refused to store it",
    rule: "once",
    threads: 1,
    script: [
      "offline#105215",
      "new request#82131",
      "new request#120894",
      "storage full#20536",
      "w0 hears t1#47831",
      "new request#224974",
      "w0 hears detail t1#36462",
      "online#119929",
      "new request#34101",
      "new request#90085",
      "new request#179888",
      "new request#81833",
      "offline#42943",
      "w0 number key#768",
      "online#26015",
      "w0 loads its config#8588",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 reloads#41008",
      "w0 loads its config#58",
      "w0 hears t1",
      "w0 hears detail t1",
      "offline#19489",
      "w0 picks A in r1#5836",
      "time passes#7844",
      "server takes c1",
    ],
  },
  {
    name: "an answer replaced while the device refused to store, with a stale copy in another window",
    rule: "once",
    threads: 1,
    script: [
      "storage full#16363",
      "new request",
      "w0 hears t1#87016",
      "offline#130007",
      "new request#75045",
      "w0 hears detail t1#89319",
      "w0 picks A in r2#17807",
      "w0 hears t1#55544",
      "w0 reloads#14590",
      "new request#80196",
      "w1 takes a stale copy of a hand-off#7601",
      "new request#167422",
      "new request",
      "new request",
      "w0 hears t1#14175",
      "w0 hears detail t1#27499",
      "new request",
      "w0 picks B in r2#14254",
    ],
  },
  {
    name: "a Done with notes refused while the pages reload",
    rule: "once",
    threads: 2,
    script: [
      "offline#70568",
      "a reply arrives on t1#30342",
      "w0 hears t1#20904",
      "w0 pins#2456",
      "online#159209",
      "new request#14918",
      "w0 done#24182",
      "a reply arrives on t2#351",
      "offline#5279",
      "w0 next#10152",
      "w1 hears t1#2724",
      "w1 snoozes#45995",
      "w1's store falls behind#26914",
      "online#125550",
      "w1 next#4956",
      "w1 hears t2#30847",
      "w0's store falls behind#3800",
      "w0 hears t1#1459",
      "w1 loads its config#34776",
      "new request",
      "w0 snoozes#40821",
      "w0 reloads#4489",
      "w0 loads its config#58700",
      "w0 hears t2#5422",
      "a moment passes#1018",
      "server refuses c3:notes#9672",
      "reply c3:notes#16253",
      "a moment passes#5249",
      "time passes#13631",
      "w0 reloads#2449",
      "w0 hears t2#25188",
      "a moment passes#2237",
      "new request",
    ],
  },
  {
    name: "a refused message while another window keeps the item and reloads",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1#46913",
      "w1 hears t1#35996",
      "w0 hears t1#6801",
      "w1 pins#4922",
      "offline#150355",
      "w1 sends the dock#10699",
      "w0 keeps#13215",
      "online#83278",
      "w0 loads its config#5610",
      "server refuses c3#9681",
      "new request",
      "w0 hears detail t1#16043",
      "offline#3752",
      "w0 next#21349",
      "reply c3#38769",
      "w0 reloads#20392",
    ],
  },
  {
    name: "notes queued late after another window's answer took the request",
    rule: "pins",
    threads: 1,
    script: [
      "new request#11571",
      "w1 hears t1#102215",
      "w1 hears detail t1#7328",
      "storage full#16324",
      "w0 hears t1#147056",
      "w0 hears detail t1#41405",
      "offline#137853",
      "w0 types#22978",
      "w1 reloads#18739",
      "storage recovers#21182",
      "w1 hears t1#56136",
      "w1's store falls behind#17325",
      "w1 hears detail t1#89933",
      "w1 pins#12652",
      "w1 picks A in r1#824",
      "w0 picks A in r1#12551",
    ],
  },
  {
    name: "notes sent from the dock while the device refuses to store and the socket drops",
    rule: "pins",
    threads: 1,
    script: [
      "a reply arrives on t1#27287",
      "offline#2387",
      "w0 hears t1#97438",
      "storage full#6428",
      "w0 pins#25170",
      "w1 hears t1#89033",
      "w0 sends the dock#3391",
      "online#108454",
      "new request",
      "w0 hears t1#12067",
      "w1 loads its config#40948",
      "w0 loads its config#21337",
      "w0 socket drops#24163",
      "c3 never arrives#23918",
    ],
  },
  {
    name: "a Done whose notes were refused, then snoozed and reloaded",
    rule: "pins",
    threads: 1,
    script: [
      "a reply arrives on t1#3758",
      "w1 hears t1#55187",
      "offline#197601",
      "w1 pins#24428",
      "online#48262",
      "w1 done#4029",
      "w1 loads its config#13203",
      "server refuses c3:notes#30022",
      "reply c3:notes#6195",
      "w1 snoozes#24750",
      "w1 reloads#7629",
      "new request",
    ],
  },
  {
    name: "notes taken back, then the page reloads",
    rule: "pins",
    threads: 2,
    script: [
      "a reply arrives on t1#8408",
      "w0 hears t2#14120",
      "w0 hears t1#57431",
      "w1 hears t1#2644",
      "offline#139493",
      "w0 pins#15946",
      "w1 keeps#19071",
      "new request",
      "w0 sends the dock#8630",
      "w0 hears t1#19133",
      "w0 takes back c4#19174",
      "w0 reloads#876",
      "new request",
    ],
  },
  {
    name: "notes pinned after an offline answer whose request expired",
    rule: "pins",
    threads: 1,
    script: [
      "new request#18395",
      "w0 hears t1#2110",
      "guest writes on t1#12375",
      "w1 hears t1#11156",
      "offline#79599",
      "w0 hears detail t1#6065",
      "w0 number key#10779",
      "r1 expired#14255",
      "storage full#7178",
      "w0 pins#4063",
      "w0 hears detail t1#29328",
      "new request",
    ],
  },
  {
    name: "pins on a reply after its Done, with the store behind",
    rule: "pins",
    threads: 3,
    script: [
      "new request#24430",
      "offline#19944",
      "storage full#32587",
      "w1 hears t2#2226",
      "online#32726",
      "a reply arrives on t3#12644",
      "w1 hears t3#25211",
      "w1 next#16002",
      "w0 loads its config#4599",
      "w1 done#10872",
      "w1's store falls behind#23718",
      "w1 pins#5841",
      "w1 loads its config#87258",
      "a moment passes#5738",
      "w1 goes to request:env:t2#14766",
      "w1's store runs a change#861",
      "server refuses c1:visit#4989",
      "w1 socket drops#56774",
    ],
  },
  {
    name: "pins after a Done whose visit was refused, on a page that moved on",
    rule: "pins",
    threads: 1,
    script: [
      "new request",
      "w1 hears t1#15359",
      "storage full",
      "a reply arrives on t1#23606",
      "w0's store falls behind#4115",
      "w1 reloads#1652",
      "r1 answered elsewhere#10713",
      "w0 hears t1#82456",
      "w1 hears t1#15949",
      "w0's store keeps up#7755",
      "w0 done#3313",
      "w0 pins#9258",
      "w0 next",
      "server refuses c1:visit#1068",
      "offline",
      "w0 socket drops#46886",
    ],
  },
  {
    name: "an accepted answer whose request still waits, stored late",
    rule: "reachable",
    threads: 1,
    script: [
      "new request#88757",
      "new request",
      "offline#236974",
      "new request",
      "w0's store falls behind#11553",
      "online#120121",
      "w0 hears t1#58006",
      "offline#11273",
      "w0 hears detail t1#99727",
      "new request#49856",
      "w0's store keeps up#7132",
      "w0 picks B in r1#14372",
      "new request#98943",
      "online#147015",
      "new request",
      "w0 loads its config#8017",
      "new request",
      "w0's store falls behind#6957",
      "server accepts c1, the request stays#25104",
      "reply c1#29309",
      "w0 hears t1",
      "w0 hears detail t1",
    ],
  },
  {
    name: "an accepted answer with the device refusing to store",
    rule: "reachable",
    threads: 1,
    script: [
      "new request#9662",
      "new request#35698",
      "new request",
      "new request#212962",
      "storage full#15423",
      "new request#152240",
      "new request",
      "new request",
      "w0 hears t1",
      "w0 hears detail t1",
      "offline",
      "w0 picks B in r2#5907",
      "online",
      "storage recovers#28191",
      "w0 loads its config#2131",
      "time passes#22825",
      "server accepts c1, the request stays#11935",
      "w0 picks B in r4#7764",
      "w0 hears t1",
      "storage full#33326",
      "server takes c1",
      "server accepts c1, the request stays#22597",
      "reply c1#11657",
    ],
  },
  {
    name: "an accepted answer heard after the device filled up",
    rule: "reachable",
    threads: 1,
    script: [
      "new request#9141",
      "new request#36420",
      "offline#40573",
      "new request#166785",
      "new request",
      "new request#22553",
      "new request",
      "new request",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 number key#7734",
      "w0 picks B in r1#5503",
      "online",
      "w0 loads its config#79511",
      "server accepts c1, the request stays#28123",
      "storage full#763",
      "w0 hears t1",
      "reply c1",
    ],
  },
  {
    name: "an accepted answer after a reload",
    rule: "reachable",
    threads: 1,
    script: [
      "w0's store falls behind#1359",
      "new request#95245",
      "w0 hears t1#35841",
      "w0 hears detail t1#3702",
      "offline#180974",
      "new request#83984",
      "online#24461",
      "new request",
      "w0 loads its config#14648",
      "w1 loads its config#81583",
      "offline#114407",
      "new request#30684",
      "w0 picks A in r1#38399",
      "w0 reloads#2852",
      "new request#5080",
      "w0 hears t1#31221",
      "w0 hears detail t1#149509",
      "w0 picks B in r4#2116",
      "new request",
      "new request",
      "w0 hears t1",
      "w0 hears detail t1",
      "online#69619",
      "w1 loads its config#33367",
      "w0 loads its config#139706",
      "server takes c1",
      "server accepts c2, the request stays#3670",
      "storage full#4386",
      "reply c2#2765",
    ],
  },
  {
    name: "an accepted answer with a decision on another request",
    rule: "reachable",
    threads: 1,
    script: [
      "new request#10317",
      "w0 hears t1#165135",
      "new request",
      "new request",
      "w0 hears detail t1#13049",
      "new request",
      "new request#177656",
      "new request#153445",
      "new request",
      "offline#155306",
      "w0 reloads#29428",
      "w0's store falls behind#29688",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 picks A in r5#3184",
      "online",
      "w0 loads its config#1908",
      "w0's store keeps up#23925",
      "server accepts c1, the request stays#2254",
      "storage full#18860",
      "w0 approves r4#11721",
      "w0 hears t1#153828",
      "reply c1",
    ],
  },
  {
    name: "an accepted answer whose settle the store runs late",
    rule: "reachable",
    threads: 1,
    script: [
      "new request#42635",
      "storage full",
      "new request#85671",
      "new request",
      "new request",
      "storage recovers",
      "new request#27391",
      "w0 hears t1#113091",
      "w0 hears detail t1#108971",
      "offline#4313",
      "w0 picks A in r5#15833",
      "new request",
      "new request",
      "online#3",
      "w1 loads its config#24151",
      "w0 loads its config#13694",
      "server accepts c1, the request stays#35735",
      "w0's store falls behind",
      "reply c1#1",
      "w0 hears t1",
      "w0 hears detail t1",
    ],
  },
  {
    name: "several accepted answers with the device filling up",
    rule: "reachable",
    threads: 1,
    script: [
      "new request#47391",
      "offline#82050",
      "new request#119614",
      "w0 hears t1#1",
      "w0 hears detail t1#83983",
      "new request#10753",
      "new request",
      "new request#93239",
      "storage full#17909",
      "new request#138036",
      "w0 picks A in r2#10078",
      "w0 hears t1#32078",
      "w0 hears detail t1#61436",
      "storage recovers#10197",
      "w0 picks A in r1#7491",
      "w0 picks A in r6#8477",
      "new request#244137",
      "w0 hears t1",
      "w0 hears detail t1",
      "online#307497",
      "time passes#21217",
      "offline",
      "w0 picks A in r7#10100",
      "online",
      "w0 loads its config#80854",
      "server takes c1",
      "storage full#29933",
      "server takes c2",
      "reply c1#22727",
      "server accepts c3, the request stays#13774",
      "w0 hears t1",
    ],
  },
  {
    name: "a reply given up after its bound while a snooze waits to be stored",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1#28818",
      "offline#12706",
      "w0 hears t1#56063",
      "w1's store falls behind#973",
      "w1 hears t1#48140",
      "online#13749",
      "w1 snoozes#22489",
      "w1 types#23657",
      "w1 sends the dock#5949",
      "server takes c3#14122",
      "time passes#15439",
      "c3 ends unheard#34269",
      "w1's store runs a change#11531",
    ],
  },
  {
    name: "a reply given up after its bound across a reload",
    rule: "moves",
    threads: 2,
    script: [
      "a reply arrives on t2#13557",
      "w0 hears t2#217",
      "w1 hears t2#40508",
      "new request",
      "w1 hears detail t2",
      "w1 types#22189",
      "w1 hears t1#49690",
      "w1 done#1404",
      "w1 sends the dock#2146",
      "r1 answered elsewhere#7508",
      "w0 hears t1#158",
      "w1 hears t1#30033",
      "time passes#6625",
      "w0 reloads#7596",
      "server takes c2:visit#12860",
      "c2:visit never arrives",
      "w1 hears t2#2680",
      "w1's store falls behind#26949",
      "w0 hears t1#89826",
      "server takes c4",
      "w0 hears t2#7343",
      "w1 hears t2#48454",
      "c4 ends unheard#2489",
      "new request",
      "w1's store runs a change#10651",
    ],
  },
  {
    name: "next after a direct decision given up after its bound",
    rule: "moves",
    threads: 3,
    script: [
      "new request",
      "w1 hears t1#21852",
      "w1 hears detail t1#19291",
      "a reply arrives on t2#1751",
      "w1 types#13017",
      "r1 answered elsewhere#14463",
      "w0 hears t2#14441",
      "w1 hears t2#20028",
      "a reply arrives on t3#4338",
      "w1 hears t3#22724",
      "w1 sends the dock#4547",
      "time passes",
      "w1 hears detail t1#7543",
      "w1 goes to reply:env:t3:2026-12-08T12:00:04.000Z#21367",
      "w1 next#16774",
    ],
  },
  {
    name: "an approval after a socket drop, with text typed for another request",
    rule: "moves",
    threads: 2,
    script: [
      "new request",
      "w1 hears t1#365",
      "w1 hears detail t1#40244",
      "w0 hears t2",
      "w0 hears t1#87806",
      "w1 types#26435",
      "r1 answered elsewhere#5759",
      "new request#14991",
      "w0 hears t2",
      "offline#103785",
      "w1 hears t2",
      "w1 goes to request:env:t2#11654",
      "a reply arrives on t1#11495",
      "online#79033",
      "w1 hears detail t2#27715",
      "w1 picks B in r2#16531",
      "w1 socket drops#2471",
      "w1 hears t1#13235",
      "w1 approves r1#19262",
    ],
  },
  {
    name: "a refusal heard while the user's own reply on the item lands",
    rule: "once",
    threads: 1,
    script: [
      "w1 hears t1#38778",
      "w0 hears t1#116419",
      "new request#13626",
      "w0 hears t1#57496",
      "r1 answered elsewhere#19140",
      "new request",
      "w0 pins#49149",
      "w0 hears detail t1#47815",
      "w0 approves r2#6080",
      "w0 sends the dock#1205",
      "r2 answered elsewhere#19706",
      "new request",
    ],
  },
  {
    name: "notes sent from the dock, refused while the page reloads",
    rule: "pins",
    threads: 1,
    script: [
      "new request",
      "w1 hears t1#38572",
      "w1 pins#2817",
      "w1 sends the dock#28681",
      "server refuses c2#34524",
      "w1 reloads#1528",
      "new request",
    ],
  },
  {
    name: "a snooze refused in another window leaves its item next in line",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1#14845",
      "w1 hears t1#37259",
      "w1 snoozes#13516",
      "server refuses c1#38893",
      "a reply arrives on t1#22238",
      "w0 hears t1#6196",
      "w0 snoozes#13715",
      "guest writes on t1#19338",
    ],
  },
  {
    name: "a refused approval on the only item, then Next",
    rule: "once",
    threads: 1,
    script: [
      "new request",
      "w1 hears t1#89356",
      "offline#75882",
      "w1 hears detail t1#3228",
      "online#195967",
      "w1 approves r1#30323",
      "server refuses c1#4765",
      "reply c1#38484",
      "new request",
      "w1 types#6253",
      "w1 next#8539",
    ],
  },
  {
    name: "notes of a Done the page could not hand on",
    rule: "pins",
    threads: 2,
    script: [
      "w1 hears t1#4732",
      "a reply arrives on t2#2345",
      "storage full#14588",
      "w0 hears t2#30129",
      "w0 pins#30683",
      "w1's store falls behind#27555",
      "w1 hears t2#49109",
      "w1 keeps#418",
      "w0 done#3288",
      "w1 reloads#6924",
      "w0 reloads#4231",
      "w0 hears t2#23289",
      "server refuses c4:notes#31386",
      "new request",
    ],
  },
  {
    name: "a Keep refused while the device refuses to store, then Next",
    rule: "once",
    threads: 1,
    script: [
      "w1 hears t1#38778",
      "w0 hears t1#116419",
      "offline#54504",
      "online#60300",
      "a reply arrives on t1#5721",
      "storage full#31705",
      "w1 loads its config#28585",
      "w1 hears t1#34642",
      "w0 loads its config#27023",
      "w1 keeps#26218",
      "new request",
      "server refuses c1#46941",
      "reply c1#64140",
      "w1 hears t1#47815",
      "new request",
      "w1 next#9962",
    ],
  },
  {
    name: "a refused snooze on an item a sent message also closes",
    rule: "once",
    threads: 2,
    script: [
      "a reply arrives on t2#31702",
      "w1 hears t2#42938",
      "w1 snoozes#28675",
      "w0 hears t2#39998",
      "w1 pins#7922",
      "w1 sends the dock#456",
      "w1 next#17556",
      "server refuses c1",
      "reply c1#10298",
    ],
  },
  {
    name: "a dock sent on an item whose refusal waits keeps the item",
    rule: "moves",
    threads: 2,
    script: [
      "a reply arrives on t1#8601",
      "w1 hears t1#40945",
      "w0 hears t1#25316",
      "w0 done#4752",
      "w1 pins#16807",
      "w1 pins#8212",
      "offline#31660",
      "server refuses c1:visit#41126",
      "reply c1:visit#11457",
      "w1 sends the dock#7502",
    ],
  },
  {
    name: "a take-back a closed page handed on returns its pins",
    rule: "pins",
    threads: 3,
    script: [
      "a reply arrives on t3#3677",
      "new request#15706",
      "offline#213275",
      "w0 hears t3#13950",
      "w0 pins#8398",
      "w0 sends the dock#5834",
      "w0 hears t2#31513",
      "storage full#1005",
      "w0 takes back c3#28592",
      "w0 reloads#7390",
      "w1 takes a stale copy of a hand-off#233",
    ],
  },
  {
    name: "notes queued while the device refuses to store, after their answer was refused",
    rule: "once",
    threads: 1,
    script: [
      "new request#15514",
      "w0 hears t1#106151",
      "w1 hears t1#22390",
      "w0 hears detail t1#8262",
      "offline#48259",
      "w0 pins#6077",
      "w0 picks B in r1#12542",
      "w0 pins#13856",
      "storage full#10047",
      "new request",
      "r1 answered elsewhere#1185",
      "w0 snoozes#9013",
    ],
  },
  {
    name: "two windows answer the same request in the same moment",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1#62366",
      "w0 hears t1#92284",
      "new request#20336",
      "w1 hears t1#22165",
      "new request",
      "w0's store falls behind#20870",
      "offline#94783",
      "w0 hears detail t1#10901",
      "w0 picks A in r1#4441",
      "w1 hears detail t1#859",
      "w1 picks B in r1#5350",
      "new request",
    ],
  },
  {
    name: "a take-back the store has not run yet reopens its item",
    rule: "reachable",
    threads: 2,
    script: [
      "a reply arrives on t2#499",
      "new request",
      "w1 hears t1#4111",
      "r1 cancelled#15198",
      "w1 hears t2#7062",
      "w1 hears detail t1#11482",
      "offline#182085",
      "w1 pins#7088",
      "w0 hears t2#21247",
      "w1's store falls behind#11645",
      "w1 sends the dock#4087",
      "w1 takes back c3#11297",
      "new request",
    ],
  },
  {
    name: "a refused snooze seen in one window while another reads a stale store",
    rule: "once",
    threads: 2,
    script: [
      "new request#2290",
      "w0 hears t1#40821",
      "w0 snoozes#11809",
      "server refuses c1#7293",
      "w1 hears t1#3675",
      "w1 reloads#7044",
      "reply c1#48561",
      "new request",
      "w0 next#28834",
      "new request",
    ],
  },
  {
    name: "a refused snooze heard after a reload",
    rule: "once",
    threads: 3,
    script: [
      "offline#225974",
      "a reply arrives on t2",
      "online#3",
      "w0 loads its config#51692",
      "w0 hears t2#5415",
      "w0 snoozes#31532",
      "storage full#14369",
      "w0 next#32082",
      "server refuses c1#45338",
      "reply c1#22653",
      "new request",
      "w0 next#26540",
      "new request",
    ],
  },
  {
    name: "a refused message heard while the store recovers",
    rule: "once",
    threads: 2,
    script: [
      "storage full#3306",
      "offline#245805",
      "online#106561",
      "storage recovers#1267",
      "a reply arrives on t2#18553",
      "w1 hears t2#30135",
      "w1's store falls behind#4056",
      "new request#24711",
      "w1 loads its config#63197",
      "offline#5072",
      "w1 hears detail t2#30250",
      "w1 picks B in r1#3767",
      "w1's store keeps up#18021",
      "storage full#3800",
      "r1 answered elsewhere#3142",
      "w1 keeps#1636",
      "w1 pins#319",
      "new request",
    ],
  },
  {
    name: "a second message sent from the item its refused one is on",
    rule: "once",
    threads: 1,
    script: [
      "offline#82332",
      "storage full#31799",
      "a reply arrives on t1#46474",
      "w1 hears t1#2641",
      "w1 hears detail t1#18836",
      "w1 types#18027",
      "w0 hears t1#88913",
      "online#113007",
      "w0 keeps#1145",
      "w0 hears detail t1#40906",
      "w1 keeps#4047",
      "w1 pins#20360",
      "new request",
      "w0 loads its config#49749",
      "w1 loads its config#28272",
      "w1 sends the dock#4139",
      "server refuses c7#15402",
      "server takes c3#14169",
      "w0 socket drops#21950",
      "server refuses c2#5530",
      "reply c7#8611",
      "new request",
      "w1 sends the dock#1183",
      "r1 cancelled#1236",
      "r2 cancelled#4186",
    ],
  },
  {
    name: "a refusal another window hears only after its own send on the item",
    rule: "once",
    threads: 1,
    script: [
      "offline",
      "new request",
      "w1 hears t1#119550",
      "w1 pins#49999",
      "w0 hears t1#74762",
      "online#119481",
      "w0 types#19816",
      "storage full#10298",
      "w1 hears detail t1#42154",
      "new request",
      "w1 approves r1#27570",
      "w0 sends the dock",
      "storage recovers",
      "w1 socket drops#7906",
      "server refuses c4#7066",
      "reply c4#15551",
      "w1 hears t1#16306",
      "w1 approves r1#15071",
      "new request",
      "w1 sends the dock",
    ],
  },
  {
    name: "two windows answer one request offline and both are refused",
    rule: "once",
    threads: 1,
    script: [
      "new request",
      "w0 hears t1#49604",
      "offline#15685",
      "r1 answered elsewhere#4827",
      "new request#20640",
      "w1 hears t1#29052",
      "storage full",
      "w0 hears detail t1",
      "w1 hears detail t1#10419",
      "w0 hears t1#1",
      "w1 picks B in r2",
      "w0 picks A in r2#17569",
      "r2 answered elsewhere",
      "new request",
    ],
  },
  {
    name: "notes pinned before a reload go with the answer given after it",
    rule: "pins",
    threads: 1,
    script: [
      "new request#40226",
      "w0 hears t1#47756",
      "w0 hears detail t1#97590",
      "w1 hears t1#141272",
      "w1 hears detail t1#52219",
      "w0 pins#16877",
      "w0 reloads",
      "w0 hears t1#90249",
      "w1 reloads#10800",
      "w0 hears detail t1#4866",
      "w0 picks B in r1#1279",
    ],
  },
  {
    name: "next goes to an item that shows a refused Remind",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1#61733",
      "w0 hears t1",
      "w1 hears t1#40148",
      "new request#41666",
      "w0 hears detail t1#9504",
      "w1 hears t1#26258",
      "offline#23396",
      "w0 number key#488",
      "w1 next#25539",
      "w1 snoozes#33133",
      "online#53495",
      "w0 loads its config#43658",
      "server takes c1",
      "server refuses c2#1932",
      "reply c2#4094",
      "w0 next#437",
    ],
  },
  {
    name: "a Done lost with a page while a stale copy of an earlier hand-off still sends it",
    rule: "once",
    threads: 3,
    script: [
      "a reply arrives on t1#24051",
      "storage full#23645",
      "w1 hears t1#27717",
      "w0 hears t1#31993",
      "w0 pins#27126",
      "w1 reloads#9869",
      "w0 done#24999",
      "w0 reloads",
      "w1 takes a stale copy of a hand-off#22618",
      "a moment passes#25604",
      "w0 reloads#27291",
      "w0 hears t1#33842",
      "w0 keeps#6783",
      "new request",
    ],
  },
  {
    name: "an approval given on the item that shows a refused message",
    rule: "once",
    threads: 3,
    script: [
      "new request#1199",
      "w0 hears t3#26108",
      "w1 hears t2#15395",
      "w0 hears detail t3#18316",
      "w0 types#23732",
      "w0 sends the dock#12321",
      "server refuses c2#40595",
      "w1 hears t3#3540",
      "reply c2#15963",
      "w0 pins#11431",
      "new request",
      "w0 approves r1#9099",
    ],
  },
  {
    name: "an older answer retried by a window behind its store meets a later one's refusal",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1#45820",
      "w0's store falls behind#25136",
      "storage full#26532",
      "w0 hears t1#2104",
      "w0 snoozes#26142",
      "offline#138253",
      "new request#21815",
      "w0 hears detail t1#60721",
      "w1's store falls behind#20789",
      "w0's store keeps up#3605",
      "w1 hears t1#31954",
      "w1 hears detail t1#11077",
      "w0 hears t1#34971",
      "w0 picks B in r1#1497",
      "w1 number key#7252",
      "new request",
    ],
  },
  {
    name: "a number key on the item that shows a refused approval",
    rule: "once",
    threads: 1,
    script: [
      "new request",
      "w0 hears t1#47733",
      "w1 hears t1#20451",
      "w0 reloads#11474",
      "w0 hears t1#1353",
      "w1 reloads#14513",
      "w0 hears detail t1#99996",
      "w0 approves r1#1663",
      "w1 loads its config#2165",
      "w0 goes to request:env:t1#151075",
      "r1 expired#12115",
      "new request#24942",
      "w0 hears detail t1#35269",
      "server takes c1#11705",
      "reply c1#13962",
      "w0 number key#24999",
    ],
  },
  {
    name: "notes on their way at a reload landing after the new page took the pins back",
    rule: "pins",
    threads: 1,
    script: [
      "new request#18167",
      "w0 hears t1#21335",
      "w0 hears detail t1#3493",
      "offline#71993",
      "w0 types#4701",
      "w0 pins#10065",
      "online#144847",
      "w1 hears t1#3342",
      "w0 picks A in r1#1804",
      "w1 loads its config#14057",
      "w1 hears detail t1#9016",
      "server accepts c3, the request stays#30382",
      "reply c3#31630",
      "w0 reloads#3505",
      "new request",
    ],
  },
  {
    name: "a Remind sent by the next page, landed, and a Done on its stale card",
    rule: "once",
    threads: 2,
    script: [
      "a reply arrives on t2#23841",
      "w0 hears t2#24089",
      "w1 hears t2#34009",
      "offline#3404",
      "online#70026",
      "w0 snoozes#22950",
      "subagent asks on t2#2412",
      "w0 reloads#10017",
      "w0 loads its config#33500",
      "w0 hears t2#3031",
      "offline#12843",
      "server takes c1#33138",
      "reply c1#32702",
      "w0 done#17759",
      "new request",
    ],
  },
  {
    name: "notes cut off after their answer landed, sent again each time",
    rule: "pins",
    threads: 1,
    script: [
      "new request#10607",
      "w0 hears t1#70629",
      "w1's store falls behind#3624",
      "w0 hears detail t1#93181",
      "w1 hears t1#6055",
      "offline#160059",
      "w1 snoozes#1527",
      "storage full#18754",
      "w1 hears detail t1#108980",
      "a reply arrives on t1#20922",
      "w0 pins#14492",
      "w0 picks A in r1#115",
      "w1 picks A in r1#638",
      "new request",
    ],
  },
  {
    name: "a Done on a card listed from before another Done landed",
    rule: "once",
    threads: 3,
    script: [
      "w0 hears t2#5239",
      "offline#141446",
      "a reply arrives on t1#7635",
      "w1 hears t1#39610",
      "w1 pins#27969",
      "new request#18976",
      "w0 hears t2#3106",
      "w1 snoozes#4827",
      "new request#11015",
      "w0 hears t3#15714",
      "guest writes on t1#1378",
      "w0 hears storage#5857",
      "w1 reloads#14884",
      "w1's store falls behind#16107",
      "w1 hears t1#11551",
      "w1's store keeps up#11586",
      "online#95558",
      "w1 loads its config#32713",
      "server takes c2#14504",
      "w0 pins#14275",
      "w0 sends the dock#23288",
      "reply c2#21053",
      "w1 done#8753",
      "new request",
    ],
  },
  {
    name: "an answer picked online while an offline one waits for the config",
    rule: "once",
    threads: 1,
    script: [
      "offline",
      "new request#12",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 picks B in r1",
      "online",
      "w0 picks A in r1",
      "w0 loads its config",
    ],
  },
  {
    name: "a later pick the full device could not store, while another window sends the first",
    rule: "once",
    threads: 1,
    script: [
      "new request#221900",
      "w0 hears t1#119873",
      "w0 hears detail t1#7251",
      "offline#39577",
      "w0 picks A in r1#49744",
      "storage full#25228",
      "new request",
      "w0 picks B in r1#47657",
      "new request",
    ],
  },
  {
    name: "pins given back twice by a take-back and an orphaned note after a reload",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1#51627",
      "w0 hears t1#9976",
      "storage full#19721",
      "new request#17842",
      "w0 hears t1#34641",
      "w1 hears t1#65219",
      "offline#101745",
      "w1 hears detail t1#22889",
      "w0 hears detail t1#30382",
      "w1 pins#3626",
      "w0 picks B in r1#4211",
      "new request",
      "w1 picks A in r1#7483",
      "w1 takes back c5#9093",
      "w1 number key#2593",
      "w1 reloads#10472",
      "w0 reloads#11616",
      "new request",
    ],
  },
  {
    name: "an answer heard refused whose entry another window's answer replaced in the store",
    rule: "elsewhere",
    threads: 2,
    script: [
      "storage full#13520",
      "offline#116979",
      "new request#2085",
      "w1 hears t2#28326",
      "a reply arrives on t2#982",
      "w0 hears t2#19262",
      "w0 snoozes#3626",
      "storage recovers#13739",
      "w0 hears t1#28945",
      "w0 hears detail t2#32565",
      "w0 number key#10554",
      "new request#5279",
      "online#89111",
      "w1 hears t1#32950",
      "w0 loads its config#8555",
      "w1 hears t2#646",
      "offline#17677",
      "w1 hears detail t2#1210",
      "storage full#14025",
      "w0 next#30155",
      "w1 picks A in r1#6456",
      "w0 hears t2#56127",
      "storage recovers#8472",
      "w0 reloads#12615",
    ],
  },
  {
    name: "a take-back the full device did not run, then a pick sent online",
    rule: "once",
    threads: 2,
    script: [
      "new request",
      "new request",
      "new request#122541",
      "new request",
      "new request#172091",
      "new request#24087",
      "new request#2530",
      "w0 hears t2#33261",
      "w0 hears detail t2#122712",
      "w0 hears t1",
      "storage full#845",
      "w0's store falls behind#47612",
      "offline",
      "w0 picks B in r3#13783",
      "w0 picks B in r3#14917",
      "storage recovers#36524",
      "w0's store runs a change#27455",
      "online",
      "w0 picks B in r3",
      "server takes c2",
      "storage full",
      "w0 hears t2",
      "w0 hears detail t2",
      "w0 reloads#16376",
      "w0 hears t1",
    ],
  },
  {
    name: "a request answered from a take-back the store had not run yet",
    rule: "elsewhere",
    threads: 1,
    script: [
      "new request",
      "new request#221128",
      "new request",
      "offline#13830",
      "new request#210416",
      "w0 hears t1#30178",
      "w0's store falls behind#22624",
      "w0 hears detail t1#147440",
      "new request#85588",
      "new request",
      "new request",
      "w0 picks A in r2#15359",
      "online#150255",
      "w0 hears t1",
      "w0's store runs a change#5869",
      "w0 number key#16664",
      "w0 hears detail t1",
      "w0 loads its config#79428",
      "w1 reloads#25674",
      "w1 loads its config#116508",
      "server takes c1#24085",
      "w0 hears detail t1#7475",
    ],
  },
  {
    name: "a Keep refused and moved past in another window before this one read it",
    rule: "pins",
    threads: 2,
    script: [
      "a reply arrives on t2#26910",
      "w1 hears t2#14312",
      "offline#75605",
      "online#25333",
      "w1 hears detail t2#28779",
      "w0 hears t2#41082",
      "w1 keeps#983",
      "w1 pins#19741",
      "w0 reloads#9752",
      "w0 loads its config#26719",
      "w1 loads its config#11976",
      "server refuses c1#1219",
      "reply c1#9975",
      "w0 next#16606",
    ],
  },
  {
    name: "a take-back of an answer the store has not stored yet",
    rule: "elsewhere",
    threads: 1,
    script: [
      "offline#13090",
      "new request#5543",
      "w1 hears t1#117338",
      "online#146684",
      "w1 hears detail t1#16595",
      "w0 loads its config#31369",
      "r1 answered elsewhere#8866",
      "w1's store falls behind#22463",
      "offline#72283",
      "w1 picks B in r1#18427",
      "w1 hears detail t1#45426",
      "w1 takes back c1#22181",
    ],
  },
  {
    name: "Next to an item shown for its refusal keeps it closing",
    rule: "moves",
    threads: 2,
    script: [
      "new request#26387",
      "offline#125223",
      "a reply arrives on t1#13534",
      "online#62095",
      "w0 hears t1#30245",
      "w0 loads its config#14423",
      "w1 hears t2#24916",
      "w0 snoozes#17276",
      "w0 hears t2#7035",
      "server refuses c1#23004",
      "w0 pins#107",
      "offline#12494",
      "w0 sends the dock#4858",
      "reply c1#16778",
      "w0 next#18886",
      "w0 goes to request:env:t2#8311",
      "w0 next#10089",
    ],
  },
  {
    name: "a take-back the store has not run while the request was answered elsewhere",
    rule: "elsewhere",
    threads: 1,
    script: [
      "new request#861",
      "w1 hears t1#37987",
      "w0 hears t1#6516",
      "new request",
      "w0 hears t1#39121",
      "w1 hears t1#18370",
      "w1 hears detail t1#33794",
      "w0 hears detail t1#19915",
      "offline#31932",
      "w0 picks B in r1#7329",
      "w1 hears storage#124770",
      "r1 answered elsewhere#3895",
      "w0's store falls behind#7326",
      "w0 hears detail t1#20534",
      "w0 takes back c1#4662",
    ],
  },
  {
    name: "moving to an item whose refusal another window ended meanwhile",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1#10218",
      "offline#129886",
      "w0 hears t1#74623",
      "w0 keeps#10332",
      "online#5867",
      "w1 loads its config#24158",
      "w1 hears storage#20981",
      "w0 hears detail t1#14823",
      "a reply arrives on t1#32626",
      "w1 hears t1#9062",
      "w1 types#1176",
      "offline#11377",
      "server refuses c1#7210",
      "reply c1#33532",
      "w0's store falls behind#20507",
      "w0 hears storage#11126",
      "w0 keeps#10171",
      "w0's store runs a change#5737",
      "w1 sends the dock#7134",
    ],
  },
  {
    name: "an item whose refusal ends during the move is skipped",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1#28882",
      "w0 reloads#22813",
      "w0 hears t1#63846",
      "w1 hears t1#48030",
      "w1 snoozes#17946",
      "w1 socket drops#23548",
      "c1 never arrives#6421",
      "w0 loads its config#74239",
      "w0 hears detail t1#40841",
      "w0 snoozes#12905",
      "server refuses c3#2389",
      "a reply arrives on t1#15331",
      "w0 hears t1#10448",
      "w1 types#2673",
      "server refuses c1#15010",
      "w1 pins#11593",
      "w0 pins#15406",
      "reply c1#25374",
      "w1 reloads#3694",
      "w0 socket drops#16042",
      "w0 removes p8#6025",
      "new request",
      "w1 pins#21343",
      "w1 next#5833",
      "w0 next#11822",
    ],
  },
  {
    name: "notes orphaned by another window's answer come back to a snoozed page",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1#6090",
      "w1 hears t1#5846",
      "new request#19957",
      "w1 reloads#25390",
      "w0 hears t1#58311",
      "w0 hears detail t1#41590",
      "w1 hears t1#19310",
      "offline#2421",
      "w0 picks A in r1#14753",
      "w1 hears detail t1#57291",
      "w1 hears storage#156685",
      "w0's store falls behind#1454",
      "w0 pins#20683",
      "new request",
      "w1 picks A in r1#16482",
      "w0 number key#7687",
      "w0 snoozes#8313",
    ],
  },
  {
    name: "notes that reach the message box together with a later pin",
    rule: "once",
    threads: 2,
    script: [
      "new request#10668",
      "w0's store falls behind#21261",
      "w1 hears t1#42817",
      "w0 hears t1#45691",
      "offline#14470",
      "w0 hears detail t1#11879",
      "w1 hears detail t1#13694",
      "w1 hears t2#11865",
      "w0 hears t2#112437",
      "w0 pins#7479",
      "new request",
      "w0 picks A in r1#3366",
      "w1 picks B in r1#9855",
      "w0 pins#8760",
      "new request",
    ],
  },
  {
    name: "a reply taken back after a reload while another window already sends it",
    rule: "moves",
    threads: 2,
    script: [
      "a reply arrives on t1#12889",
      "w0 hears t1#603",
      "guest writes on t1",
      "offline#99769",
      "online#127360",
      "w1 hears t1#16332",
      "w0 pins#27238",
      "w0 hears t1",
      "w1 loads its config#27773",
      "w1 types#9578",
      "w0 hears detail t1#37798",
      "a reply arrives on t2#11671",
      "w0 sends the dock#4001",
      "offline#24037",
      "server takes c3#2250",
      "w1 hears t2#10683",
      "w1 sends the dock#14606",
      "w1 types#19196",
      "w0 reloads#1681",
      "c3 ends unheard#99994",
      "w0's store falls behind#25369",
      "online#25635",
      "w0's store keeps up#8132",
      "w0 hears t2#5850",
      "w0 loads its config#30753",
      "w1 takes back c6#6391",
      "w1 next",
    ],
  },
  {
    name: "a reply taken back while another window already sends it stays closed",
    rule: "moves",
    threads: 3,
    script: [
      "offline#162534",
      "online#50626",
      "w1's store falls behind#6497",
      "w1 loads its config#26556",
      "a reply arrives on t3#10914",
      "w1 hears t3#5166",
      "w0 hears t3#3443",
      "offline#1823",
      "w0 types#5230",
      "w0 sends the dock#5422",
      "a reply arrives on t1#10362",
      "w1's store keeps up#6158",
      "w0 hears t1#26272",
      "w1 done#1118",
      "online#141455",
      "w1 loads its config#6738",
      "w0 takes back c3#5722",
      "w0 next#4137",
    ],
  },
  {
    name: "notes queued for a cancelled request come back to the page after two reloads",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1#57009",
      "offline#144461",
      "w0 hears t1#80304",
      "w1's store falls behind#4351",
      "new request#42587",
      "online#35149",
      "w0's store falls behind#1",
      "w1's store keeps up#3167",
      "w1 hears t1#27723",
      "offline#24465",
      "w1 snoozes#7681",
      "w1 hears detail t1#39384",
      "w1 pins#17026",
      "w1 picks B in r1#7474",
      "w0 keeps#19694",
      "guest writes on t1#6515",
      "w0 reloads#5703",
      "w1 pins#18299",
      "w1's store falls behind#14910",
      "w1 hears storage#4919",
      "w0 hears t1#1871",
      "w0 hears detail t1#19555",
      "w0 number key#9558",
      "r1 cancelled#3471",
      "w1 hears detail t1#18065",
      "w0 reloads#16762",
      "w1 reloads#17762",
    ],
  },
  {
    name: "an answer the server took while its request stays listed, read from a store that fell behind",
    rule: "reachable",
    threads: 1,
    script: [
      "new request#79394",
      "new request#28138",
      "new request#137541",
      "w0's store falls behind#9779",
      "w0 hears t1#31727",
      "new request",
      "new request#27071",
      "offline#160198",
      "new request",
      "new request",
      "w0 hears detail t1#78861",
      "w0 picks B in r5#12625",
      "w0 hears t1#130006",
      "online",
      "w0 loads its config#334",
      "w0's store runs a change#19663",
      "w0 approves r6#12068",
      "w1 reloads#20861",
      "w1 loads its config#12158",
      "w0 hears storage",
      "server takes c2",
      "w0 socket drops#14009",
      "server accepts c1, the request stays#38007",
      "reply c1#18735",
      "w0 hears t1",
      "w0 hears detail t1",
    ],
  },
  {
    name: "an undo of a Done that the server refuses",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1#17905",
      "w1 hears t1#77467",
      "w1 done#2155",
      "w0 hears t1#12626",
      "new request",
      "server takes c1:visit#23547",
      "w1 hears t1#5052",
      "reply c1:visit#55482",
      "w1 hears detail t1#6469",
      "w1 undoes#10983",
      "server refuses c3:unread#9050",
      "new request",
    ],
  },
  {
    name: "an answer refused and moved past in one window, read late by the window that queued it",
    rule: "elsewhere",
    threads: 1,
    script: [
      "storage full#255",
      "new request",
      "a reply arrives on t1#30882",
      "w0 hears t1#57321",
      "storage recovers#2595",
      "r1 answered elsewhere#2599",
      "w0 hears t1#1127",
      "offline#41617",
      "online#188584",
      "w0 goes to reply:env:t1:2026-12-08T12:00:02.000Z#9110",
      "w0 done#26372",
      "w1 hears t1#251",
      "offline#762",
      "new request#3327",
      "w0 reloads#17851",
      "w1 hears detail t1#10334",
      "w1 picks B in r2#5666",
      "online#142587",
      "w0 loads its config#34532",
      "w1 loads its config#4771",
      "server refuses c2#12387",
      "reply c2#11661",
      "w0 hears t1#8398",
      "subagent asks on t1#10902",
      "w0 hears detail t1#13269",
      "w0 picks A in r2#11643",
      "new request",
    ],
  },
  {
    name: "notes refused while the store fell behind, then a reload",
    rule: "pins",
    threads: 2,
    script: [
      "a reply arrives on t1#11554",
      "w0 hears t1#12159",
      "w0 pins#2654",
      "storage full#26654",
      "w0 done#2707",
      "subagent asks on t1#3963",
      "a reply arrives on t2#340",
      "w0's store falls behind#18936",
      "a reply arrives on t2#6159",
      "new request",
      "new request",
      "w0 hears t2#26034",
      "server refuses c3:notes#2493",
      "reply c3:notes#29051",
      "w0 reloads#6882",
      "new request",
    ],
  },
  {
    name: "notes refused after another page's Done, the store full and behind",
    rule: "pins",
    threads: 1,
    script: [
      "a reply arrives on t1#57245",
      "w1's store falls behind#5538",
      "w1 hears t1#87445",
      "w0 hears t1#9092",
      "w1 done#14849",
      "w0 pins#20703",
      "w1 reloads#7177",
      "storage full#20364",
      "w0 keeps#23226",
      "w0's store falls behind#26865",
      "w0 next#27233",
      "server refuses c4:notes#28116",
      "a moment passes#17535",
      "reply c4:notes#36152",
      "w0 reloads#15670",
      "new request",
    ],
  },
  {
    name: "Next past an item whose waiting answer another window sends before this one hears",
    rule: "moves",
    threads: 3,
    script: [
      "new request#13241",
      "offline#148109",
      "new request#7419",
      "w1 hears t1#20684",
      "w1 hears t2#7730",
      "w0 hears t1#4234",
      "w0 hears detail t1#897",
      "w0 hears t3#24276",
      "w0 picks A in r2 q2#961",
      "w0 picks A in r2 q1#2842",
      "r1 expired#4959",
      "w0 sends r2#13010",
      "w0 goes to request:env:t3#5647",
      "a reply arrives on t3#276",
      "online#124379",
      "w1 snoozes#24669",
      "w0 hears t3#6279",
      "w1 loads its config#22614",
      "w0 next#11375",
    ],
  },
  {
    name: "a take-back handed on from a closed page while the store is full and a window reads behind",
    rule: "pins",
    threads: 2,
    script: [
      "a reply arrives on t1#7379",
      "offline#113265",
      "w0 hears t1#36015",
      "storage full#3050",
      "a reply arrives on t2#28017",
      "w1 hears t1#26204",
      "storage recovers#10057",
      "w1 pins#12871",
      "new request",
      "w0 reloads#13804",
      "w1 sends the dock#20390",
      "w1 hears t2#26656",
      "w1's store falls behind#8846",
      "storage full#17220",
      "w1 takes back c3#9081",
      "w1 reloads#7626",
      "w0 takes a stale copy of a hand-off#8052",
      "new request",
    ],
  },
  {
    name: "the last section answered while an unsure answer goes again in the same step",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1#58089",
      "w1 hears t1#47068",
      "storage full#15257",
      "new request#4332",
      "offline#32948",
      "new request#12487",
      "w1 hears detail t1#39114",
      "w1 picks A in r1#2952",
      "online#60942",
      "w1 hears t1#79564",
      "w0 hears t1#93947",
      "w1 loads its config#47660",
      "w1 socket drops#11772",
      "new request",
      "w0 reloads#8649",
      "w1 picks B in r2#2164",
    ],
  },
  {
    name: "the last section answered online while an older answer still waits in the outbox",
    rule: "moves",
    threads: 1,
    script: [
      "storage full#24382",
      "new request#22414",
      "w0 hears t1#88250",
      "w0 hears detail t1#24410",
      "w1 hears t1#3279",
      "offline#147494",
      "w0 pins#7446",
      "w1 hears detail t1#11265",
      "w0 number key#7586",
      "w1 picks A in r1#23626",
      "online#98240",
      "w1 loads its config#53450",
      "new request",
      "w1 reloads#20469",
      "r2 expired#2932",
      "w0 reloads#14048",
      "w0 hears t1#61189",
      "w0 hears detail t1#3699",
      "w0 snoozes#17612",
      "w0 loads its config#6603",
      "w0 number key#6580",
    ],
  },
  {
    name: "a refused item still a target after the user answers its thread's request elsewhere on the card",
    rule: "moves",
    threads: 2,
    script: [
      "new request",
      "offline#8096",
      "online#156393",
      "w0 hears t1#2293",
      "w0 hears detail t1#25240",
      "r1 answered elsewhere#6833",
      "w0 approves r1#13410",
      "a reply arrives on t1#18381",
      "w1 loads its config#19948",
      "server refuses c1#10486",
      "a reply arrives on t2#2049",
      "w1 hears t1#32394",
      "new request#7086",
      "reply c1#13470",
      "w1 hears detail t1#1884",
      "w1 hears t1#19124",
      "w1 hears t2#1247",
      "w1 hears storage#3516",
      "w1 picks A in r2#9809",
    ],
  },
  {
    name: "a reply's answer and notes sent from here while the store is full, then refused by a later answer",
    rule: "pins",
    threads: 1,
    script: [
      "new request",
      "w1 hears t1#45874",
      "w0 hears t1#45076",
      "new request#8549",
      "storage full#22308",
      "offline#64783",
      "r1 answered elsewhere#1806",
      "w0's store falls behind#23004",
      "w1 hears detail t1#13201",
      "w1 picks B in r2#7213",
      "w0 hears detail t1#43859",
      "w0 picks B in r2#7731",
      "w0 reloads#12210",
      "w0 hears t1#52965",
      "w1 pins#413",
      "new request",
    ],
  },
  {
    name: "notes of a closed page orphaned in the window that adopts its hand-off",
    rule: "pins",
    threads: 2,
    script: [
      "a reply arrives on t2#19572",
      "w0's store falls behind#29486",
      "w0 hears t2#44911",
      "new request#16223",
      "w0 hears t1#30092",
      "w0 hears t2#39160",
      "w0 hears detail t2#21045",
      "w0's store keeps up#13134",
      "a reply arrives on t1#16872",
      "storage full#22305",
      "w1 hears t2#1970",
      "guest writes on t2#9179",
      "w1 hears detail t2#5595",
      "offline#58753",
      "w1 pins#14733",
      "w0's store falls behind#18063",
      "w1 picks B in r1#5473",
      "w0 picks A in r1#6480",
      "w1 reloads#8072",
      "w0's store runs a change#17054",
      "w0 takes a stale copy of a hand-off#10084",
      "new request",
    ],
  },
  {
    name: "a stale hand-off copy replaying an answer the store refused once",
    rule: "once",
    threads: 3,
    script: [
      "w1 hears t3#14241",
      "w0 hears t1#1571",
      "w0's store falls behind#3547",
      "w0 hears t3#20435",
      "new request#16834",
      "w0 hears t2#17044",
      "w1 hears t2#6289",
      "offline#136550",
      "new request",
      "w1 hears detail t2#26859",
      "w1 number key#19740",
      "w0 hears detail t2#11022",
      "w0 number key#16050",
      "w0 hears t1#53749",
      "new request",
      "w0 picks B in r1#12138",
      "w0 reloads#7257",
      "w1 reloads#10764",
      "w0 takes a stale copy of a hand-off#17156",
      "new request",
    ],
  },
  {
    name: "a second snooze after another window undid the thread's snooze",
    rule: "once",
    threads: 2,
    script: [
      "offline#32447",
      "online#188763",
      "w0 hears t2#2387",
      "w0 loads its config#40994",
      "a reply arrives on t1#17139",
      "w1 hears t1#4648",
      "w0 hears t1#11733",
      "w1's store falls behind#554",
      "w1 snoozes#16595",
      "w1 loads its config#53198",
      "w1 types#1174",
      "w0 snoozes#8351",
      "w1 next#13021",
      "server takes c3#29306",
      "reply c3#3856",
      "w0 reloads#5213",
      "w1 undoes the snooze of t1#17393",
      "w0 hears t1#443",
      "w0 snoozes#22307",
    ],
  },
  {
    name: "an undo of a Done before a dock message on that item lands",
    rule: "moves",
    threads: 2,
    script: [
      "a reply arrives on t2#19003",
      "w1 hears t2#38742",
      "offline#21717",
      "w1 done#25637",
      "online#95611",
      "w0 loads its config#36348",
      "w1 loads its config#13839",
      "a reply arrives on t1#8723",
      "server takes c1:visit#37703",
      "w1 pins#27017",
      "w1 sends the dock#10660",
      "reply c1:visit#8555",
      "w1 hears t1#31828",
      "w1 done#4048",
      "w1 undoes#3387",
      "new request",
    ],
  },
  {
    name: "pins of a take-back handed on come back to the window that stores it",
    rule: "pins",
    threads: 1,
    script: [
      "new request",
      "w0 hears t1#84068",
      "w1 hears t1#88791",
      "w1 pins#30004",
      "offline#69510",
      "w1 sends the dock#9676",
      "storage full#10585",
      "w1 takes back c3#29201",
      "w1 reloads#2174",
      "w0 takes a stale copy of a hand-off#8786",
      "new request",
    ],
  },
  {
    name: "an answer cut off and replaced by another window's later one, read as maybe landed",
    rule: "elsewhere",
    threads: 1,
    script: [
      "offline#115641",
      "a reply arrives on t1#23499",
      "storage full#26505",
      "w1 hears t1#94498",
      "w1's store falls behind#24731",
      "new request#14315",
      "w1 hears detail t1#3277",
      "w0 hears t1#5626",
      "w1 number key#4691",
      "online#107617",
      "w0 loads its config#13292",
      "w1 loads its config#44623",
      "offline#26806",
      "w1's store runs a change#9646",
      "w0 hears detail t1#59518",
      "w0's store falls behind#9162",
      "a moment passes#444",
      "time passes#426",
      "w0 picks B in r1#17900",
      "c1 never arrives#12022",
    ],
  },
  {
    name: "an answer replaced and taken back while the store is full, sent by another window meanwhile",
    rule: "elsewhere",
    threads: 3,
    script: [
      "new request#218302",
      "new request#82101",
      "w0 hears t2#9597",
      "offline#67574",
      "new request#118646",
      "new request#239960",
      "w0's store falls behind#31380",
      "w0 hears detail t2#49374",
      "new request#33910",
      "online#92856",
      "w0 picks A in r1#18915",
      "w0 hears t1#3993",
      "new request#32207",
      "offline#22066",
      "w0 hears detail t1#62075",
      "new request#26770",
      "w0 socket drops#19412",
      "w0 hears t2",
      "w0 number key#14562",
      "online#42428",
      "w0's store runs a change#27503",
      "w0 picks B in r2#18805",
      "w0 hears t3",
      "w0 picks B in r2#20331",
      "w1 reloads#3820",
      "w0 loads its config#35268",
      "c1 never arrives#43561",
      "w1 loads its config#89974",
      "server takes c2#15603",
      "w0 hears t1",
      "w0 hears detail t1",
    ],
  },
  {
    name: "the same with several requests on the card",
    rule: "elsewhere",
    threads: 2,
    script: [
      "new request#51923",
      "new request#160338",
      "new request#136209",
      "new request#154086",
      "new request#40113",
      "new request",
      "new request#22490",
      "w0 hears t1",
      "w0 hears t2#151390",
      "w0 hears detail t1",
      "w0 picks A in r4 q1#11098",
      "offline",
      "w0 picks B in r7#2492",
      "storage full#26453",
      "online",
      "w0 picks A in r4 q2#3379",
      "w1 reloads#31186",
      "offline",
      "w0 sends r4#547",
      "w1's store falls behind#36251",
      "w0 picks A in r4 q2#1688",
      "online",
      "w0 loads its config#106944",
      "w1 loads its config#145627",
      "storage recovers#18649",
      "w1's store keeps up#4846",
      "server takes c1#5736",
      "w0 picks A in r7#5281",
      "w0 number key#3894",
      "w0 hears t1",
      "w0 hears detail t1",
    ],
  },
  {
    name: "an outbox answer that never arrived, replaced by another window's answer",
    rule: "elsewhere",
    threads: 1,
    script: [
      "w1's store falls behind#8002",
      "new request#19345",
      "new request#25573",
      "w1 hears t1",
      "w0 hears t1#89818",
      "w1 hears detail t1#49895",
      "w0 reloads#2365",
      "w1's store keeps up#1805",
      "storage full#126",
      "w0 hears t1#47571",
      "w0 hears detail t1#46416",
      "offline#19953",
      "w1 picks B in r2#8879",
      "w0 picks B in r2#18181",
      "w0 reloads",
      "online#63825",
      "a moment passes",
      "storage recovers#9412",
      "w0 hears t1#128600",
      "r2 answered elsewhere#8102",
      "w1 loads its config#39354",
      "time passes#6062",
      "new request",
    ],
  },
  {
    name: "a refusal moved past before the store ran it, then the question answered elsewhere",
    rule: "elsewhere",
    threads: 1,
    script: [
      "new request",
      "w0 hears t1#61790",
      "w1 hears t1#72191",
      "new request#8063",
      "r1 expired#11891",
      "offline#129762",
      "new request",
      "w1 hears detail t1#29770",
      "w1 picks A in r2#13492",
      "w0 reloads#10296",
      "online#133552",
      "w0 hears t1#29923",
      "w0 loads its config#15948",
      "server refuses c1#8917",
      "r3 answered elsewhere#14646",
      "w0's store falls behind#15235",
      "w1 hears t1#8071",
      "w1 hears storage#28525",
      "w1 hears detail t1#46905",
      "reply c1#10693",
      "w0 hears t1#8634",
      "w0 hears detail t1#24029",
      "w0 next#22212",
      "r2 answered elsewhere#19759",
      "w0 hears detail t1#24479",
    ],
  },
  {
    name: "Next past an item whose outbox answer was cut and goes again",
    rule: "moves",
    threads: 3,
    script: [
      "w0's store falls behind#16869",
      "a reply arrives on t2#19422",
      "w0 hears t2#34791",
      "new request#33",
      "w0 hears t1#9229",
      "w0 hears t3#28355",
      "offline#22135",
      "w0 next#18315",
      "w0's store keeps up#20888",
      "w1 hears t2#14320",
      "w0 hears detail t1#12732",
      "w0 picks A in r1#9412",
      "new request#10673",
      "new request",
      "online#109566",
      "w0 hears t3#991",
      "w0 goes to reply:env:t2:2026-12-08T12:00:01.000Z#14377",
      "w1 snoozes#5215",
      "w0 loads its config#22939",
      "w0 socket drops#10606",
      "w0 next#760",
    ],
  },
  {
    name: "a refused mark dropped after a newer answer replaced it in the store",
    rule: "once",
    threads: 1,
    script: [
      "new request#8779",
      "w0 hears t1#116109",
      "w1 hears t1#7649",
      "w1 hears detail t1#22517",
      "offline#133479",
      "w1 picks A in r1#7588",
      "online#97867",
      "w0 hears storage#58256",
      "w0 loads its config#41281",
      "w1 reloads#5062",
      "storage full#7273",
      "w0 hears detail t1#34645",
      "storage recovers#954",
      "w1 hears t1#137291",
      "w1 loads its config#12628",
      "w1's store falls behind#5970",
      "a moment passes#9883",
      "server refuses c1#11384",
      "reply c1#17635",
      "a moment passes#16261",
      "w1 reloads#17354",
      "offline#20249",
      "w0 number key#14457",
      "w1 pins#20529",
      "w1 next#27032",
      "new request",
    ],
  },
  {
    name: "notes of an answer whose take-back the store refused, as another window sent it",
    rule: "once",
    threads: 3,
    script: [
      "new request#18241",
      "w1's store falls behind#19182",
      "w1 hears t3#21101",
      "w1 hears t1#19480",
      "w0 hears t2#37284",
      "w1 hears t2#28583",
      "new request",
      "w1 hears detail t2#26169",
      "a reply arrives on t2#4312",
      "w1 hears t1#13114",
      "offline#125061",
      "w1 pins#6109",
      "w1 number key#10392",
      "w1's store runs a change#19076",
      "w0 reloads#118",
      "storage full#20811",
      "w1 takes back c2#15956",
      "w1's store keeps up#18622",
    ],
  },
  {
    name: "a snooze landing after the view left its item and came back to it",
    rule: "moves",
    threads: 2,
    script: [
      "new request#1507",
      "offline#122993",
      "w0 hears t1#10699",
      "w1 hears t1#28611",
      "w1 hears t2#22724",
      "online#16748",
      "w0 hears t2#50610",
      "w0 hears detail t2#10968",
      "w0 loads its config#52044",
      "w1 hears detail t2#18480",
      "w0 snoozes#4555",
      "r1 expired#9961",
      "w0 picks A in r1#8419",
      "new request",
      "w1 number key#21026",
      "w1 reloads#1731",
      "new request#1895",
      "w0 hears t2#3449",
      "w0 pins#25230",
      "server takes c1#4313",
      "w0 sends the dock#13108",
      "reply c1#969",
    ],
  },
  {
    name: "a direct reply cut by a socket drop is not delivered twice",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "w0 types",
      "w0 pins",
      "w0 sends the dock",
      "server takes c3",
      "w0 socket drops",
      "offline",
      "w0 types",
      "w0 sends the dock",
      "online",
      "w0 loads its config",
      "w0 hears t1",
      "time passes",
      "time passes",
    ],
  },
  {
    name: "pinned notes sent while connected are not delivered twice across a reload",
    rule: "pins",
    threads: 1,
    script: [
      "new request#12",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 pins",
      "w0 sends the dock",
      "server takes c2",
      "w0 reloads",
      "w0 loads its config",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 types",
      "w0 sends the dock",
      "server takes c6",
      "time passes",
    ],
  },
  {
    name: "a reply not confirmed in time does not show as refused",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "w0 types",
      "w0 sends the dock",
      "c2 is not confirmed in time",
      "time passes",
    ],
  },
  {
    name: "a Done goes out when IndexedDB fails to open",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "store open fails",
      "w0 reloads",
      "w0 loads its config",
      "w0 hears t1",
      "w0 done",
      "time passes",
    ],
  },
  {
    name: "a take-back that commits after its 10 s bound returns its pins",
    rule: "pins",
    threads: 2,
    script: [
      "a reply arrives on t1",
      "a reply arrives on t2",
      "w0 hears t1",
      "w0 hears t2",
      "offline",
      "w0 pins",
      "w0 sends the dock",
      "w0's store falls behind",
      "w0 takes back c3",
      "w0's store commits a change after its bound",
      "w0's store keeps up",
      "time passes",
      "time passes",
    ],
  },
  {
    name: "a refused settle that commits after its 10 s bound moves typed text to the message box",
    rule: "once",
    threads: 1,
    script: [
      "new request#12",
      "w0 hears t1",
      "w0 hears detail t1",
      "offline",
      "w0 types",
      "w0 sends the dock",
      "online",
      "w0 loads its config",
      "server refuses c2",
      "w0's store falls behind",
      "reply c2",
      "w0's store commits a change after its bound",
      "w0's store keeps up",
      "time passes",
    ],
  },
  {
    name: "a duplicated tab does not copy drafts or pins from the live tab",
    rule: "pins",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "w0 types",
      "w0 pins",
      "w0 duplicated",
      "w1 loads its config",
      "w1 hears t1",
      "w0 sends the dock",
    ],
  },
  {
    name: "a brief snooze refused after its wake time passes stays shown refused",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "offline",
      "w0 snoozes briefly",
      "time passes",
      "online",
      "w0 loads its config",
      "server takes c1",
      "reply c1",
    ],
  },
  {
    name: "a reply refused because its thread was archived keeps its text and shows refused",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "offline",
      "w0 types",
      "w0 sends the dock",
      "t1 archived",
      "online",
      "w0 loads its config",
      "w0 hears t1",
      "server takes c3",
      "reply c3",
    ],
  },
  {
    name: "a reply refused because its thread was deleted keeps its text and shows refused",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "offline",
      "w0 types",
      "w0 sends the dock",
      "t1 deleted",
      "online",
      "w0 loads its config",
      "w0 hears t1",
      "server takes c3",
      "reply c3",
    ],
  },
  {
    name: "a timed-out approval decline with inline pins moves its pins to the message box",
    rule: "pins",
    threads: 1,
    script: [
      "new request",
      "w1 hears t1#28259",
      "w1 hears detail t1#3692",
      "w1 types#548",
      "w1 pins#18919",
      "w1 sends the dock#13238",
      "time passes#352",
      "r1 answered elsewhere#694",
    ],
  },
  {
    name: "an adopted settle while store open fails waits for the store before running its follow-up",
    rule: "pins",
    threads: 2,
    script: [
      "t1 archived#11362",
      "offline#123756",
      "a reply arrives on t2#3767",
      "w1 hears t2#4553",
      "w1 snoozes#7570",
      "w0 hears t2#5057",
      "w0 pins#12855",
      "w0 keeps#7066",
      "online#66846",
      "w1 duplicated#530",
      "w1 reloads#17361",
      "w0 loads its config#45660",
      "store open fails#10995",
      "storage full#8225",
      "w0 hears t2#8700",
      "server refuses c4:notes#14960",
      "server takes c1#15565",
      "reply c4:notes#22110",
      "storage recovers#7180",
      "w0 reloads#3657",
      "a moment passes#793",
      "new request",
    ],
  },
  {
    name: "an offline pick behind an unstored landing does not hide the request's elsewhere outcome",
    rule: "elsewhere",
    threads: 3,
    script: [
      "new request#58521",
      "new request",
      "w0 hears t2#13703",
      "w0 hears t1#42841",
      "new request#61715",
      "w0 hears detail t1#48140",
      "offline#98870",
      "new request",
      "new request#107986",
      "new request#25668",
      "w0 picks B in r1#25836",
      "new request#173201",
      "w1 duplicated#22684",
      "w0 hears t1",
      "online#4027",
      "w0 loads its config#79331",
      "store open fails#20507",
      "w0 hears t2",
      "w0 hears t3#5026",
      "w0 hears detail t1",
      "server takes c1",
      "offline#14908",
      "reply c1#55647",
      "w0 picks B in r1#22299",
      "w0 hears t1#3080",
      "w0 hears detail t1",
    ],
  },
  {
    name: "a direct reply moved to the outbox advances when it lands",
    rule: "moves",
    threads: 3,
    script: [
      "a reply arrives on t1#4223",
      "w0 hears t3#5386",
      "w0 hears t1#2027",
      "w0 pins#3527",
      "w0 sends the dock#7346",
      "time passes#6455",
    ],
  },
  {
    name: "a failed queueing never jumps behind a take-back in retryStore",
    rule: "once",
    threads: 1,
    script: [
      "store open fails#21341",
      "new request",
      "new request#229333",
      "w1 duplicated#2410",
      "w0 hears t1#26808",
      "offline#65982",
      "new request",
      "new request",
      "w0 hears detail t1#51010",
      "new request",
      "w0's store falls behind#11766",
      "new request#1686",
      "w0 picks A in r2#12307",
      "w0 number key#1448",
      "new request",
      "w0's store keeps up#12069",
      "w0 hears t1",
    ],
  },
  {
    name: "a stale-snapshot window adopting a settle while the store fails waits for the store",
    rule: "pins",
    threads: 3,
    script: [
      "a reply arrives on t2#826",
      "offline#242559",
      "online#127440",
      "w0 hears t3#13574",
      "w1 loads its config#62038",
      "w1 hears t2#32295",
      "w1 pins#1459",
      "w1 done#2082",
      "store open fails#9811",
      "server refuses c3:notes#19175",
      "reply c3:notes#1323",
      "w0 duplicated#17882",
      "w0 hears t2#39651",
      "w0 takes a stale copy of a hand-off#16386",
      "new request",
    ],
  },
  {
    name: "a timed-out queueing does not send locally while another window sends it from the store",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "w0's store falls behind",
      "w0 done",
      "w0's store commits a change after its bound",
      "w1 hears storage",
    ],
  },
  {
    name: "a refused entry dropped by a later action before reload on a failing store is not handed off untried",
    rule: "once",
    threads: 1,
    script: [
      "storage full#5630",
      "offline#29584",
      "an open item arrives on t1#14745",
      "w0 hears t1#57398",
      "w0 types#23599",
      "w0 sends the dock#22664",
      "online#102764",
      "w0 loads its config#20377",
      "server refuses c4#4038",
      "w1 loads its config#5083",
      "w1 hears t1#173415",
      "reply c4#13269",
      "w0 snoozes briefly#13024",
      "w0 reloads#282",
      "new request",
    ],
  },
  {
    name: "a local take-back on a failing store does not hand off its queue and take-back on reload",
    rule: "pins",
    threads: 1,
    script: [
      "new request",
      "w1 hears t1#87492",
      "w0 hears t1#72783",
      "offline#7912",
      "store open fails#10232",
      "w1 reloads#11076",
      "w0 pins#21452",
      "t1 archived#8509",
      "w0 sends the dock#11723",
      "w0 takes back c3#30438",
      "w0 reloads#3912",
      "new request",
    ],
  },
  {
    name: "a refused pins-only message dropped on settle records its refusal in gone so Zen does not advance",
    rule: "moves",
    threads: 3,
    script: [
      "t3 archived#7347",
      "offline#20619",
      "a reply arrives on t1#2845",
      "w0 hears t1#12331",
      "online#177551",
      "w0 pins#14218",
      "w0 sends the dock#13265",
      "server refuses c2#25024",
      "c2 is not confirmed in time#3047",
      "a reply arrives on t2#966",
    ],
  },
  {
    name: "a locally replaced answer whose replacement was taken back is not handed off on close",
    rule: "once",
    threads: 1,
    script: [
      "an open item arrives on t1#29081",
      "a reply arrives on t1#8278",
      "storage full#9305",
      "w0 hears t1#36987",
      "offline#56038",
      "t1 deleted#13999",
      "w0 hears t1#11773",
      "new request#1005",
      "w0's store falls behind#31",
      "w0 hears detail t1#60180",
      "w0 picks A in r1#9816",
      "w0 picks B in r1#9707",
      "w0's store keeps up#2461",
      "w0 types#14104",
      "w0 picks B in r1#6987",
      "storage recovers#14069",
      "w1 duplicated#8490",
      "new request",
    ],
  },
  {
    name: "an adopted take-back waits for the store even when adopted alongside its queue on a full store",
    rule: "pins",
    threads: 2,
    script: [
      "w0 hears t1#34875",
      "w0 hears t2#28279",
      "w1 hears t2#41646",
      "w1 hears t1#163503",
      "new request#5011",
      "w1 hears t2#63786",
      "w0 hears t2#6620",
      "w1's store falls behind#1426",
      "w1 snoozes#14010",
      "w0's store falls behind#6664",
      "storage full#9868",
      "new request",
      "offline#14550",
      "t2 archived#1474",
      "w0 snoozes briefly#29286",
      "w1 pins#9791",
      "w0's store keeps up#5833",
      "w1 sends the dock#4348",
      "w0 hears t2#23963",
      "w1 hears t1#22515",
      "w1 takes back c5#20968",
      "w1 reloads#5542",
      "w1 hears t1#16814",
      "w0 takes a stale copy of a hand-off#14125",
      "w0 duplicated#12226",
      "w1 takes a stale copy of a hand-off#12052",
      "w0 reloads#4093",
    ],
  },
  {
    name: "orphaned notes whose answer was already settled refused locally on a full store do not return pins twice on retryStore",
    rule: "pins",
    threads: 1,
    script: [
      "storage full#22056",
      "new request#948",
      "w0 hears t1#26915",
      "w1 hears t1#85559",
      "a reply arrives on t1#6169",
      "w1 hears detail t1#41031",
      "offline#33906",
      "w1 number key#2428",
      "w0 snoozes#22494",
      "w0 hears detail t1#4579",
      "r1 answered elsewhere#11524",
      "w1 pins#3208",
      "w0 number key#899",
      "new request",
    ],
  },
  {
    name: "follow-up notes whose answer already settled ok locally are not orphaned on retryStore while in flight",
    rule: "pins",
    threads: 2,
    script: [
      "t1 deleted#11619",
      "a reply arrives on t2#16382",
      "w1 hears t2#35956",
      "w1's store falls behind#9352",
      "an open item arrives on t2#12304",
      "w1 snoozes#9648",
      "store open fails#16278",
      "w1 reloads#17782",
      "w1 hears t1#3262",
      "new request#11653",
      "w0 hears t2#72820",
      "w0 hears detail t2#57292",
      "w0 pins#8124",
      "w1 hears t2#91345",
      "offline#81663",
      "w1 hears detail t2#40661",
      "online#122613",
      "w1 snoozes briefly#8723",
      "w0 snoozes briefly#9170",
      "offline",
      "w0 hears t1#20712",
      "w0 picks A in r1#7316",
      "w1 number key#2377",
      "new request",
    ],
  },
  {
    name: "an answer queued in a timed-out write that another window sent does not show answered elsewhere after replacement and take-back",
    rule: "elsewhere",
    threads: 3,
    script: [
      "new request#102622",
      "w0 hears t2#5391",
      "w0 hears t1#67170",
      "w0 hears detail t2#34305",
      "offline#61592",
      "online#48511",
      "w0 hears t3#119795",
      "w0's store falls behind#682",
      "w0 loads its config#38709",
      "new request",
      "offline#77911",
      "w0 hears t1#35907",
      "w0 picks B in r1#13421",
      "new request",
      "new request",
      "online#53926",
      "w0 picks A in r1#38718",
      "w0's store commits a change after its bound#10167",
      "new request",
      "time passes#19013",
      "w1 reloads#8925",
      "w0 loads its config#34546",
      "w0 number key#29077",
      "new request",
      "new request",
      "w1 loads its config#91089",
      "server takes c1#7016",
      "w0 picks B in r1#9786",
      "w0 hears detail t2#11537",
    ],
  },
  {
    name: "settling one window's refused answer does not drop another window's follow-up notes for the same request",
    rule: "pins",
    threads: 1,
    script: [
      "store open fails#2038",
      "an open item arrives on t1#13722",
      "w0 hears t1#17005",
      "w1 hears t1#76940",
      "new request#8889",
      "w1 hears detail t1#441",
      "offline#54065",
      "w1 hears t1#33067",
      "w0 hears detail t1#2818",
      "w0 hears t1#8968",
      "w1 types#12827",
      "w1 picks A in r1#2262",
      "guest writes on t1#9177",
      "online#101690",
      "w0 pins#4001",
      "new request",
      "offline#53993",
      "w0 picks B in r1#2225",
      "w0's store falls behind#16133",
      "t1 archived#11004",
      "time passes#2859",
    ],
  },
  {
    name: "orphaned notes whose answer was already taken back locally on a failing store do not return pins twice on retryStore",
    rule: "pins",
    threads: 2,
    script: [
      "t1 deleted#11619",
      "a reply arrives on t2#16382",
      "w1 hears t2#35956",
      "w1's store falls behind#9352",
      "an open item arrives on t2#12304",
      "w1 snoozes#9648",
      "store open fails#16278",
      "w1 reloads#17782",
      "w1 hears t1#3262",
      "new request#11653",
      "offline#47949",
      "w0 hears t2#72820",
      "w0 hears detail t2#57292",
      "w0 pins#8124",
      "w1 hears t2#91345",
      "w0 picks A in r1#5157",
      "store open recovers#8128",
      "w1 hears detail t2#10358",
      "w1 picks B in r1#10171",
      "w0 duplicated#6706",
      "w0 picks A in r1#1945",
      "new request",
    ],
  },
  {
    name: "R11: a page back from the back-forward cache takes its own hand-off",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "offline",
      "w0 types",
      "w0 sends the dock",
      "online",
      "w0 loads its config",
      "server refuses c3",
      "store open fails",
      "reply c3",
      "w0 goes back and forward",
      "store open recovers",
      "time passes",
    ],
  },
  {
    name: "R11: a hand-off taken from the back-forward cache keeps its view of receipts",
    rule: "once",
    threads: 2,
    script: [
      "store open fails#19512",
      "a reply arrives on t2#5939",
      "w0 hears t2#1606",
      "w0 snoozes#13869",
      "w1 hears t2#30679",
      "w0 goes back and forward#261",
      "w1 pins#27267",
      "w1 hears t1#7691",
      "w0 hears t1#16848",
      "w1 hears detail t2#23533",
      "w1 goes back and forward#20367",
    ],
  },
  {
    name: "R11: a reply still out when another page took the hand-off goes from that page only",
    rule: "once",
    threads: 3,
    script: [
      "an open item arrives on t3#3465",
      "w0 hears t3#36641",
      "w0 types#1000",
      "w0 sends the dock#1030",
      "w0 next#21551",
      "w0 goes back and forward#8575",
    ],
  },
  {
    name: "R11: a take-back the other window finishes for a page in the cache counts as taken back",
    rule: "once",
    threads: 3,
    script: [
      "new request#81589",
      "offline#140746",
      "new request",
      "new request#37055",
      "new request#208855",
      "new request",
      "new request",
      "new request",
      "online#227420",
      "w0's store falls behind#18472",
      "w0 hears t2#86849",
      "w0 hears t1",
      "w0 hears t3",
      "w0 hears detail t2",
      "offline",
      "w0 number key#5415",
      "w0 picks B in r1#22316",
      "w0's store commits a change after its bound#20281",
      "storage full#8898",
      "w0 hears storage",
      "storage recovers#15526",
      "w0 goes back and forward#19781",
    ],
  },
  {
    name: "R11: a stale copy of a hand-off taken back from the cache sends nothing twice",
    rule: "once",
    threads: 3,
    script: [
      "a reply arrives on t3#6454",
      "w0's store falls behind#7484",
      "w0 hears t3#14435",
      "store open fails#5719",
      "w0 types#15642",
      "w0 pins#333",
      "w0's store keeps up#10233",
      "w0 sends the dock#14247",
      "w0 goes back and forward#4035",
      "w0 takes a stale copy of a hand-off#148",
      "new request",
      "new request",
      "new request",
      "new request",
      "new request",
      "w0 hears t2#1988",
    ],
  },
  {
    name: "R11: an answer given again after the hand-off was taken outlasts a stale copy of the first",
    rule: "once",
    threads: 1,
    script: [
      "new request#120056",
      "w0 hears t1#156772",
      "w0 hears detail t1#50314",
      "store open fails#5450",
      "new request#244899",
      "offline#54694",
      "w0 number key#44052",
      "new request",
      "new request",
      "new request",
      "new request#6093",
      "new request",
      "w0 goes back and forward#15011",
      "w0 number key#48996",
      "w0 reloads#1201",
      "w0 hears t1",
      "w0 hears detail t1",
      "w1 duplicated#6615",
      "w1 reloads#2995",
      "w0 takes a stale copy of a hand-off#13352",
      "w1 duplicated#17507",
    ],
  },
  {
    name: "R11: the other window takes the hand-off while the page is in the back-forward cache",
    rule: "once",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "offline",
      "w0 types",
      "w0 sends the dock",
      "online",
      "w0 loads its config",
      "server refuses c3",
      "store open fails",
      "reply c3",
      "w0 goes back and forward#1",
      "store open recovers",
      "time passes",
    ],
  },
  {
    name: "R11: a pick given again after a reload, both handed to the other window",
    rule: "elsewhere",
    threads: 2,
    script: [
      "new request#184292",
      "new request#10094",
      "new request#110785",
      "new request#171601",
      "new request#216485",
      "new request#209299",
      "w0 hears t1#10249",
      "new request#60441",
      "w0 hears t2",
      "w0 hears detail t1",
      "offline",
      "store open fails#20918",
      "w0 picks A in r2#26782",
      "w1 duplicated#7749",
      "w0 goes back and forward#7303",
      "online#1781",
      "w0 reloads#15411",
      "w0 hears t1",
      "offline#9337",
      "w0 hears detail t1#140653",
      "w0 number key#20178",
      "w0 goes back and forward#14145",
      "w0 hears t2",
    ],
  },
  {
    name: "R11: notes taken back after the other window took their hand-off, then a reload",
    rule: "pins",
    threads: 3,
    script: [
      "a reply arrives on t1#11184",
      "w0 hears t1#56055",
      "store open fails#4276",
      "w0 pins#684",
      "offline#95866",
      "new request",
      "w0 sends the dock#12254",
      "w0 hears t1#29552",
      "w1 hears t1#18788",
      "w0 goes back and forward#5957",
      "w0 hears detail t1#31856",
      "w0 takes back c3#8644",
      "w0 reloads#4949",
      "new request",
    ],
  },
  {
    name: "R11: a refused reply moved past before the store ran its end, then the page is replaced",
    rule: "once",
    threads: 2,
    script: [
      "store open fails#5835",
      "t2 deleted#8812",
      "offline#136843",
      "new request#6988",
      "w1's store falls behind#15800",
      "online#244035",
      "w1 hears t1#52380",
      "offline#25982",
      "w0 hears t2#37781",
      "w1 pins#36655",
      "w1 sends the dock#18262",
      "w0 hears t1#52377",
      "w0 types#5719",
      "w0 sends the dock#21548",
      "subagent asks on t2#8044",
      "online#77454",
      "t1 archived#2396",
      "w0 hears t1#12051",
      "w1 hears detail t1#8881",
      "w0's store falls behind#3222",
      "w1 hears t2#3495",
      "w1 hears t1#7836",
      "w0 loads its config#27871",
      "store open recovers#9138",
      "w1 loads its config#4241",
      "server takes c6#13662",
      "w0 hears detail t1#81998",
      "w0 pins#7960",
      "w0 hears t2#154997",
      "a moment passes#14222",
      "new request",
      "reply c6#1406",
      "w0 next#4154",
      "w0 duplicated#241",
      "w1 duplicated#9978",
    ],
  },
  {
    name: "R11: an answer sent from memory while the store was full, a stale hand-off copy before it",
    rule: "elsewhere",
    threads: 2,
    script: [
      "new request#14484",
      "offline#174373",
      "new request",
      "online#5557",
      "w0 hears t1#114141",
      "w1 loads its config#980",
      "new request#4276",
      "offline#4544",
      "storage full#17980",
      "w0 hears detail t1#30826",
      "w0 number key#12520",
      "w0 reloads#9116",
      "new request#474",
      "new request#192050",
      "w0 hears t1#35562",
      "online#72137",
      "w0 hears detail t1#74845",
      "new request",
      "w1 takes a stale copy of a hand-off#5607",
      "new request",
      "w0 loads its config#10620",
      "w0 picks A in r5#1961",
      "server takes c2#25022",
      "c2 is not confirmed in time#43843",
      "w0 picks A in r1#4381",
      "w0 approves r2#11942",
      "server accepts c3, the request stays#14054",
      "w0 hears t1",
    ],
  },
  {
    name: "R11: a pick replaced and taken back in another window while this one's queueing is uncertain",
    rule: "elsewhere",
    threads: 1,
    script: [
      "new request#1366",
      "w0's store falls behind#8810",
      "w0 hears t1#43798",
      "w0 hears detail t1#22435",
      "offline#84176",
      "w1 hears t1#93382",
      "w1 hears detail t1#67283",
      "w0 picks B in r1#4148",
      "w1 picks A in r1#18408",
      "w0's store commits a change after its bound#11674",
      "w1 picks A in r1#13719",
      "r1 answered elsewhere#3053",
      "w0 goes back and forward#1396",
      "w0 hears detail t1#30018",
    ],
  },
  {
    name: "R11: a pick handed back after this page replaced it, then a reload",
    rule: "once",
    threads: 3,
    script: [
      "new request",
      "new request",
      "new request#67810",
      "offline#3578",
      "store open fails#10634",
      "w0 hears t2#46168",
      "w0 hears detail t2#24236",
      "w0 picks B in r3#68",
      "w0 goes back and forward#2473",
      "new request",
      "new request#22713",
      "new request",
      "new request",
      "w0 hears t1",
      "w0 picks A in r3#27354",
      "w0 hears t3",
      "w1 goes back and forward#22823",
      "w0 number key#42410",
      "w0 reloads#7141",
      "w0 hears t1",
    ],
  },
  {
    name: "R11: a reply sent online, handed to another page by the back-forward cache, lands from there",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1",
      "w0 hears t1",
      "w0 pins",
      "w1 hears t1",
      "offline",
      "online",
      "w0 sends the dock",
      "w0 goes back and forward#3997",
      "time passes",
    ],
  },
  {
    name: "R11: a handed on reply waits while a new request on its thread changes the item",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1#21628",
      "w0 hears t1#25260",
      "w0 pins#7327",
      "offline#127832",
      "w1 hears t1#57031",
      "online#110319",
      "w0 sends the dock#6946",
      "w0 goes back and forward#3997",
      "subagent asks on t1#8189",
    ],
  },
  {
    name: "R11: another window's notes are not moved onto this window's replacement answer",
    rule: "pins",
    threads: 2,
    script: [
      "storage full#10095",
      "offline#126306",
      "new request#3702",
      "w0 hears t2#3082",
      "w1 hears t1#22345",
      "w1 hears detail t1#44328",
      "w1 pins#3621",
      "subagent asks on t2#1954",
      "w0 hears t1#8139",
      "w1 number key#8802",
      "storage recovers#11041",
      "an open item arrives on t1#1658",
      "store open fails#9766",
      "w1 goes back and forward#13083",
      "w0 hears detail t1#5560",
      "w0 picks A in r1#718",
      "new request",
    ],
  },
  {
    name: "R11: a replacement the store refused goes with the hand-off, so a later pick ends it",
    rule: "once",
    threads: 3,
    script: [
      "new request#92002",
      "new request",
      "new request#1642",
      "new request#140146",
      "offline#87282",
      "new request#156511",
      "w0 hears t1#27303",
      "new request",
      "online#138253",
      "w0 hears detail t1#28244",
      "new request#154699",
      "w1 duplicated#9808",
      "w0 hears t2#21826",
      "w0 hears t1",
      "w0 hears t3#117339",
      "w0 hears detail t2#1077",
      "offline",
      "w0 picks A in r3#9779",
      "storage full#1746",
      "w0 picks B in r3#1811",
      "w1's store falls behind#11676",
      "storage recovers#6763",
      "w0 goes back and forward#10579",
      "w0 picks A in r3#8257",
      "w1's store keeps up#23202",
      "w0 hears storage",
    ],
  },
  {
    name: "R11: a reply still out when an open item changes its card, then handed on",
    rule: "moves",
    threads: 1,
    script: [
      "a reply arrives on t1#21628",
      "w0 hears t1#25260",
      "w0 pins#7327",
      "w1 hears t1#57031",
      "offline#90979",
      "online#110299",
      "w0 sends the dock#6946",
      "an open item arrives on t1#7032",
      "w0 hears t1#34432",
      "w0 goes back and forward#3997",
      "new request",
    ],
  },
  {
    name: "R11: notes handed on and then refused here are moved by the page that took them only",
    rule: "pins",
    threads: 2,
    script: [
      "storage full#10095",
      "offline#126306",
      "new request#3702",
      "w0 hears t2#3082",
      "w1 hears t1#22345",
      "w1 hears detail t1#44328",
      "w1 pins#3621",
      "subagent asks on t2#1954",
      "w0 hears t1#8139",
      "w1 number key#8802",
      "storage recovers#11041",
      "store open fails#9766",
      "w1 goes back and forward#13083",
      "w1 picks B in r1#4569",
      "w0 hears detail t1#1891",
      "new request",
      "w0 number key#7046",
      "new request",
    ],
  },
  {
    name: "R11: an end handed on before this window's claim stops its send",
    rule: "once",
    threads: 1,
    script: [
      "offline#4693",
      "new request#57732",
      "new request#105043",
      "new request#210659",
      "new request",
      "new request",
      "new request",
      "new request",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 picks A in r1#14383",
      "online",
      "w1 duplicated#3757",
      "w0 hears t1",
      "w0 loads its config#31487",
      "w0 duplicated#7517",
      "offline#18151",
      "store open fails#24046",
      "server takes c1#12914",
      "reply c1#6947",
      "store open recovers#4729",
      "w0 hears detail t1#140943",
      "store open fails#13741",
      "w0 hears t1",
      "w1 duplicated#17532",
      "online#44543",
      "w1 loads its config#2210",
      "time passes#11861",
      "w0 goes back and forward#8579",
      "w0 hears t1",
    ],
  },
  {
    name: "R11: pins after an answer this page handed on do not loop through the store",
    rule: "once",
    threads: 2,
    script: [
      "offline#168507",
      "online#168542",
      "new request#7742",
      "w1 hears t1#33329",
      "offline#51445",
      "store open fails#1489",
      "new request#8170",
      "w1 hears detail t1#20609",
      "w1 picks A in r2#16996",
      "r2 cancelled#6965",
      "w1 goes back and forward#2783",
      "w1 pins#5833",
    ],
  },
  {
    name: "R11: an answer and notes handed back to the page that gave them",
    rule: "pins",
    threads: 2,
    script: [
      "storage full#10095",
      "offline#126306",
      "new request#3702",
      "w0 hears t2#3082",
      "w1 hears t1#22345",
      "w1 hears detail t1#44328",
      "w1 pins#3621",
      "subagent asks on t2#1954",
      "w0 hears t1#8139",
      "w1 number key#8802",
      "storage recovers#11041",
      "store open fails#9766",
      "w1 goes back and forward#13083",
      "w0 hears detail t1#9267",
      "w0's store falls behind#588",
      "w1 hears t2#29462",
      "w0 hears t2#2804",
      "w0 snoozes#10007",
      "w0 goes back and forward#9355",
      "w0 picks A in r1#17682",
    ],
  },
  {
    name: "R11: notes taken back while their copy comes back from another page",
    rule: "pins",
    threads: 2,
    script: [
      "storage full#10095",
      "offline#126306",
      "new request#3702",
      "w0 hears t2#3082",
      "w1 hears t1#22345",
      "w1 hears detail t1#44328",
      "w1 pins#3621",
      "subagent asks on t2#1954",
      "w0 hears t1#8139",
      "w1 number key#8802",
      "storage recovers#11041",
      "store open fails#9766",
      "w1 goes back and forward#13083",
      "w0 hears t2#16735",
      "w1 takes back c4#755",
      "w1 hears t2#29462",
      "w0 hears detail t1#2804",
      "w0 goes back and forward#9355",
      "new request",
    ],
  },
  {
    name: "R11: notes taken back here after another page took them waits for the store",
    rule: "once",
    threads: 2,
    script: [
      "storage full#10095",
      "offline#126306",
      "new request#3702",
      "w0 hears t2#3082",
      "w1 hears t1#22345",
      "w1 hears detail t1#44328",
      "w1 pins#3621",
      "subagent asks on t2#1954",
      "w0 hears t1#8139",
      "w1 number key#8802",
      "storage recovers#11041",
      "store open fails#9766",
      "w1 goes back and forward#13083",
      "w1 number key#3571",
      "w1 takes back c5#755",
      "t1 archived#4133",
      "new request",
    ],
  },
  {
    name: "R11: another window's answer and notes replaced here before a reload",
    rule: "pins",
    threads: 2,
    script: [
      "storage full#10095",
      "offline#126306",
      "new request#3702",
      "w0 hears t2#3082",
      "w1 hears t1#22345",
      "w1 hears detail t1#44328",
      "w1 pins#3621",
      "subagent asks on t2#1954",
      "w0 hears t1#8139",
      "w1 number key#8802",
      "storage recovers#11041",
      "store open fails#9766",
      "w1 goes back and forward#13083",
      "a reply arrives on t2#2098",
      "w0 hears t2#16735",
      "w0 hears detail t1#4163",
      "w0 picks B in r1#5892",
      "w1 hears t2#2804",
      "w0 reloads#9209",
      "new request",
    ],
  },
  {
    name: "R11: a landing whose end died with a page that could not hand it on goes again",
    rule: "once",
    threads: 1,
    script: [
      "offline#4693",
      "new request#57732",
      "new request#105043",
      "new request#210659",
      "new request",
      "new request",
      "new request",
      "new request",
      "w0 hears t1",
      "w0 hears detail t1",
      "w0 picks A in r1#14383",
      "online",
      "w1 duplicated#3757",
      "w0 hears t1",
      "w0 loads its config#31487",
      "w0 duplicated#7517",
      "offline#18151",
      "store open fails#24046",
      "server takes c1#12914",
      "reply c1#6947",
      "store open recovers#4729",
      "w0 hears detail t1#140943",
      "store open fails#13741",
      "w0 hears t1",
      "w1 duplicated#17532",
      "online#44543",
      "w1 loads its config#2210",
      "time passes#11861",
      "w0 hears t1",
      "w0 goes back and forward#8579",
      "w0 hears detail t1",
      "storage full#4414",
      "w0 duplicated#13960",
    ],
  },
  {
    name: "R11: an answer replaced here stays out of the store when a stale hand-off copy brings it",
    rule: "once",
    threads: 2,
    script: [
      "new request#243983",
      "new request#16219",
      "new request#128181",
      "offline#161468",
      "new request#98363",
      "new request#66837",
      "new request#28461",
      "online#85453",
      "new request#219866",
      "w0 hears t1",
      "w0 hears t2",
      "store open fails#26467",
      "w0 hears detail t1",
      "offline",
      "w0 picks B in r7#18169",
      "w0 goes back and forward#6993",
      "w0 picks A in r7#6518",
      "w0 picks A in r7#71336",
      "w1 goes back and forward#7319",
      "w1 duplicated#7006",
      "w0 takes a stale copy of a hand-off#10508",
      "w0 hears t1",
    ],
  },
  {
    name: "R11: a take-back of an answer handed on keeps its late copy out of the store",
    rule: "once",
    threads: 2,
    script: [
      "new request#13224",
      "offline#44367",
      "new request#12248",
      "new request#158110",
      "w0 hears t1#101648",
      "new request#5603",
      "new request#95909",
      "w0 hears detail t1#22002",
      "new request#97439",
      "new request#160287",
      "w0 hears t2",
      "w0 picks B in r3#12092",
      "store open fails#21816",
      "w0 picks A in r3#20939",
      "w0 goes back and forward#11581",
      "w0 picks A in r3#10789",
      "online",
    ],
  },
  {
    name: "R11: the same when the store holds an older answer for the request",
    rule: "once",
    threads: 2,
    script: [
      "new request",
      "offline#228081",
      "new request",
      "new request#213009",
      "online#18162",
      "w0 hears t2#70243",
      "new request",
      "new request",
      "w0 hears detail t2#39774",
      "new request",
      "w0 hears t1#126583",
      "offline#3152",
      "new request#23055",
      "w0 hears detail t2#83097",
      "w0 picks A in r3#15127",
      "store open fails#8252",
      "w0 number key#16591",
      "w0 hears t2",
      "w0 goes back and forward#3767",
      "w0 picks B in r3#42599",
      "online",
    ],
  },
  {
    name: "R11: an answer sent from memory and replaced while another tab copies this one",
    rule: "once",
    threads: 1,
    script: [
      "store open fails#13162",
      "new request#135066",
      "w0 hears t1#14299",
      "w0 hears detail t1#16861",
      "offline#28810",
      "w0 picks A in r1#8575",
      "new request",
      "w1 duplicated#3892",
      "w0 hears t1#104505",
      "w0 hears detail t1#107969",
      "w0 picks A in r1#28775",
      "w0 goes back and forward#14333",
      "w0 picks A in r1#29577",
      "new request",
    ],
  },
  {
    name: "R11: a pick by number key replaced after a duplicate, then the back-forward cache",
    rule: "once",
    threads: 1,
    script: [
      "new request#18984",
      "offline#235084",
      "w0 hears t1#18765",
      "store open fails#3516",
      "new request#74406",
      "w0 hears detail t1#38015",
      "w0 number key#17515",
      "w1 duplicated#11059",
      "w0 hears t1#27303",
      "w0 hears detail t1#168027",
      "new request",
      "w0 number key#1959",
      "w0 goes back and forward#14639",
      "w0 picks A in r2#7469",
      "new request",
    ],
  },
  {
    name: "R11: notes taken back after a stale copy of their own hand-off came back",
    rule: "pins",
    threads: 2,
    script: [
      "storage full#10095",
      "offline#126306",
      "new request#3702",
      "w0 hears t2#3082",
      "w1 hears t1#22345",
      "w1 hears detail t1#44328",
      "w1 pins#3621",
      "w1 sends the dock#3198",
      "w0 hears t1#57733",
      "storage recovers#11041",
      "store open fails#9766",
      "w1 goes back and forward#13083",
      "w1 takes a stale copy of a hand-off#1985",
      "w1 picks B in r1#234",
      "w1 hears t2#25102",
      "w0 hears detail t1#8326",
      "an open item arrives on t2#4641",
      "w1 hears t2#29462",
      "w0 hears t2#2804",
      "w1 takes back c3#7565",
      "new request",
    ],
  },
  {
    name: "R11: a take-back handed on ends the notes it took back with it",
    rule: "pins",
    threads: 2,
    script: [
      "storage full#10095",
      "offline#126306",
      "new request#3702",
      "w0 hears t2#3082",
      "w1 hears t1#22345",
      "w1 hears detail t1#44328",
      "w1 pins#3621",
      "subagent asks on t2#1954",
      "w0 hears t1#8139",
      "w1 number key#8802",
      "storage recovers#11041",
      "store open fails#9766",
      "w1 goes back and forward#13083",
      "w0 pins#1292",
      "w0 reloads#366",
      "w1 picks A in r1#5483",
      "w0 duplicated#1065",
      "store open recovers#8081",
      "w0 duplicated#607",
      "w1 hears t2#9530",
      "new request",
    ],
  },
  {
    name: "R11: a claim answered after a handed on end dropped the entry sends nothing",
    rule: "once",
    threads: 2,
    script: [
      "w0 hears t1#37840",
      "w1 hears t1#7382",
      "offline#281158",
      "an open item arrives on t1#3628",
      "w1 hears t1#72361",
      "online#154304",
      "new request#11542",
      "w1 snoozes briefly#7135",
      "w0 hears t1#41967",
      "w0's store falls behind#13012",
      "w1 loads its config#25251",
      "w0 loads its config#29488",
      "w1 hears t1#7185",
      "w1 snoozes#7542",
      "w0 snoozes briefly#15598",
      "w1 next#14692",
      "w0 hears detail t1#58289",
      "w0 hears storage#5992",
      "server takes c4#14671",
      "w0 reloads#107",
      "new request#6328",
      "w1's store falls behind#8860",
      "w1 undoes the snooze of t1#8455",
      "w0 loads its config#20271",
      "w1 hears detail t1#25714",
      "w0 hears t1#37667",
      "reply c4#29089",
      "w0 next#9479",
      "store open fails#8961",
      "w1 reloads#8862",
      "time passes#8379",
      "w1 goes back and forward#8593",
      "new request",
    ],
  },
  {
    name: "R11: an answer handed on whose hand-off died with its page leaves its request unknown here",
    rule: "elsewhere",
    threads: 1,
    script: [
      "new request#29970",
      "new request#107877",
      "storage full#4992",
      "new request#212236",
      "new request#197939",
      "offline#13841",
      "online#219118",
      "w0 hears t1#82398",
      "offline#44533",
      "w0 hears detail t1#205046",
      "online#207238",
      "w0 picks A in r3#5166",
      "w1 duplicated#20823",
      "w0 hears t1#213690",
      "new request#209678",
      "new request#12508",
      "w0 hears detail t1#83800",
      "w0 approves r1#2322",
      "storage recovers#7731",
      "offline#7289",
      "w0 picks A in r5#9012",
      "w1 duplicated#20204",
      "w0 hears t1#199467",
      "server takes c2#9098",
      "w0 hears detail t1#60141",
      "store open fails#1511",
      "w0 picks A in r5#4307",
      "online#199218",
      "offline#105665",
      "w0 picks A in r6#12180",
      "w0 picks A in r6#16317",
      "w0 goes back and forward#11631",
      "storage full#8679",
      "w0 duplicated#425",
    ],
  },
  {
    name: "R11: an answer that landed while the store refused its end is not sent again after the back-forward cache",
    rule: "once",
    threads: 1,
    script: [
      "new request#123024",
      "new request#49154",
      "new request#238774",
      "new request#186719",
      "new request#11031",
      "new request#552",
      "new request",
      "w0 hears t1",
      "w0 hears detail t1",
      "offline",
      "store open fails#11908",
      "w0 picks A in r1#13018",
      "w0 picks B in r5#6701",
      "w0 number key#3680",
      "online",
      "w0 loads its config#61800",
      "server takes c3#12805",
      "reply c3#5617",
      "time passes#11630",
      "w0 goes back and forward#11851",
      "w1 goes back and forward#15035",
    ],
  },
];

describe("Zen model regressions", () => {
  it.each(REGRESSIONS)("$rule: $name", ({ rule, threads, script }) => {
    const { failure, missing } = run(threads, { script }, new Set([rule]));
    if (missing !== undefined) throw new Error(missing);
    if (failure !== null) throw new Error(failure);
  });
});

describe("Zen Round 9 invariants", () => {
  const makeReplyQueue = (world: World, withOpenItem = false) => {
    const th = world.threads.get("t1")!;
    th.runMs = world.clock;
    if (withOpenItem) {
      th.openItemId = "oi-1";
      th.openItemClosed = false;
      th.openItemCreatedMs = world.clock;
    }
    hearShell(world, world.windows[0], "t1");
    hearShell(world, world.windows[1], "t1");
  };

  it("does not re-send an ok-settled Done with openItem when handed off from a failing store", () => {
    const world = fresh(1);
    connect(world);
    world.storeOpenFails = true;
    dispatch(world, world.windows[0], { type: "store-read-failed" });
    makeReplyQueue(world, true);

    dispatch(world, world.windows[0], { type: "done" });
    // W0 holds the entry only here and sends visit + close-item while IDB fails.
    while (world.rpcs.length > 0) {
      const rpc = world.rpcs.shift()!;
      take(world, rpc, false);
      dispatch(world, world.windows[0], { type: "sent", id: rpc.id, result: okResult });
    }
    expect(world.threads.get("t1")!.openItemClosed).toBe(true);

    // W0 closes before IDB recovers; W1 adopts the hand-off once IDB works.
    world.storeOpenFails = false;
    world.storageFull = false;
    const handed = zenHandOff(world.windows[0].machine);
    const sendsBefore = world.rpcs.length;
    dispatch(world, world.windows[1], { type: "adopt", ops: handed });
    expect(world.rpcs.length).toBe(sendsBefore);
    expect(world.violations).toEqual([]);
  });

  it("does not duplicate composer text or toast when handing off a refused entry already settled locally", () => {
    const world = fresh(1);
    connect(world);
    world.storageFull = true;
    world.online = false;
    connect(world);
    makeReplyQueue(world, false);

    dispatch(world, world.windows[0], { type: "dock-text", text: "typed-99" });
    dispatch(world, world.windows[0], { type: "dock-send" });
    // Connect while store still fails so W0 sends via ownOnlyHere and hears refusal.
    world.online = true;
    world.threads.get("t1")!.archived = true;
    connect(world);
    expect(world.rpcs.length).toBe(1);
    const rpc = world.rpcs.shift()!;
    take(world, rpc, false);
    dispatch(world, world.windows[0], { type: "sent", id: rpc.id, result: refusedResult });
    expect(world.composer).toEqual(["typed-99"]);
    expect(world.windows[0].toasts.filter((t) => t === "unsent").length).toBe(1);

    // W0 closes before IDB recovers; W1 adopts once IDB works. Refusal mark stays, no duplicate move/toast.
    world.storageFull = false;
    const handed = zenHandOff(world.windows[0].machine);
    dispatch(world, world.windows[1], { type: "adopt", ops: handed });
    expect(world.composer).toEqual(["typed-99"]);
    expect(world.windows[1].toasts.filter((t) => t === "unsent").length).toBe(0);
    expect([...world.store.values()].some((e) => e.settled?.outcome === "refused")).toBe(true);
    expect(world.violations).toEqual([]);
  });

  it("preserves take-back pins across a 3-window two-hop hand-off when W2 commits late", () => {
    let nextId = 1;
    const io = () => ({ now: START, newId: () => `c${nextId++}` });
    let storeEntries: Record<string, ZenOutboxEntry> = {};
    let storeGone: ZenOutboxGone = {};
    let storeReceipts: ZenOutboxReceipts = {};

    const step = (m: ZenMachine, event: ZenEvent) => zenReduce(m, event, io());

    // Set up W1 offline with a reply + pin, queue it, and commit the queue op to the store.
    const world = fresh(1);
    makeReplyQueue(world, false);
    const queue = heardQueue(world, world.windows[0]);
    const threads = threadInfo(world.windows[0], world);
    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, { type: "pin-mode", on: true }).state;
    w1 = step(w1, {
      type: "pin-add",
      pin: {
        id: "p1",
        page: "page",
        pageTitle: "Page",
        state: null,
        stateTitle: null,
        x: 1,
        y: 1,
        label: "<p1>",
      },
      active: true,
    }).state;
    const queued = step(w1, { type: "dock-send" });
    w1 = queued.state;
    const qStore = queued.effects.find((e) => e.type === "store")!;
    if (qStore.type !== "store") throw new Error("expected store effect");
    const qApplied = applyZenOutboxOps(storeEntries, qStore.ops, START, storeGone, storeReceipts);
    storeEntries = { ...qApplied.entries };
    storeGone = qApplied.gone;
    storeReceipts = qApplied.receipts;
    w1 = step(w1, {
      type: "stored",
      write: qStore.write,
      entries: storeEntries,
      gone: storeGone,
      receipts: storeReceipts,
      results: qApplied.results,
    }).state;

    // W1 takes back the queued entry, then closes before W1's take-back commits.
    const entryId = Object.keys(storeEntries)[0]!;
    w1 = step(w1, { type: "take-back", id: entryId }).state;
    const hop1 = zenHandOff(w1);

    // W2 adopts hop1, W2's transaction commits LATE (after 10 s bound), and W2 closes before retrying.
    let w2 = zenMachine("w2");
    w2 = step(w2, {
      type: "stored",
      write: null,
      entries: storeEntries,
      gone: storeGone,
      receipts: storeReceipts,
    }).state;
    const w2Adopted = step(w2, { type: "adopt", ops: hop1 });
    w2 = w2Adopted.state;
    const w2Store = w2Adopted.effects.find((e) => e.type === "store")!;
    if (w2Store.type !== "store") throw new Error("expected W2 store effect");
    const lateApplied = applyZenOutboxOps(
      storeEntries,
      w2Store.ops,
      START + 10_000,
      storeGone,
      storeReceipts,
    );
    storeEntries = { ...lateApplied.entries };
    storeGone = lateApplied.gone;
    storeReceipts = lateApplied.receipts;
    w2 = step(w2, { type: "store-failed", write: w2Store.write, uncertain: true }).state;
    const hop2 = zenHandOff(w2);

    // W3 adopts hop2 and transacts against the store; W3 must match W2's receipt and recover pin p1.
    let w3 = zenMachine("w3");
    w3 = step(w3, {
      type: "stored",
      write: null,
      entries: storeEntries,
      gone: storeGone,
      receipts: storeReceipts,
    }).state;
    const w3Adopted = step(w3, { type: "adopt", ops: hop2 });
    w3 = w3Adopted.state;
    const w3Store = w3Adopted.effects.find((e) => e.type === "store")!;
    if (w3Store.type !== "store") throw new Error("expected W3 store effect");
    const w3Applied = applyZenOutboxOps(
      storeEntries,
      w3Store.ops,
      START + 15_000,
      storeGone,
      storeReceipts,
    );
    w3 = step(w3, {
      type: "stored",
      write: w3Store.write,
      entries: w3Applied.entries,
      gone: w3Applied.gone,
      receipts: w3Applied.receipts,
      results: w3Applied.results,
    }).state;
    const pinsInW3 = Object.values(w3.pins).flatMap((set) => set.pins.map((p) => p.id));
    expect(pinsInW3).toContain("p1");
  });

  it("preserves refused-settle composer text across a 3-window two-hop hand-off when W2 commits late", () => {
    let nextId = 1;
    const io = () => ({ now: START, newId: () => `c${nextId++}` });
    let storeEntries: Record<string, ZenOutboxEntry> = {};
    let storeGone: ZenOutboxGone = {};
    let storeReceipts: ZenOutboxReceipts = {};

    const step = (m: ZenMachine, event: ZenEvent) => zenReduce(m, event, io());

    const world = fresh(1);
    makeReplyQueue(world, false);
    const queue = heardQueue(world, world.windows[0]);
    const threads = threadInfo(world.windows[0], world);
    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, { type: "dock-text", text: "typed-twohop" }).state;
    const queued = step(w1, { type: "dock-send" });
    w1 = queued.state;
    const qStore = queued.effects.find((e) => e.type === "store")!;
    if (qStore.type !== "store") throw new Error("expected store effect");
    const qApplied = applyZenOutboxOps(storeEntries, qStore.ops, START, storeGone, storeReceipts);
    storeEntries = { ...qApplied.entries };
    storeGone = qApplied.gone;
    storeReceipts = qApplied.receipts;
    w1 = step(w1, {
      type: "stored",
      write: qStore.write,
      entries: storeEntries,
      gone: storeGone,
      receipts: storeReceipts,
      results: qApplied.results,
    }).state;

    // W1 connects, claims and sends, hears refusal, then closes before settle commits.
    const online = step(w1, {
      type: "connected",
      environmentIds: new Set([ENV]),
      ready: new Set([ENV]),
    });
    w1 = online.state;
    const claimStore = online.effects.find((e) => e.type === "store")!;
    if (claimStore.type !== "store") throw new Error("expected claim store");
    const claimApplied = applyZenOutboxOps(
      storeEntries,
      claimStore.ops,
      START,
      storeGone,
      storeReceipts,
    );
    storeEntries = { ...claimApplied.entries };
    storeGone = claimApplied.gone;
    storeReceipts = claimApplied.receipts;
    const claimed = step(w1, {
      type: "stored",
      write: claimStore.write,
      entries: storeEntries,
      gone: storeGone,
      receipts: storeReceipts,
      results: claimApplied.results,
    });
    w1 = claimed.state;
    const sendEff = claimed.effects.find((e) => e.type === "send")!;
    if (sendEff.type !== "send") throw new Error("expected send effect");
    w1 = step(w1, { type: "sent", id: sendEff.id, result: refusedResult }).state;
    const hop1 = zenHandOff(w1);

    // W2 adopts hop1, commits LATE under W2's opId, hears store-failed(uncertain), and closes.
    let w2 = zenMachine("w2");
    w2 = step(w2, {
      type: "stored",
      write: null,
      entries: storeEntries,
      gone: storeGone,
      receipts: storeReceipts,
    }).state;
    const w2Adopted = step(w2, { type: "adopt", ops: hop1 });
    w2 = w2Adopted.state;
    const w2Store = w2Adopted.effects.find((e) => e.type === "store")!;
    if (w2Store.type !== "store") throw new Error("expected W2 store effect");
    const lateApplied = applyZenOutboxOps(
      storeEntries,
      w2Store.ops,
      START + 10_000,
      storeGone,
      storeReceipts,
    );
    storeEntries = { ...lateApplied.entries };
    storeGone = lateApplied.gone;
    storeReceipts = lateApplied.receipts;
    w2 = step(w2, { type: "store-failed", write: w2Store.write, uncertain: true }).state;
    const hop2 = zenHandOff(w2);

    // W3 adopts hop2, matches W2's receipt, and emits composer text once.
    let w3 = zenMachine("w3");
    w3 = step(w3, {
      type: "stored",
      write: null,
      entries: storeEntries,
      gone: storeGone,
      receipts: storeReceipts,
    }).state;
    const w3Adopted = step(w3, { type: "adopt", ops: hop2 });
    w3 = w3Adopted.state;
    const w3Store = w3Adopted.effects.find((e) => e.type === "store")!;
    if (w3Store.type !== "store") throw new Error("expected W3 store effect");
    const w3Applied = applyZenOutboxOps(
      storeEntries,
      w3Store.ops,
      START + 15_000,
      storeGone,
      storeReceipts,
    );
    const w3Settled = step(w3, {
      type: "stored",
      write: w3Store.write,
      entries: w3Applied.entries,
      gone: w3Applied.gone,
      receipts: w3Applied.receipts,
      results: w3Applied.results,
    });
    const moved = w3Settled.effects.filter((e) => e.type === "composer").map((e) => e.text);
    expect(moved).toEqual(["typed-twohop"]);
  });

  it("drops untrimmed dock text of an in-flight reply from zenDrafts and keeps edits made while in flight", () => {
    const world = fresh(1);
    connect(world);
    makeReplyQueue(world, false);
    const win = world.windows[0];
    const dockKey = zenCardView(win.machine).dockKey;

    dispatch(world, win, { type: "dock-text", text: "typed-1 " });
    dispatch(world, win, { type: "dock-send" });
    expect(world.rpcs.length).toBe(1);
    // Reload while in flight must not restore the untrimmed dock text as an unsent draft.
    expect(zenDrafts(win.machine).dock[dockKey]).toBeUndefined();

    // If the user types a new draft while the reply is in flight, settling must not erase it.
    dispatch(world, win, { type: "dock-text", text: "typed-2" });
    const rpc = world.rpcs.shift()!;
    take(world, rpc, false);
    dispatch(world, win, { type: "sent", id: rpc.id, result: okResult });
    expect(win.machine.dock[dockKey]).toBe("typed-2");
  });

  it("drops a refused pins-only message from IndexedDB instead of leaking it permanently", () => {
    const world = fresh(1);
    world.online = false;
    connect(world);
    makeReplyQueue(world, false);
    const win = world.windows[0];

    dispatch(world, win, { type: "pin-mode", on: true });
    dispatch(world, win, {
      type: "pin-add",
      pin: {
        id: "p1",
        page: "page",
        pageTitle: "Page",
        state: null,
        stateTitle: null,
        x: 1,
        y: 1,
        label: "<p1>",
      },
      active: true,
    });
    dispatch(world, win, { type: "dock-send" });
    expect(world.store.size).toBe(1);

    world.online = true;
    world.threads.get("t1")!.archived = true;
    connect(world);
    expect(world.rpcs.length).toBe(1);
    const rpc = world.rpcs.shift()!;
    take(world, rpc, false);
    dispatch(world, win, { type: "sent", id: rpc.id, result: refusedResult });

    expect(world.store.size).toBe(0);
    expect(world.composer.some((text) => text.includes("<p1>"))).toBe(true);
  });

  it("does not fire a send-failed error toast when a direct reply moves into the outbox on unknown outcome", () => {
    const world = fresh(1);
    connect(world);
    makeReplyQueue(world, false);
    const win = world.windows[0];

    dispatch(world, win, { type: "dock-text", text: "typed-1" });
    dispatch(world, win, { type: "dock-send" });
    expect(world.rpcs.length).toBe(1);
    const rpc = world.rpcs.shift()!;
    dispatch(world, win, { type: "sent", id: rpc.id, result: unconfirmedResult });

    expect(win.toasts).not.toContain("send-failed");
    expect(world.store.size).toBe(1);
  });

  it("hands off an unstored ok settle for an already-stored entry so a reloading page does not re-send it", () => {
    const world = fresh(1);
    connect(world);
    makeReplyQueue(world, true);

    // W0 stores Done (with openItem) in IDB and sends visit + close-item; then storage fails before settle commits.
    dispatch(world, world.windows[0], { type: "done" });
    expect(world.store.size).toBe(1);
    const visitRpc = world.rpcs.shift()!;
    take(world, visitRpc, false);
    dispatch(world, world.windows[0], { type: "sent", id: visitRpc.id, result: okResult });
    const closeRpc = world.rpcs.shift()!;
    take(world, closeRpc, false);
    world.storageFull = true;
    dispatch(world, world.windows[0], { type: "sent", id: closeRpc.id, result: okResult });

    // W0 reloads before IDB recovers; once storage recovers, W0.1 must drop the entry without re-sending it.
    const handed = zenHandOff(world.windows[0].machine);
    world.storageFull = false;
    const sendsBefore = world.rpcs.length;
    dispatch(world, world.windows[1], { type: "adopt", ops: handed });
    expect(world.store.size).toBe(0);
    expect(world.rpcs.length).toBe(sendsBefore);
  });
});

describe("Zen Round 10 invariants", () => {
  const makePin = (id: string) => ({
    id,
    page: "page",
    pageTitle: "Page",
    state: null,
    stateTitle: null,
    x: 1,
    y: 1,
    label: `<${id}>`,
  });

  const makeReplyItems = (count: number) => {
    const world = fresh(count);
    for (const threadId of world.threadIds) {
      world.threads.get(threadId)!.runMs = world.clock;
      hearShell(world, world.windows[0], threadId);
    }
    return {
      queue: heardQueue(world, world.windows[0]),
      threads: threadInfo(world.windows[0], world),
    };
  };

  const makeQuestionSetup = () => {
    const world = fresh(1);
    world.requests.push({
      id: "r1",
      thread: "t1",
      kind: "question",
      questions: 1,
      freeText: false,
      capability: "live",
      createdMs: world.clock,
      status: "pending",
      by: null,
    });
    hearShell(world, world.windows[0], "t1");
    return {
      queue: heardQueue(world, world.windows[0]),
      threads: threadInfo(world.windows[0], world),
      pending: asPending(world, "t1"),
    };
  };

  it("selecting a Zen answer never queues it before confirmation, including after deselection", () => {
    let n = 0;
    let machine = zenMachine("reader");
    const step = (event: ZenEvent) => {
      const result = zenReduce(machine, event, { now: START, newId: () => String(++n) });
      machine = result.state;
      return result.effects.filter((effect) => effect.type === "send" || effect.type === "store");
    };
    const { queue, threads, pending } = makeQuestionSetup();
    step({ type: "stored", write: null, entries: {}, gone: {}, receipts: {} });
    step({ type: "connected", environmentIds: new Set(), ready: new Set() });
    step({ type: "queue", items: queue, threads });
    step({ type: "detail", thread: queue[0]!.thread, pending, outcomes: new Map() });
    const pick = {
      type: "toggle",
      requestId: "r1",
      questionId: "q1",
      value: "B",
      draftOnly: true,
    } as const;
    expect(step(pick)).toEqual([]);
    expect(machine.drafts.r1?.q1?.selectedOptionValues).toEqual(["B"]);
    expect(step(pick)).toEqual([]);
    expect(step({ type: "send-answer", requestId: "r1" })).toEqual([]);
    step(pick);
    expect(step({ type: "send-answer", requestId: "r1" })).toHaveLength(1);
  });

  it("hands off settle(ok) when queue+claim write is still in flight so a split commit does not re-send", () => {
    let nextId = 1;
    let now = START;
    const step = (m: ZenMachine, event: ZenEvent) =>
      zenReduce(m, event, { now, newId: () => `c${nextId++}` });
    const { queue, threads } = makeReplyItems(1);

    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, { type: "dock-text", text: "typed-r10-1a" }).state;
    const queued = step(w1, { type: "dock-send" });
    w1 = queued.state;
    const qStore = queued.effects.find((e) => e.type === "store")!;
    if (qStore.type !== "store") throw new Error("expected queue store effect");
    // Initial queue write fails cleanly so W1 can claim and send via ownOnlyHere.
    w1 = step(w1, { type: "store-failed", write: qStore.write }).state;

    const online = step(w1, {
      type: "connected",
      environmentIds: new Set([ENV]),
      ready: new Set([ENV]),
    });
    w1 = online.state;
    const sendEff = online.effects.find((e) => e.type === "send")!;
    if (sendEff.type !== "send") throw new Error("expected send effect");

    // retryStore puts [queue(E1), claim(E1)] in flight; while in flight, E1 settles ok in a second write.
    now += 6_000;
    const retried = step(w1, { type: "tick" });
    w1 = retried.state;
    const retryStore = retried.effects.find((e) => e.type === "store")!;
    if (retryStore.type !== "store") throw new Error("expected retry store effect");

    const settled = step(w1, { type: "sent", id: sendEff.id, result: okResult });
    w1 = settled.state;
    const settleStore = settled.effects.find((e) => e.type === "store");
    expect(settleStore).toBeDefined();

    // W1 closes: retryStore commits to IDB while settleStore aborts.
    const handed = zenHandOff(w1);
    const committed = applyZenOutboxOps({}, retryStore.ops, now, {}, {});
    expect(Object.keys(committed.entries).length).toBe(1);

    // W2 loads IDB and adopts handed ops; E1 must be settled/dropped, not left unsettled to re-send.
    let w2 = zenMachine("w2");
    w2 = step(w2, {
      type: "stored",
      write: null,
      entries: committed.entries,
      gone: committed.gone,
      receipts: committed.receipts,
    }).state;
    const adopted = step(w2, { type: "adopt", ops: handed });
    const w2Store = adopted.effects.find((e) => e.type === "store");
    expect(w2Store).toBeDefined();
    if (w2Store?.type !== "store") throw new Error("expected W2 store effect");
    const afterAdopt = applyZenOutboxOps(
      committed.entries,
      w2Store.ops,
      now + 1_000,
      committed.gone,
      committed.receipts,
    );
    expect(Object.keys(afterAdopt.entries)).toEqual([]);
  });

  it("hands off unsettled queue plus settle(refused) on split in-flight writes so adopting window runs settledHere once", () => {
    let nextId = 1;
    let now = START;
    const step = (m: ZenMachine, event: ZenEvent) =>
      zenReduce(m, event, { now, newId: () => `c${nextId++}` });
    const { queue, threads } = makeReplyItems(1);

    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, { type: "dock-text", text: "typed-r10-1b" }).state;
    const queued = step(w1, { type: "dock-send" });
    w1 = queued.state;
    const qStore = queued.effects.find((e) => e.type === "store")!;
    if (qStore.type !== "store") throw new Error("expected queue store effect");
    w1 = step(w1, { type: "store-failed", write: qStore.write }).state;

    const online = step(w1, {
      type: "connected",
      environmentIds: new Set([ENV]),
      ready: new Set([ENV]),
    });
    w1 = online.state;
    const sendEff = online.effects.find((e) => e.type === "send")!;
    if (sendEff.type !== "send") throw new Error("expected send effect");

    now += 6_000;
    const retried = step(w1, { type: "tick" });
    w1 = retried.state;
    const retryStore = retried.effects.find((e) => e.type === "store")!;
    if (retryStore.type !== "store") throw new Error("expected retry store effect");

    const settled = step(w1, { type: "sent", id: sendEff.id, result: refusedResult });
    w1 = settled.state;
    const settleStore = settled.effects.find((e) => e.type === "store")!;
    if (settleStore.type !== "store") throw new Error("expected settle store effect");

    const handed = zenHandOff(w1);

    // Case 1: both in-flight writes abort (empty store); W2 must still recover composer text and toast once.
    let w2 = zenMachine("w2");
    w2 = step(w2, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    const w2Adopted = step(w2, { type: "adopt", ops: handed });
    w2 = w2Adopted.state;
    const w2Store = w2Adopted.effects.find((e) => e.type === "store")!;
    if (w2Store.type !== "store") throw new Error("expected W2 store effect");
    const w2Applied = applyZenOutboxOps({}, w2Store.ops, now + 1_000, {}, {});
    const w2Done = step(w2, {
      type: "stored",
      write: w2Store.write,
      entries: w2Applied.entries,
      gone: w2Applied.gone,
      receipts: w2Applied.receipts,
      results: w2Applied.results,
    });
    expect(w2Done.effects.filter((e) => e.type === "composer").map((e) => e.text)).toEqual([
      "typed-r10-1b",
    ]);
    expect(
      w2Done.effects.filter((e) => e.type === "toast" && e.toast.kind === "unsent").length,
    ).toBe(1);

    // Case 2: both in-flight writes committed before W1 closed; W3 adopting must also recover text and toast once.
    const c1 = applyZenOutboxOps({}, retryStore.ops, now + 500, {}, {});
    const c2 = applyZenOutboxOps(c1.entries, settleStore.ops, now + 600, c1.gone, c1.receipts);
    let w3 = zenMachine("w3");
    w3 = step(w3, {
      type: "stored",
      write: null,
      entries: c2.entries,
      gone: c2.gone,
      receipts: c2.receipts,
    }).state;
    const w3Adopted = step(w3, { type: "adopt", ops: handed });
    w3 = w3Adopted.state;
    const w3Store = w3Adopted.effects.find((e) => e.type === "store")!;
    if (w3Store.type !== "store") throw new Error("expected W3 store effect");
    const w3Applied = applyZenOutboxOps(c2.entries, w3Store.ops, now + 1_000, c2.gone, c2.receipts);
    const w3Done = step(w3, {
      type: "stored",
      write: w3Store.write,
      entries: w3Applied.entries,
      gone: w3Applied.gone,
      receipts: w3Applied.receipts,
      results: w3Applied.results,
    });
    expect(w3Done.effects.filter((e) => e.type === "composer").map((e) => e.text)).toEqual([
      "typed-r10-1b",
    ]);
    expect(
      w3Done.effects.filter((e) => e.type === "toast" && e.toast.kind === "unsent").length,
    ).toBe(1);
  });

  it("strips after and afterCommand from queued follow-up notes when their answer settled ok before hand-off", () => {
    let nextId = 1;
    const now = START;
    const step = (m: ZenMachine, event: ZenEvent) =>
      zenReduce(m, event, { now, newId: () => `c${nextId++}` });
    const { queue, threads, pending } = makeQuestionSetup();

    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, {
      type: "detail",
      thread: { environmentId: ENV, threadId: "t1" } as never,
      pending,
      outcomes: new Map(),
    }).state;

    // Pin p1 before answering offline on a failing store so answering queues A1 + follow-up notes N1.
    w1 = step(w1, { type: "pin-mode", on: true }).state;
    w1 = step(w1, { type: "pin-add", pin: makePin("p1"), active: true }).state;
    const answered = step(w1, { type: "key", digit: 1 });
    w1 = answered.state;
    const storeEffects = answered.effects.filter(
      (e): e is Extract<ZenEffect, { type: "store" }> => e.type === "store",
    );
    expect(storeEffects.length).toBe(2);
    expect(
      storeEffects[1]?.ops.some((op) => op.op === "queue" && op.afterCommand !== undefined),
    ).toBe(true);
    for (const eff of storeEffects) w1 = step(w1, { type: "store-failed", write: eff.write }).state;

    // Connect while store still fails: A1 sends via ownOnlyHere and settles ok locally.
    const online = step(w1, {
      type: "connected",
      environmentIds: new Set([ENV]),
      ready: new Set([ENV]),
    });
    w1 = online.state;
    const sendEff = online.effects.find((e) => e.type === "send")!;
    if (sendEff.type !== "send") throw new Error("expected answer send effect");
    w1 = step(w1, { type: "sent", id: sendEff.id, result: okResult }).state;

    // Hand off to W2: N1 must be stored cleanly (not orphaned) and ready to send without after.
    const handed = zenHandOff(w1);
    let w2 = zenMachine("w2");
    w2 = step(w2, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    const w2Adopted = step(w2, { type: "adopt", ops: handed });
    const w2Store = w2Adopted.effects.find((e) => e.type === "store")!;
    if (w2Store.type !== "store") throw new Error("expected W2 store effect");
    const applied = applyZenOutboxOps({}, w2Store.ops, now + 1_000, {}, {});
    const noteEntry = Object.values(applied.entries).find(
      (entry) => entry.kind === "message" && entry.text.includes("<p1>"),
    );
    expect(noteEntry).toBeDefined();
    expect(noteEntry?.kind === "message" ? noteEntry.after : undefined).toBeUndefined();
  });

  it("retargets follow-up notes onto replacement answer when handing off replaced answer + notes + replacement", () => {
    let nextId = 1;
    const now = START;
    const step = (m: ZenMachine, event: ZenEvent) =>
      zenReduce(m, event, { now, newId: () => `c${nextId++}` });
    const { queue, threads, pending } = makeQuestionSetup();

    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, {
      type: "detail",
      thread: { environmentId: ENV, threadId: "t1" } as never,
      pending,
      outcomes: new Map(),
    }).state;

    // Pin p1, answer with A1 (queues A1 + N1 after A1, both fail), then replace A1 with A2.
    w1 = step(w1, { type: "pin-mode", on: true }).state;
    w1 = step(w1, { type: "pin-add", pin: makePin("p1"), active: true }).state;
    const a1Step = step(w1, { type: "key", digit: 1 });
    w1 = a1Step.state;
    const storeEffects = a1Step.effects.filter(
      (e): e is Extract<ZenEffect, { type: "store" }> => e.type === "store",
    );
    expect(storeEffects.length).toBe(2);
    const a1CommandId =
      storeEffects[0]?.ops[0]?.op === "queue" ? storeEffects[0].ops[0].entry.commandId : undefined;
    expect(
      storeEffects[1]?.ops.some((op) => op.op === "queue" && op.afterCommand === a1CommandId),
    ).toBe(true);
    for (const eff of storeEffects) w1 = step(w1, { type: "store-failed", write: eff.write }).state;

    w1 = step(w1, { type: "key", digit: 2 }).state;

    // Hand off to W2: A2 and N1 must both be stored (not orphaned), with N1 waiting on A2.
    const handed = zenHandOff(w1);
    let w2 = zenMachine("w2");
    w2 = step(w2, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    const w2Adopted = step(w2, { type: "adopt", ops: handed });
    const w2Store = w2Adopted.effects.find((e) => e.type === "store")!;
    if (w2Store.type !== "store") throw new Error("expected W2 store effect");
    const applied = applyZenOutboxOps({}, w2Store.ops, now + 1_000, {}, {});
    const answerEntry = Object.values(applied.entries).find((entry) => entry.kind === "answer");
    const noteEntry = Object.values(applied.entries).find(
      (entry) => entry.kind === "message" && entry.text.includes("<p1>"),
    );
    expect(answerEntry).toBeDefined();
    expect(answerEntry?.commandId).not.toBe(a1CommandId);
    expect(noteEntry).toBeDefined();
    expect(noteEntry?.kind === "message" ? noteEntry.after : undefined).toBe(answerEntry?.id);
  });

  it("drops closing flag in readOwnAnswers when another window refused and dropped an offline reply", () => {
    let nextId = 1;
    const now = START;
    const step = (m: ZenMachine, event: ZenEvent) =>
      zenReduce(m, event, { now, newId: () => `c${nextId++}` });
    const { queue, threads } = makeReplyItems(1);
    const itemKey = queue[0]!.key;

    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, { type: "dock-text", text: "typed-r10-3" }).state;
    const sent = step(w1, { type: "dock-send" });
    w1 = sent.state;
    const qStore = sent.effects.find((e) => e.type === "store")!;
    if (qStore.type !== "store") throw new Error("expected queue store effect");
    const applied = applyZenOutboxOps({}, qStore.ops, now, {}, {});
    const commandId = Object.values(applied.entries)[0]!.commandId;
    w1 = step(w1, {
      type: "stored",
      write: qStore.write,
      entries: applied.entries,
      gone: applied.gone,
      receipts: applied.receipts,
      results: applied.results,
    }).state;
    expect(w1.closing[itemKey]).toBeDefined();

    // Another window settles the reply refused and drops it, leaving gone["refused:" + commandId].
    const isoNow = new Date(now + 10_000).toISOString();
    w1 = step(w1, {
      type: "stored",
      write: null,
      entries: {},
      gone: { [commandId]: isoNow, [`refused:${commandId}`]: isoNow },
      receipts: {},
    }).state;
    expect(w1.closing[itemKey]).toBeUndefined();
  });

  it("recovers pins for newer orphaned notes in a retryStore merge that also contains an earlier refused answer on the same request", () => {
    let nextId = 1;
    let now = START;
    const step = (m: ZenMachine, event: ZenEvent) =>
      zenReduce(m, event, { now, newId: () => `c${nextId++}` });
    const { queue, threads, pending } = makeQuestionSetup();

    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, {
      type: "detail",
      thread: { environmentId: ENV, threadId: "t1" } as never,
      pending,
      outcomes: new Map(),
    }).state;

    // A1 queued on failing store, sent via ownOnlyHere, refused locally (follows drained).
    const a1Step = step(w1, { type: "key", digit: 1 });
    w1 = a1Step.state;
    const a1Store = a1Step.effects.find((e) => e.type === "store")!;
    if (a1Store.type !== "store") throw new Error("expected A1 store effect");
    const answerEntry = a1Store.ops[0]?.op === "queue" ? a1Store.ops[0].entry : undefined;
    if (!answerEntry) throw new Error("expected answer entry");
    w1 = step(w1, { type: "store-failed", write: a1Store.write }).state;

    const online = step(w1, {
      type: "connected",
      environmentIds: new Set([ENV]),
      ready: new Set([ENV]),
    });
    w1 = online.state;
    const sendEff = online.effects.find((e) => e.type === "send")!;
    if (sendEff.type !== "send") throw new Error("expected A1 send effect");
    w1 = step(w1, { type: "sent", id: sendEff.id, result: refusedResult }).state;

    // Go offline (store still failing): user pins p2 and gives a new answer A2 (queuing A2 + N2 after A2).
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "pin-mode", on: true }).state;
    w1 = step(w1, { type: "pin-add", pin: makePin("p2"), active: true }).state;
    w1 = step(w1, { type: "key", digit: 2 }).state;

    // Meanwhile another window already stored a claimed answer A3 on the same request in IDB.
    const otherAnswer: ZenOutboxEntry = {
      ...answerEntry,
      commandId: "other-c" as never,
      queuedBy: "w-other",
      queuedAt: new Date(now + 100).toISOString(),
      attemptedAt: new Date(now + 200).toISOString(),
      claim: { by: "w-other", until: new Date(now + 60_000).toISOString() },
    };

    // Store recovers: retryStore merges [queue(A1), settle(A1, refused), queue(A2), queue(N2)].
    now += 6_000;
    const retried = step(w1, { type: "tick" });
    w1 = retried.state;
    const retryStore = retried.effects.find((e) => e.type === "store")!;
    if (retryStore.type !== "store") throw new Error("expected retry store effect");
    const applied = applyZenOutboxOps(
      { [otherAnswer.id]: otherAnswer },
      retryStore.ops,
      now,
      {},
      {},
    );
    w1 = step(w1, {
      type: "stored",
      write: retryStore.write,
      entries: applied.entries,
      gone: applied.gone,
      receipts: applied.receipts,
      results: applied.results,
    }).state;

    // N2 was orphaned because A2 failed against A3; p2 must be recovered to pins, not suppressed by A1's refusal.
    const pinsInW1 = Object.values(w1.pins).flatMap((set) => set.pins.map((p) => p.id));
    expect(pinsInW1).toContain("p2");
  });

  it("waits for store confirmation on an adopted settle(refused) when adopting window already has a failed write", () => {
    let nextId = 1;
    let now = START;
    const step = (m: ZenMachine, event: ZenEvent) =>
      zenReduce(m, event, { now, newId: () => `c${nextId++}` });
    const { queue, threads } = makeReplyItems(1);

    // W1 queues E1 on a failing store, sends via ownOnlyHere, then closes while queue+claim and settle(refused) are in flight.
    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, { type: "connected", environmentIds: new Set(), ready: new Set() }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, { type: "dock-text", text: "typed-r10-5" }).state;
    const queued = step(w1, { type: "dock-send" });
    w1 = queued.state;
    const qStore = queued.effects.find((e) => e.type === "store")!;
    if (qStore.type !== "store") throw new Error("expected queue store effect");
    const queueOp = qStore.ops[0]!;
    w1 = step(w1, { type: "store-failed", write: qStore.write }).state;

    const online = step(w1, {
      type: "connected",
      environmentIds: new Set([ENV]),
      ready: new Set([ENV]),
    });
    w1 = online.state;
    const sendEff = online.effects.find((e) => e.type === "send")!;
    if (sendEff.type !== "send") throw new Error("expected send effect");

    now += 6_000;
    w1 = step(w1, { type: "tick" }).state;
    w1 = step(w1, { type: "sent", id: sendEff.id, result: refusedResult }).state;
    const handed = zenHandOff(w1);
    const settleOp = handed.find((op) => op.op === "settle" && op.outcome === "refused")!;
    expect(settleOp).toBeDefined();

    // W2 adopts queue(E1) while W2's store fails (putting E1 in W2's failed write so onlyHere is true),
    // then adopts settle(E1, refused) while W2's store is still failing.
    let w2 = zenMachine("w2");
    w2 = step(w2, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    const adoptQ = step(w2, { type: "adopt", ops: [queueOp] });
    w2 = adoptQ.state;
    const adoptQStore = adoptQ.effects.find((e) => e.type === "store")!;
    if (adoptQStore.type !== "store") throw new Error("expected W2 queue store effect");
    w2 = step(w2, { type: "store-failed", write: adoptQStore.write }).state;

    const adoptSettle = step(w2, { type: "adopt", ops: [settleOp] });
    w2 = adoptSettle.state;
    // Adopted settle(refused) must wait for IDB confirmation instead of firing composer/toast locally.
    expect(adoptSettle.effects.filter((e) => e.type === "composer")).toEqual([]);
    expect(
      adoptSettle.effects.filter((e) => e.type === "toast" && e.toast.kind === "unsent"),
    ).toEqual([]);

    // Meanwhile W3 already stored and settled E1 refused in IDB; when W2 retries against IDB, still no duplicate.
    const baseEntry = queueOp.op === "queue" ? queueOp.entry : undefined;
    if (!baseEntry || baseEntry.kind !== "message") throw new Error("expected message entry");
    const alreadySettled: ZenOutboxEntry = {
      ...baseEntry,
      settled: { outcome: "refused", at: new Date(now + 100).toISOString(), by: "w3" },
    };
    now += 6_000;
    const retried = step(w2, { type: "tick" });
    w2 = retried.state;
    const retryStore = retried.effects.find((e) => e.type === "store")!;
    if (retryStore.type !== "store") throw new Error("expected W2 retry store effect");
    const applied = applyZenOutboxOps(
      { [alreadySettled.id]: alreadySettled },
      retryStore.ops,
      now,
      {},
      {},
    );
    const done = step(w2, {
      type: "stored",
      write: retryStore.write,
      entries: applied.entries,
      gone: applied.gone,
      receipts: applied.receipts,
      results: applied.results,
    });
    expect(done.effects.filter((e) => e.type === "composer")).toEqual([]);
    expect(done.effects.filter((e) => e.type === "toast" && e.toast.kind === "unsent")).toEqual([]);
  });

  it("picks the newest matching claimReceipts entry when an earlier hop commits after a later hop", () => {
    const entry: ZenOutboxEntry = {
      id: "msg:c1",
      commandId: "c1" as never,
      kind: "message",
      environmentId: ENV as never,
      threadId: "t1" as never,
      itemKey: "k1",
      queuedAt: new Date(START).toISOString(),
      queuedBy: "w1",
      messageId: "m1" as never,
      text: "Notes pinned:\n<p1>",
      runtimeMode: "full-access",
      interactionMode: "default",
      pins: {
        key: "k1",
        requestId: null,
        pins: [{ ...makePin("p1"), note: "" }],
      },
    };

    // Hop 2 commits first and removes entry, recording { took: true, removed: [entry] } under w2:1:0.
    const hop2 = applyZenOutboxOps(
      { [entry.id]: entry },
      [
        {
          op: "take-back",
          id: entry.id,
          commandId: entry.commandId,
          opId: "w2:1:0",
          claimReceipts: ["w1:1:0"],
        },
      ],
      START + 1_000,
      {},
      {},
    );
    expect(hop2.results[0]).toEqual({ took: true, removed: [entry] });

    // Stalled Hop 1 commits second: entry is already gone, so w1:1:0 records { took: false, removed: [] }.
    const hop1Late = applyZenOutboxOps(
      hop2.entries,
      [
        {
          op: "take-back",
          id: entry.id,
          commandId: entry.commandId,
          opId: "w1:1:0",
        },
      ],
      START + 2_000,
      hop2.gone,
      hop2.receipts,
    );
    expect(hop1Late.results[0]).toEqual({ took: false, removed: [] });
    expect(hop1Late.receipts["w1:1:0"]).toBeDefined();
    expect(hop1Late.receipts["w2:1:0"]).toBeDefined();

    // Hop 3 claims ["w1:1:0", "w2:1:0"] and must pick w2:1:0 ({ took: true, removed: [entry] }), not w1:1:0.
    const hop3 = applyZenOutboxOps(
      hop1Late.entries,
      [
        {
          op: "take-back",
          id: entry.id,
          commandId: entry.commandId,
          opId: "w3:1:0",
          claimReceipts: ["w1:1:0", "w2:1:0"],
        },
      ],
      START + 3_000,
      hop1Late.gone,
      hop1Late.receipts,
    );
    expect(hop3.results[0]).toEqual({ took: true, removed: [entry] });
    expect(hop3.receipts["w1:1:0"]).toBeUndefined();
    expect(hop3.receipts["w2:1:0"]).toBeUndefined();
    expect(hop3.receipts["w3:1:0"]?.result).toEqual({ took: true, removed: [entry] });
  });

  it("does not resurrect a dismissed direct refusal across zenHandOff on a failing store", () => {
    let nextId = 1;
    const now = START;
    const step = (m: ZenMachine, event: ZenEvent) =>
      zenReduce(m, event, { now, newId: () => `c${nextId++}` });
    const { queue, threads } = makeReplyItems(2);

    let w1 = zenMachine("w1");
    w1 = step(w1, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} }).state;
    w1 = step(w1, {
      type: "connected",
      environmentIds: new Set([ENV]),
      ready: new Set([ENV]),
    }).state;
    w1 = step(w1, { type: "queue", items: queue, threads }).state;
    w1 = step(w1, { type: "dock-text", text: "typed-r10-7" }).state;
    const sent = step(w1, { type: "dock-send" });
    w1 = sent.state;
    const sendEff = sent.effects.find((e) => e.type === "send")!;
    if (sendEff.type !== "send") throw new Error("expected direct send effect");

    // Direct send is refused -> recordRefusal queues refused:c1 -> store fails.
    const refused = step(w1, { type: "sent", id: sendEff.id, result: refusedResult });
    w1 = refused.state;
    const refStore = refused.effects.find((e) => e.type === "store")!;
    if (refStore.type !== "store") throw new Error("expected refusal store effect");
    w1 = step(w1, { type: "store-failed", write: refStore.write }).state;

    // User moves past the item -> dropRefusals queues drop(refused:c1) on the failing store.
    w1 = step(w1, { type: "go", key: queue[1]!.key }).state;

    // Closing page must not hand off the dismissed refusal.
    const handed = zenHandOff(w1);
    expect(handed.filter((op) => op.op === "queue" && op.entry.kind === "refused")).toEqual([]);
  });
});

describe("Zen without offline queueing", () => {
  const setup = (online: boolean, request: "question" | null) => {
    const world = fresh(1);
    world.threads.get("t1")!.runMs = world.clock;
    if (request !== null)
      world.requests.push({
        id: "r1",
        thread: "t1",
        kind: request,
        questions: 1,
        freeText: false,
        capability: "live",
        createdMs: world.clock,
        status: "pending",
        by: null,
      });
    hearShell(world, world.windows[0], "t1");
    let nextId = 1;
    const effects: ZenEffect[] = [];
    const step = (m: ZenMachine, event: ZenEvent) => {
      const out = zenReduce(m, event, { now: START, newId: () => `c${nextId++}` });
      effects.push(...out.effects);
      return out.state;
    };
    const reached = new Set(online ? [ENV] : []);
    let m = zenMachine("w1", { offline: false });
    m = step(m, { type: "stored", write: null, entries: {}, gone: {}, receipts: {} });
    m = step(m, { type: "connected", environmentIds: reached, ready: reached });
    m = step(m, {
      type: "queue",
      items: heardQueue(world, world.windows[0]),
      threads: threadInfo(world.windows[0], world),
    });
    if (request !== null)
      m = step(m, {
        type: "detail",
        thread: { environmentId: ENV, threadId: "t1" } as never,
        pending: asPending(world, "t1"),
        outcomes: new Map(),
      });
    effects.length = 0;
    return { m, step, effects };
  };
  const leaves = (effects: ReadonlyArray<ZenEffect>) =>
    effects.filter((effect) => effect.type === "send" || effect.type === "store");

  it("keeps a reply typed while the machine is unreachable in the dock, unsent", () => {
    let { m, step, effects } = setup(false, null);
    m = step(m, { type: "dock-text", text: "typed-gate-1" });
    m = step(m, { type: "dock-send" });
    expect(leaves(effects)).toEqual([]);
    expect(Object.values(m.dock)).toContain("typed-gate-1");
  });

  it("takes no answer while the machine is unreachable", () => {
    let { m, step, effects } = setup(false, "question");
    m = step(m, { type: "key", digit: 1 });
    expect(leaves(effects)).toEqual([]);
    expect(Object.values(m.outbox.entries)).toEqual([]);
  });

  it("offers no Done, Keep or Remind while the machine is unreachable", () => {
    let { m, step, effects } = setup(false, null);
    expect(zenItemActions(m, m.view.current!)).toEqual({ done: false, keep: false, remind: false });
    m = step(m, { type: "done" });
    expect(leaves(effects)).toEqual([]);
  });

  it("answers, replies and offers Done while the machine is reachable", () => {
    let { m, step, effects } = setup(true, null);
    expect(zenItemActions(m, m.view.current!).done).toBe(true);
    m = step(m, { type: "dock-text", text: "typed-gate-2" });
    m = step(m, { type: "dock-send" });
    expect(effects.some((effect) => effect.type === "send")).toBe(true);
  });

  it("offers no undo of a Done once the machine is unreachable", () => {
    let { m, step, effects } = setup(true, null);
    const item = m.view.current!;
    m = {
      ...m,
      undo: {
        id: 1,
        action: "done",
        revert: { item, unpin: false, unsnooze: false, unread: true, openItems: [] },
        itemKey: item.key,
      },
    };
    expect(zenCanUndo(m)).toBe(true);
    m = step(m, { type: "connected", environmentIds: new Set(), ready: new Set() });
    expect(zenCanUndo(m)).toBe(false);
    m = step(m, { type: "undo" });
    expect(leaves(effects)).toEqual([]);
    expect(m.undo).not.toBeNull();
  });
});

describe("Zen Round 11 invariants", () => {
  const makeReplyItems = (count: number) => {
    const world = fresh(count);
    for (const threadId of world.threadIds) {
      world.threads.get(threadId)!.runMs = world.clock;
      hearShell(world, world.windows[0], threadId);
    }
    return {
      queue: heardQueue(world, world.windows[0]),
      threads: threadInfo(world.windows[0], world),
    };
  };

  /** One browser's IndexedDB, which commits a page's changes or refuses them all while it fails. */
  const browser = () => {
    let nextId = 1;
    let now = START;
    const db = {
      entries: {} as Record<string, ZenOutboxEntry>,
      gone: {} as ZenOutboxGone,
      receipts: {} as ZenOutboxReceipts,
      failing: false,
    };
    const composer: string[] = [];
    const toasts: string[] = [];
    const sends: Array<Extract<ZenEffect, { type: "send" }>> = [];
    const step = (m: ZenMachine, event: ZenEvent): ZenMachine => {
      const out = zenReduce(m, event, { now, newId: () => `c${nextId++}` });
      let state = out.state;
      for (const effect of out.effects) {
        if (effect.type === "composer") composer.push(effect.text);
        else if (effect.type === "toast") toasts.push(effect.toast.kind);
        else if (effect.type === "send") sends.push(effect);
        else if (effect.type === "store") {
          if (db.failing) {
            state = step(state, { type: "store-failed", write: effect.write });
            continue;
          }
          const applied = applyZenOutboxOps(db.entries, effect.ops, now, db.gone, db.receipts);
          db.entries = { ...applied.entries };
          db.gone = applied.gone;
          db.receipts = applied.receipts;
          state = step(state, {
            type: "stored",
            write: effect.write,
            entries: db.entries,
            gone: db.gone,
            receipts: db.receipts,
            results: applied.results,
          });
        }
      }
      return state;
    };
    const open = (windowId: string, online: boolean) => {
      let m = step(zenMachine(windowId), {
        type: "stored",
        write: null,
        entries: db.entries,
        gone: db.gone,
        receipts: db.receipts,
      });
      const reached = new Set(online ? [ENV] : []);
      m = step(m, { type: "connected", environmentIds: reached, ready: reached });
      return m;
    };
    const pass = (m: ZenMachine, ms: number) => {
      now += ms;
      return step(m, { type: "tick" });
    };
    return { db, composer, toasts, sends, step, open, pass };
  };

  it("a page back from the back-forward cache keeps its own refusal from being handled twice", () => {
    const b = browser();
    const { queue, threads } = makeReplyItems(1);
    let w1 = b.open("w1", false);
    w1 = b.step(w1, { type: "queue", items: queue, threads });
    w1 = b.step(w1, { type: "dock-text", text: "typed-77" });
    // Offline, the reply waits in the store and goes once the machine is reached.
    w1 = b.step(w1, { type: "dock-send" });
    w1 = b.step(w1, {
      type: "connected",
      environmentIds: new Set([ENV]),
      ready: new Set([ENV]),
    });
    const send = b.sends.at(-1)!;
    // The server refuses it while IndexedDB fails, so the refusal waits for the store.
    b.db.failing = true;
    w1 = b.step(w1, { type: "sent", id: send.id, result: refusedResult });
    expect(b.composer).toEqual([]);
    // The page goes into the back-forward cache, another page takes its hand-off, and it comes back.
    const handed = zenHandOff(w1);
    expect(handed.length).toBeGreaterThan(0);
    let w2 = b.open("w2", true);
    w2 = b.step(w2, { type: "adopt", ops: handed });
    w1 = b.step(w1, { type: "handed-off" });
    b.db.failing = false;
    for (let round = 0; round < 6; round++) {
      w1 = b.pass(w1, 60_000);
      w2 = b.pass(w2, 0);
    }
    expect(b.composer).toEqual(["typed-77"]);
    expect(b.toasts.filter((kind) => kind === "unsent")).toHaveLength(1);
  });

  it("a closing page hands on dropping a stored refusal the user moved past", () => {
    const b = browser();
    const { queue, threads } = makeReplyItems(2);
    let w1 = b.open("w1", true);
    w1 = b.step(w1, { type: "queue", items: queue, threads });
    w1 = b.step(w1, { type: "dock-text", text: "typed-drop" });
    w1 = b.step(w1, { type: "dock-send" });
    const send = b.sends.at(-1)!;
    // The direct send is refused and its mark is stored.
    w1 = b.step(w1, { type: "sent", id: send.id, result: refusedResult });
    expect(Object.values(b.db.entries).some((entry) => entry.kind === "refused")).toBe(true);
    // The store starts failing; the user moves past the item, and dropping its mark fails.
    b.db.failing = true;
    w1 = b.step(w1, { type: "go", key: queue[1]!.key });
    expect(zenRefusals(w1, queue[0]!.key)).toEqual([]);
    const handed = zenHandOff(w1);
    // The next page opens once the store works again and takes what the closed page handed on.
    b.db.failing = false;
    let w2 = b.open("w2", true);
    w2 = b.step(w2, { type: "adopt", ops: handed });
    w2 = b.step(w2, { type: "queue", items: queue, threads });
    expect(zenRefusals(w2, queue[0]!.key)).toEqual([]);
    expect(Object.values(b.db.entries).some((entry) => entry.kind === "refused")).toBe(false);
  });

  it("a reply that waited more than a day unsent shows as not sent and never goes out", () => {
    const b = browser();
    const { queue, threads } = makeReplyItems(1);
    let w1 = b.open("w1", false);
    w1 = b.step(w1, { type: "queue", items: queue, threads });
    w1 = b.step(w1, { type: "dock-text", text: "typed-late" });
    w1 = b.step(w1, { type: "dock-send" });
    w1 = b.pass(w1, ZEN_OUTBOX_EXPIRE_MS + 60_000);
    w1 = b.step(w1, { type: "connected", environmentIds: new Set([ENV]), ready: new Set([ENV]) });
    w1 = b.pass(w1, 60_000);
    expect(b.sends).toEqual([]);
    expect(b.composer).toEqual(["typed-late"]);
    expect(zenRefusals(w1, queue[0]!.key).map((refusal) => refusal.expired)).toEqual([true]);
  });

  it("a reply that waited less than a day goes out once its machine is reached", () => {
    const b = browser();
    const { queue, threads } = makeReplyItems(1);
    let w1 = b.open("w1", false);
    w1 = b.step(w1, { type: "queue", items: queue, threads });
    w1 = b.step(w1, { type: "dock-text", text: "typed-soon" });
    w1 = b.step(w1, { type: "dock-send" });
    w1 = b.pass(w1, ZEN_OUTBOX_EXPIRE_MS - 60 * 60_000);
    w1 = b.step(w1, { type: "connected", environmentIds: new Set([ENV]), ready: new Set([ENV]) });
    expect(b.sends.map((send) => send.step.kind)).toEqual(["message"]);
    expect(b.composer).toEqual([]);
  });

  it("a Done an old page handed on long ago shows as not done on its card, unsent", () => {
    const b = browser();
    const { queue, threads } = makeReplyItems(2);
    let w1 = b.open("w1", false);
    w1 = b.step(w1, { type: "queue", items: queue, threads });
    b.db.failing = true;
    w1 = b.step(w1, { type: "done" });
    b.db.failing = false;
    // The page closed with its Done not yet stored; its hand-off is read the next day.
    const handed = zenHandOff(w1);
    expect(handed.length).toBeGreaterThan(0);
    b.pass(w1, ZEN_OUTBOX_EXPIRE_MS + 60_000);
    let w2 = b.open("w2", true);
    w2 = b.step(w2, { type: "queue", items: queue, threads });
    w2 = b.step(w2, { type: "adopt", ops: handed });
    w2 = b.pass(w2, 60_000);
    expect(b.sends).toEqual([]);
    expect(
      zenRefusals(w2, queue[0]!.key).map((refusal) => [refusal.action, refusal.expired]),
    ).toEqual([["done", true]]);
  });

  it("an entry another window started sending does not expire under it", () => {
    const b = browser();
    const { queue, threads } = makeReplyItems(1);
    let w1 = b.open("w1", false);
    w1 = b.step(w1, { type: "queue", items: queue, threads });
    w1 = b.step(w1, { type: "dock-text", text: "typed-claimed" });
    w1 = b.step(w1, { type: "dock-send" });
    w1 = b.pass(w1, ZEN_OUTBOX_EXPIRE_MS - 60_000);
    // A second window claims and sends it just before it would expire.
    let w2 = b.open("w2", true);
    expect(b.sends).toHaveLength(1);
    w1 = b.pass(w1, 2 * 60_000);
    w2 = b.step(w2, { type: "sent", id: b.sends[0]!.id, result: okResult });
    expect(Object.values(b.db.entries).filter((entry) => entry.settled?.expired)).toEqual([]);
    expect(b.composer).toEqual([]);
  });
});

// ZEN_MODEL_SCRIPT replays one recorded script (JSON) under every rule, with ZEN_MODEL_THREADS.
describe.runIf(env.ZEN_MODEL_SCRIPT !== undefined)("Zen model script", () => {
  it("holds", () => {
    const { failure, missing } = run(
      Number(env.ZEN_MODEL_THREADS ?? 1),
      { script: JSON.parse(env.ZEN_MODEL_SCRIPT ?? "[]") as string[] },
      new Set(RULES),
    );
    if (missing !== undefined) throw new Error(missing);
    if (failure !== null) throw new Error(failure);
  });
});

// ZEN_MODEL_COMPLETE finds the requests a list of step names needs (JSON) and prints the script.
describe.runIf(env.ZEN_MODEL_COMPLETE !== undefined)("Zen model script completion", () => {
  it("finds a script", () => {
    const threads = Number(env.ZEN_MODEL_THREADS ?? 1);
    const names = JSON.parse(env.ZEN_MODEL_COMPLETE ?? "[]") as string[];
    // An approval or a one-question request with free text, on each thread.
    const kinds = Array.from({ length: threads }, (_, k) => [k, 12 + k]).flat();
    const search = (script: ReadonlyArray<string>): ReadonlyArray<string> | null => {
      if (script.length === names.length) return script;
      const name = names[script.length]!;
      for (const n of name === "new request" ? kinds : [0]) {
        const next = [...script, n === 0 ? name : `${name}#${n}`];
        const tried = run(threads, { script: next }, new Set(RULES));
        if (tried.missing !== undefined) continue;
        if (tried.failure !== null) throw new Error(`${JSON.stringify(next)}\n${tried.failure}`);
        const done = search(next);
        if (done !== null) return done;
      }
      return null;
    };
    const found = search([]);
    if (found === null) throw new Error("no script takes these steps");
    console.log(JSON.stringify(found));
  });
});
