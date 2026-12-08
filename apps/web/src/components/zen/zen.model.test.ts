// Random sequences of what the server, the network, the device and users in two windows do, run
// through Zen's own machine (zenReduce), with Zen's rules checked after every step from what the
// user did and the server holds. A failure shrinks to its shortest sequence; replay it with
// ZEN_MODEL_SEED and ZEN_MODEL_PATH.
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { deriveZenQueue, type ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import * as DateTime from "effect/DateTime";
import fc from "fast-check";
import { describe, it } from "vite-plus/test";

import { zenAnswerHides, zenCardEnd, zenRequestMark } from "./zen.logic";
import {
  zenCanTakeBack,
  zenHandOff,
  zenCardView,
  zenMachine,
  zenReduce,
  zenRequestState,
  zenThreadInfo,
  type ZenEvent,
  type ZenMachine,
  type ZenSendResult,
  type ZenSendStep,
  type ZenThreadInfo,
} from "./zenMachine";
import {
  applyZenOutboxOps,
  type ZenOutboxEntry,
  type ZenOutboxGone,
  type ZenOutboxOp,
  type ZenOutboxOpResult,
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
const TICK_MS = 10_000;

/** Time moves on, every window looking at the clock as it goes. */
function pass(world: World, ms: number) {
  for (let left = ms; left > 0; left -= TICK_MS) {
    world.clock += Math.min(TICK_MS, left);
    for (const win of world.windows) dispatch(world, win, { type: "tick" });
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
  wakes: boolean;
  subagent: boolean;
  guests: number;
  runMs: number | null;
  visitedMs: number;
  updatedMs: number;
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
  end: "taken back" | "replaced" | "refused" | "lost" | null;
}

/** The view a leaving action was taken from, as the user saw it. */
interface Expect {
  readonly keys: ReadonlyArray<string>;
  readonly index: number;
  readonly keptShown: boolean;
  readonly acted: string;
  readonly nav: number;
}

interface Win {
  readonly index: 0 | 1;
  readonly author: Author;
  machine: ZenMachine;
  /** Its changes wait to run until a step runs them, as a busy store makes them. */
  slow: boolean;
  committing: boolean;
  /** Whether this window loaded its server's config since it last connected. */
  config: boolean;
  readonly shells: Map<string, string>;
  /** How many shell changes of each thread this window heard. */
  readonly heardAt: Map<string, number>;
  heardStorage: number;
  /** The card and the requests its last detail listed, once heard. */
  detail: { readonly card: string; readonly pending: ReadonlyArray<string> } | null;
  readonly composer: string[];
  readonly toasts: string[];
  /** How often the user moved between items here. */
  nav: number;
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
  online: boolean;
  storageFull: boolean;
  /** Commands that left the store, which a late copy of their queueing never brings back. */
  gone: ZenOutboxGone;
  /** What closed pages handed on and no window took yet, oldest first. */
  readonly handOffs: Array<ReadonlyArray<ZenOutboxOp>>;
  /** Hand-offs a window took, which a renderer reading a stale copy may take again. */
  readonly adopted: Array<ReadonlyArray<ZenOutboxOp>>;
  /** Commands a closing page could not hand on, as the device refused that too. */
  readonly handOffFailed: Set<string>;
  /** Done, Keep and Remind whose refusal every window's card showed for a while. */
  readonly leavesShownFailed: Set<string>;
  /** Pins that sat in a page's memory, not in its outbox, as it closed. */
  readonly pinsClosedWithPage: Set<string>;
  /** The browser's shared outbox store. */
  readonly store: Map<string, ZenOutboxEntry>;
  storageVersion: number;
  readonly txns: Txn[];
  /** Sends whose result the socket cut, by send id, with their command id. */
  readonly cuts: Map<string, string>;
  readonly windows: [Win, Win];
  readonly rpcs: Rpc[];
  readonly given: Map<string, Given>;
  readonly pins: Map<
    string,
    { readonly window: 0 | 1; readonly author: Author; readonly meant: string | null }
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
      readonly action: "snooze" | "done" | "keep";
      readonly pressedAt: number;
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

const newWin = (index: 0 | 1, windowId = index === 0 ? "w0" : "w1"): Win => ({
  index,
  author: windowId,
  machine: zenMachine(windowId),
  slow: false,
  committing: false,
  config: true,
  shells: new Map(),
  heardAt: new Map(),
  heardStorage: 0,
  detail: null,
  composer: [],
  toasts: [],
  nav: 0,
  chose: new Map(),
  closedBy: new Map(),
  accepted: new Set(),
  unknown: new Map(),
  expect: new Map(),
  snoozedHere: new Set(),
  sawReplaced: new Set(),
  cardKey: null,
  seenOnCard: new Set(),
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
          wakes: false,
          subagent: false,
          guests: 0,
          runMs: null,
          visitedMs: UNSEEN,
          updatedMs: START,
        },
      ]),
    ),
    applied: new Set(),
    messages: [],
    online: true,
    storageFull: false,
    gone: {},
    handOffs: [],
    adopted: [],
    handOffFailed: new Set(),
    pinsClosedWithPage: new Set(),
    leavesShownFailed: new Set(),
    store: new Map(),
    storageVersion: 0,
    txns: [],
    cuts: new Map(),
    windows: [newWin(0), newWin(1)],
    rpcs: [],
    given: new Map(),
    pins: new Map(),
    queuedPins: new Set(),
    storedEver: new Set(),
    landedSteps: new Map(),
    undos: new Map(),
    removedPins: new Set(),
    sentAlone: new Set(),
    refused: new Set(),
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
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    snoozedUntil: th.snoozedAtMs === null ? null : SNOOZED_UNTIL,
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
    runtime: null,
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

function heardQueue(world: World, win: Win): ZenItem[] {
  const shells = [...win.shells.values()].map((raw) => JSON.parse(raw) as Shell);
  for (const shell of shells)
    if (shell.source.pendingRuntimeRequest !== null)
      shell.source.pendingRuntimeRequest.createdAt = DateTime.makeUnsafe(
        request(world, shell.source.pendingRuntimeRequest.id).createdMs,
      );
  return deriveZenQueue({ threads: shells as never, openItems: [], now: iso(world.clock) });
}

function threadInfo(win: Win, world: World): ReadonlyMap<string, ZenThreadInfo> {
  const info = new Map<string, ZenThreadInfo>();
  for (const raw of win.shells.values()) {
    const shell = JSON.parse(raw) as Shell;
    info.set(threadKey(shell.id), zenThreadInfo(shell as never, iso(world.clock)));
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
function commit(world: World, win: Win) {
  const index = world.txns.findIndex((txn) => txn.author === win.author);
  if (index < 0) return;
  const [txn] = world.txns.splice(index, 1);
  // What the user took back, or replaced with a later answer, is gone once the store ran it, or
  // at once when only this window held it.
  const judgeOps = (
    ops: ReadonlyArray<ZenOutboxOp>,
    results: ReadonlyArray<ZenOutboxOpResult>,
    onlyHere: boolean,
  ) =>
    ops.forEach((op, index) => {
      const result = results[index];
      if (result === undefined || !result.took) return;
      for (const gone of result.removed) {
        if (onlyHere && world.store.has(gone.id)) continue;
        const given = world.given.get(gone.commandId);
        // A closed page's changes reach the store through the window that took its hand-off.
        const own =
          given?.author === win.author ||
          (given !== undefined && windowOf(world, given.author) === undefined);
        if (given === undefined || given.end !== null || !own) continue;
        if (op.op === "take-back") given.end = "taken back";
        if (op.op === "queue" && gone.kind === "answer") given.end = "replaced";
      }
    });
  if (world.storageFull) {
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
      dispatch(world, win, { type: "store-failed", write: each.write });
    }
    return;
  }
  const { entries, results, gone } = applyZenOutboxOps(
    snapshot(world),
    txn!.ops,
    world.clock,
    world.gone,
  );
  judgeOps(txn!.ops, results, false);
  world.gone = gone;
  world.store.clear();
  for (const entry of Object.values(entries)) world.store.set(entry.id, entry);
  changed(world, win);
  dispatch(world, win, { type: "stored", write: txn!.write, entries, gone, results });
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
const cutResult: ZenSendResult = {
  kind: "failure",
  error: { _tag: "ConnectionTransientError" },
  interrupted: false,
  outcomeUnknown: true,
  message: "the socket closed",
};

/** Runs one event through a window's machine and plays the store and the server for its effects. */
function dispatch(world: World, win: Win, event: ZenEvent, wakes = false) {
  const { state, effects } = zenReduce(win.machine, event, {
    now: world.clock,
    newId: () => `c${world.nextId++}`,
  });
  win.machine = state;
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
    if (effect.type === "send") {
      const step = effect.step;
      const commandId = "commandId" in step ? (step.commandId as string) : effect.id;
      const outbox = effect.id.includes("#");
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
        base: outbox ? baseOf(commandId) : commandId,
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
            end: null,
          });
      }
      continue;
    }
    if (effect.type === "store") {
      world.txns.push({ author: win.author, write: effect.write, ops: effect.ops });
      continue;
    }
    if (effect.type === "composer") win.composer.push(effect.text);
    else if (effect.type === "toast") {
      win.toasts.push(effect.toast.kind);
      if ("about" in effect.toast)
        for (const commandId of effect.toast.about)
          world.told.set(commandId, effect.toast.kind === "lost" ? "lost" : "unsent");
    }
  }
  settleStore(world, win);
  // A send the machine gave up on after its bound runs on at the server, unheard. A direct send
  // given up no longer closes its item: nobody knows whether it landed, so the item shows again.
  if (world.windows[win.index] === win)
    for (const rpc of world.rpcs)
      if (rpc.window === win.index && rpc.orphan !== true && !awaited(win, rpc)) {
        rpc.orphan = true;
        if (rpc.outbox) continue;
        win.closedBy.delete(rpc.base);
        const answered = answerOf(rpc.step);
        if (answered !== null)
          win.unknown.set(answered, new Set([...(win.unknown.get(answered) ?? []), rpc.base]));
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

/** Where Zen should go after leaving `acted`: the next item the user saw that they did not close or answer. */
function expectedKeys(world: World, win: Win, expect: Expect): ReadonlyArray<string | null> {
  const listed = new Set(heardQueue(world, win).map((item) => item.key));
  const requestOf = (key: string) =>
    heardQueue(world, win).find((candidate) => candidate.key === key)?.requestId ?? null;
  // Its own answer on its way, sent from here or by another window from storage.
  const answered = (requestId: string) =>
    win.accepted.has(requestId) ||
    world.rpcs.some(
      (rpc) =>
        answerOf(rpc.step) === requestId &&
        (rpc.window === win.index || world.given.get(rpc.base)?.author === win.author),
    );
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
    if (key === expect.acted || !listed.has(key) || closedNow(world, win, key)) continue;
    const requestId = requestOf(key);
    if (requestId !== null && answered(requestId)) continue;
    fine.push(key);
    if (requestId === null || !tookOne(requestId)) return fine;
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
  const wants = expectedKeys(world, win, expect);
  // With nothing after it, the view stays on whatever still waits that the user did not close.
  const stays =
    wants.includes(null) &&
    (now === null ||
      (heardQueue(world, win).some((item) => item.key === now) && !closedNow(world, win, now)));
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
  if (given?.end === "taken back" || given?.end === "replaced")
    violate(world, "once", `${rpc.base}, ${given.end}, was sent`);
  const requestId = answerOf(step);
  // A command id keeps the outcome the server gave it first.
  if (world.refused.has(commandId)) {
    rpc.taken = "refused";
    return;
  }
  if (world.applied.has(commandId)) {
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
  const leave = world.leaves.get(rpc.base);
  switch (step.kind) {
    case "message": {
      // Notes of a Done or Keep go with its reply; other notes with what they were pinned for.
      const target = commandId.endsWith(":notes")
        ? null
        : (world.noteTargets.get(commandId) ?? null);
      deliverText(world, thread, step.message.text, target);
      th!.visitedMs = world.clock;
      break;
    }
    case "snooze":
      th!.snoozedAtMs = world.clock;
      th!.wakes = rpc.wakes;
      break;
    case "unsnooze":
      th!.snoozedAtMs = null;
      break;
    case "pin":
      th!.pinned = true;
      break;
    case "unpin":
      th!.pinned = false;
      break;
    case "visit":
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
      th!.visitedMs = UNSEEN;
      break;
    default:
      break;
  }
  const landed = world.landedSteps.get(rpc.base) ?? new Set<string>();
  landed.add(step.kind);
  world.landedSteps.set(rpc.base, landed);
  // One press of Done, Keep or Remind lands once, until the user brings the item back.
  if (leave !== undefined && (step.kind === "visit" || step.kind === "snooze")) {
    const since = world.undoneAt.get(`${leave.window}:${leave.key}`) ?? -1;
    const twice = [...world.leaves].find(
      ([other, earlier]) =>
        other !== rpc.base &&
        earlier.window === leave.window &&
        earlier.key === leave.key &&
        earlier.pressedAt > since &&
        leaveLanded(world, other),
    );
    if (twice !== undefined)
      violate(
        world,
        "once",
        `${leave.key} was left twice from w${leave.window}: ${twice[0]} and ${rpc.base}`,
      );
  }
  world.applied.add(commandId);
  if (thread !== "") touch(world, thread);
  rpc.taken = "ok";
}

/** The step of a send an rpc is: an outbox step names itself in its send id. */
const stepName = (rpc: Rpc) => (rpc.outbox ? rpc.id.split("#")[1]! : rpc.step.kind);

/** A command the user gave landed: whole, or the step that ends a Done, Keep or Remind. */
const landedCommand = (world: World, commandId: string) =>
  world.applied.has(commandId) || leaveLanded(world, commandId);

/** A Done or Keep lands with its reply read; a Remind with its thread snoozed. */
function leaveLanded(world: World, commandId: string) {
  const leave = world.leaves.get(commandId);
  const steps = world.landedSteps.get(commandId);
  if (leave === undefined || steps === undefined) return false;
  return steps.has(leave.action === "snooze" ? "snooze" : "visit");
}

/** The request pins kept under a key were made for, or null for an item's reply. */
const pinsTargetRequest = (world: World, key: string) => {
  const id = key.slice(`request:${ENV}:`.length);
  return world.requests.some((candidate) => candidate.id === id) ? id : null;
};

/** A message reaches its thread: every pin in it was made for the request it goes with, after its answer. */
function deliverText(world: World, thread: string, text: string, target: string | null) {
  world.messages.push({ thread, text });
  for (const [id, pin] of world.pins) {
    if (!text.includes(label(id)) || world.sentAlone.has(id)) continue;
    const author = pin.author;
    if (pin.meant !== target)
      violate(
        world,
        "pins",
        `pin ${id} for ${pin.meant ?? "the reply"} went with ${target ?? "a reply"}`,
      );
    else if (
      target !== null &&
      truth(world, target, author) !== "here" &&
      ![...world.applied].some(
        (commandId) =>
          world.given.get(commandId)?.requestId === target &&
          world.given.get(commandId)?.author === author,
      )
    )
      violate(world, "pins", `notes for ${target} went out without its answer`);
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

function settleRpc(world: World, rpc: Rpc, outcome: "ok" | "refused" | "unknown") {
  const win = world.windows[rpc.window];
  const before = win.machine.currentKey;
  const waited = awaited(win, rpc);
  if (outcome === "unknown") world.cuts.set(rpc.id, rpc.commandId);
  dispatch(world, win, {
    type: "sent",
    id: rpc.id,
    result: outcome === "ok" ? okResult : outcome === "refused" ? refusedResult : cutResult,
  });
  if (!waited) return;
  // A step that landed before the last one of its send leaves the item where it is.
  if (outcome === "ok" && rpc.outbox && ["notes", "pin"].includes(stepName(rpc))) return;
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
  // A queued reply whose send may not have landed still waits to go, so its item stays closed.
  const waits = rpc.outbox && outcome === "unknown";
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
    const returned = before === null && shown !== null && !closedNow(world, win, shown.key);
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
  win.heardAt.set(thread, (win.heardAt.get(thread) ?? 0) + 1);
  dispatch(world, win, {
    type: "queue",
    items: heardQueue(world, win),
    threads: threadInfo(win, world),
  });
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
  for (const set of Object.values(old.machine.pins))
    for (const pin of set.pins) world.pinsClosedWithPage.add(pin.id);
  const handed = zenHandOff(old.machine);
  if (handed.length > 0 && world.storageFull && handOffFails) {
    for (const op of handed) if (op.op === "queue") world.handOffFailed.add(op.entry.commandId);
  } else if (handed.length > 0) world.handOffs.push(handed);
  for (const rpc of world.rpcs) if (rpc.window === index) rpc.orphan = true;
  for (let at = world.txns.length - 1; at >= 0; at--)
    if (world.txns[at]!.author === old.author) world.txns.splice(at, 1);
  world.reloads += 1;
  const win = newWin(index, `w${index}.${world.reloads}`);
  win.config = false;
  win.heardStorage = world.storageVersion;
  world.windows[index] = win;
  // The new page takes what closed pages handed on as it mounts, before its first read returns.
  adoptHandOffs(world, win);
  dispatch(world, win, { type: "stored", write: null, entries: snapshot(world), gone: world.gone });
  connectWindow(world, win);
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
  add(`${w} types`, (world) => {
    const dock = zenCardView(win.machine).dockSection;
    if (dock !== null) win.chose.set(thread, dock.requestId);
    dispatch(world, win, { type: "dock-text", text: `typed-${world.nextId++}` });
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
          entry.queuedBy === win.machine.windowId && !queuedBefore.has(entry.commandId as string),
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
      win.expect.set(commandId, expectMove(win, from, card.key));
      const closed = closer(world, win, card.key, thread);
      if (world.rpcs.some((rpc) => rpc.base === commandId)) closed.sentClosed = true;
      win.closedBy.set(commandId, closed);
      world.leaves.set(commandId, {
        window: win.index,
        author: win.author,
        key: card.key,
        action: event.type,
        pressedAt: world.clock,
      });
      if (event.type === "snooze") win.snoozedHere.add(thread);
    });
  if (!win.machine.view.keptShown)
    closing(`${w} snoozes`, { type: "snooze", until: SNOOZED_UNTIL });
  if (card.kind === "reply") {
    closing(`${w} done`, { type: "done" });
    closing(`${w} keeps`, { type: "keep" });
  }
  if (win.machine.undo?.revert != null)
    add(`${w} undoes`, (world) => {
      const item = win.machine.undo?.itemKey;
      if (item != null) {
        reopen(win, item);
        world.undoneAt.set(`${win.index}:${item}`, world.clock);
      }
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
  const add = (name: string, run: (world: World, n: number) => void) =>
    out[group].push([name, run]);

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
    add(th.subagent ? `subagent on ${thread} done` : `subagent asks on ${thread}`, (w) => {
      th.subagent = !th.subagent;
      touch(w, thread);
    });
    add(`guest writes on ${thread}`, (w) => {
      th.guests += 1;
      touch(w, thread);
    });
    for (const win of world.windows)
      if (th.snoozedAtMs !== null && win.snoozedHere.has(thread))
        add(`w${win.index} undoes the snooze of ${thread}`, (w) => {
          th.snoozedAtMs = null;
          touch(w, thread);
          win.snoozedHere.delete(thread);
          for (const leave of w.leaves.values())
            if (leave.window === win.index && leave.key.includes(`:${thread}`))
              w.undoneAt.set(`${win.index}:${leave.key}`, w.clock);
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
      if (win.shells.get(thread) !== JSON.stringify(shellOf(world, thread)))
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
        win.heardStorage = w.storageVersion;
        dispatch(w, win, { type: "stored", write: null, entries: snapshot(w), gone: w.gone });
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
          w.refused.add(id);
        });
      if (rpc.orphan === true)
        add(`${id} never arrives`, (w) => void w.rpcs.splice(w.rpcs.indexOf(rpc), 1));
    } else
      add(`reply ${id}`, (w) => {
        w.rpcs.splice(w.rpcs.indexOf(rpc), 1);
        settle(w, rpc, rpc.taken!);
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
    pass(w, QUIET_MS);
  });
  // Less than a step's bound, so one window can look while another's step is still out.
  add("a moment passes", (w) => {
    pass(w, MOMENT_MS);
  });
  add(world.storageFull ? "storage recovers" : "storage full", (w) => {
    w.storageFull = !w.storageFull;
  });
  for (const win of world.windows) {
    add(`w${win.index} reloads`, (w, n) => reload(w, win.index, n % 2 === 1));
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
    const held =
      leaveLanded(world, commandId) ||
      world.rpcs.some((rpc) => rpc.base === commandId && rpc.orphan !== true) ||
      [...stored(world), ...pendingEntries(world)].some(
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
    // A failure shows on the item's card in every window that reads the store, or, while the
    // device cannot store it, in the window that holds it.
    const refused = (entry: ZenOutboxEntry) =>
      entry.commandId === commandId && entry.settled?.outcome === "refused";
    const shown =
      stored(world).some(refused) || world.windows.some((win) => entriesOf(win).some(refused));
    // A later Done, Keep or Remind on the item, from any window, takes the failure's place.
    const again = [...world.leaves].some(
      ([other, later]) => later.key === leave.key && number(other) > number(commandId),
    );
    if (shown) world.leavesShownFailed.add(commandId);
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
  const holds = (commandId: string, author: Author) =>
    stores.has(commandId) ||
    sending.has(commandId) ||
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
            other.end === "replaced"),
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
    else {
      violate(world, "once", `${commandId} for ${given.requestId ?? "a reply"} was lost`);
      continue;
    }
    if (
      (given.end === "refused" || given.end === "lost") &&
      given.text !== null &&
      !world.windows.some((win) => win.composer.some((text) => text.includes(given.text!)))
    )
      violate(world, "once", `${commandId}'s text was lost`);
  }
}

/** The rules that hold after every step, for each window. */
function check(world: World) {
  trackGiven(world);
  endGiven(world);
  endLeaves(world);
  endUndos(world);
  for (const win of world.windows) {
    const w = `w${win.index}`;
    const card = win.machine.view.current;
    // A card shows each request it showed; the card changing starts over.
    if ((card?.key ?? null) !== win.cardKey) {
      win.cardKey = card?.key ?? null;
      win.seenOnCard.clear();
    }
    for (const section of liveSections(win)) win.seenOnCard.add(section.requestId);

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
    for (const section of shown) {
      if (section.ended === null || section.ended === "gone") continue;
      const was = truth(world, section.requestId, win.author);
      if (section.ended !== was)
        violate(
          world,
          "elsewhere",
          `${w}: ${section.requestId} shows ${section.ended}, but it was ${was}`,
        );
    }
    // A card that left the list says how its own request ended in its banner.
    const banner =
      card !== null && win.machine.view.keptShown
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
        if ((win.unknown.get(id)?.size ?? 0) > 0 && was === "elsewhere") continue;
        // The other window's answer took the place of one given here while this one did not look.
        if (was === "elsewhere" && unseenReplacement(world, win, id)) continue;
        // An answer waiting in the outbox may yet be the one that took it, whichever window sends it.
        if (
          was === "elsewhere" &&
          entriesOf(win).some(
            (entry) =>
              entry.kind === "answer" && entry.requestId === id && entry.settled === undefined,
          )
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
    if (win.machine.view.keptShown && card !== null && win.machine.card.pending !== null) {
      const ended = shown.filter((section) => section.ended !== null && section.ended !== "gone");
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
      if (env.ZEN_MODEL_TRACE !== undefined)
        world.settles.push(`\n  settles: ${pick[0]} ${traceOf(world)}`);
      continue;
    }
    // Something still waits to go: a claim of a window that is gone, or a wait after a cut send.
    if (
      world.windows.some((win) => Object.keys(win.machine.outbox.sending).length > 0) ||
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
    if (world.messages.some((message) => message.text.includes(label(id)))) continue;
    if (world.windows.some((win) => win.composer.some((text) => text.includes(label(id)))))
      continue;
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
    const win = world.windows[pin.window];
    // A pin only a page's memory held, never given to the outbox or given back to the page, went
    // with that page on a reload.
    if (
      win.author !== pin.author &&
      (!world.queuedPins.has(id) || world.pinsClosedWithPage.has(id))
    )
      continue;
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
    const reachable =
      set.requestId === null
        ? viewKeys(win).includes(key) ||
          win.machine.view.current?.key === key ||
          world.threads.get(thread)!.snoozedAtMs !== null
        : (request(world, set.requestId).status === "pending" && !hides(win, set.requestId)) ||
          (cardListed && win.machine.view.current?.thread.threadId !== thread) ||
          world.threads.get(thread)!.snoozedAtMs !== null;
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
    step(world, n);
    trackGiven(world);
    if (env.ZEN_MODEL_TRACE !== undefined) trail[trail.length - 1] += ` ${traceOf(world)}`;
    check(world);
    const found = fail();
    if (found !== null) return { names, failure: found };
  }
  names.push("(everything settles)");
  trail.push("(everything settles)");
  quiesce(world);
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
      { numRuns: Number(env.ZEN_MODEL_RUNS ?? 300), ...replay },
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
      { numRuns: Number(env.ZEN_MODEL_RUNS ?? 300), ...replay },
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
      "c2 never arrives#14315",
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
];

describe("Zen model regressions", () => {
  it.each(REGRESSIONS)("$rule: $name", ({ rule, threads, script }) => {
    const { failure, missing } = run(threads, { script }, new Set([rule]));
    if (missing !== undefined) throw new Error(missing);
    if (failure !== null) throw new Error(failure);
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
