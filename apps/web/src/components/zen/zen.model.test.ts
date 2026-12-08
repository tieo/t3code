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
  zenCardView,
  zenMachine,
  zenReduce,
  zenRequestState,
  type ZenEffect,
  type ZenEvent,
  type ZenMachine,
  type ZenThreadInfo,
} from "./zenMachine";
import type { ZenOutboxEntry } from "./zenOutbox";

const ENV = "env";
const THREADS = ["t1", "t2", "t3"] as const;
const START = Date.parse("2026-12-08T12:00:00.000Z");
const SNOOZED_UNTIL = "2026-12-20T12:00:00.000Z";
const STORAGE_KEY = "t3code:zen-outbox:v2";
const MAX_REQUESTS = 7;
// Longer than a send counts as on its way, so a send whose window went quiet goes out again.
const QUIET_MS = 3 * 60_000;
const UNSEEN = START - 3_600_000;

type Status = "pending" | "resolved" | "cancelled" | "expired";
type Author = "w0" | "w1" | "elsewhere";
type Rule = "reachable" | "elsewhere" | "once" | "pins" | "moves" | "picked";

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
  snoozedAtMs: number | null;
  wakes: boolean;
  subagent: boolean;
  guests: number;
  runMs: number | null;
  visitedMs: number;
  updatedMs: number;
}

type SendEffect = Extract<
  ZenEffect,
  { type: "respond" | "decide" | "feedback" | "message" | "snooze" | "read" }
>;

interface Rpc {
  readonly window: 0 | 1;
  readonly effect: SendEffect;
  readonly wakes: boolean;
  taken: "ok" | "refused" | null;
  notesApplied: boolean;
  /** The server took the answer while still listing its request. */
  stays?: boolean;
}

/** An answer or message given in Zen, and how it ended. */
interface Given {
  readonly author: "w0" | "w1";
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
  readonly author: "w0" | "w1";
  machine: ZenMachine;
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
  readonly storage: Map<string, string>;
  storageVersion: number;
  readonly windows: [Win, Win];
  readonly rpcs: Rpc[];
  readonly given: Map<string, Given>;
  readonly pins: Map<string, { readonly window: 0 | 1; readonly meant: string | null }>;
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
    { readonly window: 0 | 1; readonly key: string; readonly action: "snooze" | "done" | "keep" }
  >;
  /** What settling took, step by step, for ZEN_MODEL_TRACE. */
  readonly settles: string[];
}

const iso = (ms: number) => new Date(ms).toISOString();
const threadKey = (thread: string) => `${ENV}:${thread}`;
const mark = (requestId: string) => zenRequestMark(ENV, requestId);
const label = (pin: string) => `<${pin}>`;

const newWin = (index: 0 | 1): Win => ({
  index,
  author: index === 0 ? "w0" : "w1",
  machine: zenMachine(index === 0 ? "w0" : "w1", {}),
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
    storage: new Map(),
    storageVersion: 0,
    windows: [newWin(0), newWin(1)],
    rpcs: [],
    given: new Map(),
    pins: new Map(),
    removedPins: new Set(),
    sentAlone: new Set(),
    refused: new Set(),
    violations: [],
    noteTargets: new Map(),
    leaves: new Map(),
    told: new Map(),
    settles: [],
  };
}

const violate = (world: World, rule: Rule, text: string) => world.violations.push({ rule, text });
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
    info.set(threadKey(shell.id), {
      runtimeMode: "full-access",
      interactionMode: "default",
      waiting:
        shell.hasPendingApprovals ||
        shell.hasPendingUserInput ||
        shell.source.pendingRuntimeRequest !== null,
      snoozed: shell.snoozedUntil !== null && shell.snoozedUntil > iso(world.clock),
    });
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

// The device's storage, shared by both windows; a full device refuses every write.

/** A window's own write needs no event, but one it writes over is still on its way to it. */
function changed(world: World, win: Win) {
  const caughtUp = win.heardStorage === world.storageVersion;
  world.storageVersion += 1;
  if (caughtUp) win.heardStorage = world.storageVersion;
}

function storageOf(world: World, win: Win) {
  return {
    getItem: (key: string) => world.storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (world.storageFull) throw new Error("QuotaExceededError");
      if (world.storage.get(key) !== value) changed(world, win);
      world.storage.set(key, value);
    },
    removeItem: (key: string) => {
      if (world.storage.has(key)) changed(world, win);
      world.storage.delete(key);
    },
  };
}

const sendTypes = new Set(["respond", "decide", "feedback", "message", "snooze", "read"]);
const isSend = (effect: ZenEffect): effect is SendEffect => sendTypes.has(effect.type);
const threadOfEffect = (effect: SendEffect) => effect.thread.threadId;
const answerOf = (effect: SendEffect) =>
  effect.type === "respond" || effect.type === "decide"
    ? (effect.requestId as string)
    : effect.type === "feedback"
      ? (effect.approval.requestId as string)
      : null;

/** Runs one event through a window's machine and does what it returns, as ZenEffects does. */
function dispatch(world: World, win: Win, event: ZenEvent, wakes = false) {
  const held = new Map(entriesOf(win).map((entry) => [entry.commandId as string, entry]));
  const storedBefore = stored(world);
  const { state, effects } = zenReduce(win.machine, event, {
    storage: storageOf(world, win),
    now: world.clock,
    newId: () => `c${world.nextId++}`,
  });
  win.machine = state;
  for (const effect of effects) {
    if (isSend(effect)) {
      world.rpcs.push({ window: win.index, effect, wakes, taken: null, notesApplied: false });
      const closed = win.closedBy.get(effect.commandId);
      if (closed !== undefined && closed.sentClosed === undefined)
        closed.sentClosed = closed.heard === (win.heardAt.get(closed.thread) ?? 0);
      const outbox = "outbox" in effect && effect.outbox;
      if (!outbox && (effect.type === "message" || answerOf(effect) !== null))
        world.given.set(effect.commandId, {
          author: win.author,
          requestId: answerOf(effect),
          offline: false,
          text: null,
          end: null,
        });
      continue;
    }
    if (effect.type === "reopen") {
      const th = world.threads.get(effect.item.thread.threadId)!;
      th.visitedMs = UNSEEN;
      touch(world, effect.item.thread.threadId);
    } else if (effect.type === "composer") win.composer.push(effect.text);
    else if (effect.type === "toast") {
      win.toasts.push(effect.toast.kind);
      // What left this window's outbox with the word goes on record, whenever storage follows.
      if (effect.toast.kind === "unsent" || effect.toast.kind === "lost") {
        const toast = effect.toast;
        const kept = new Set(entriesOf(win).map((entry) => entry.commandId as string));
        // Its writes read storage, so they may drop entries it had not heard of yet.
        const still = new Set(stored(world).map((entry) => entry.commandId as string));
        const dropped = storedBefore.filter((entry) => !still.has(entry.commandId as string));
        for (const [commandId, entry] of [
          ...held,
          ...dropped.map((entry) => [entry.commandId as string, entry] as const),
        ])
          if (
            !kept.has(commandId) &&
            (toast.kind === "lost" ||
              // An answer's word covers the notes that went with it.
              ((toast.entry === "answer" || entry.kind === toast.entry) &&
                entry.threadId === toast.thread.threadId))
          )
            world.told.set(commandId, toast.kind);
      }
    }
  }
  // A refusal another window marked in storage opens what this window's send closed, once read,
  // even while its own send of the same stored command is still out.
  for (const commandId of win.closedBy.keys())
    if (
      world.refused.has(commandId) &&
      !entriesOf(win).some((entry) => entry.commandId === commandId) &&
      !sentDirectly(world, win, commandId)
    ) {
      win.closedBy.delete(commandId);
      win.expect.delete(commandId);
    }
}

function entriesOf(win: Win): ReadonlyArray<ZenOutboxEntry> {
  return Object.values(win.machine.outbox.entries);
}

function stored(world: World): ReadonlyArray<ZenOutboxEntry> {
  const raw = world.storage.get(STORAGE_KEY);
  return raw === undefined
    ? []
    : Object.values((JSON.parse(raw) as { entries: Record<string, ZenOutboxEntry> }).entries);
}

/** Notes entries and answers given offline, as each window queues them. */
function trackGiven(world: World) {
  for (const win of world.windows)
    for (const entry of entriesOf(win)) {
      if (entry.kind === "message" && entry.pins !== undefined)
        world.noteTargets.set(entry.commandId, entry.pins.requestId ?? null);
      if (entry.kind === "read" || entry.kind === "snooze") continue;
      if (!world.given.has(entry.commandId))
        world.given.set(entry.commandId, {
          author: entry.queuedBy === "w1" ? "w1" : "w0",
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
        // A send on its way keeps its item closed, if the item was still closed when it went.
        (closer.sentClosed === true &&
          world.rpcs.some(
            (rpc) => rpc.window === win.index && rpc.effect.commandId === commandId,
          ))),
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
  /** Whether the item was still closed when the send went out; unset until it does. */
  sentClosed?: boolean | undefined;
}

function closer(win: Win, key: string, thread: string): Closer {
  return { key, thread, heard: win.heardAt.get(thread) ?? 0 };
}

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
        answerOf(rpc.effect) === requestId &&
        (rpc.window === win.index || world.given.get(rpc.effect.commandId)?.author === win.author),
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
  world.rpcs.some(
    (rpc) =>
      rpc.window === win.index &&
      rpc.effect.commandId === commandId &&
      !("outbox" in rpc.effect && rpc.effect.outbox),
  );

/**
 * A write reads storage first, so any step can bring word that a send this window is waiting on
 * landed from another window; the view then leaves the item as on its own reply.
 */
function heardLanding(world: World, win: Win, before: string | null): boolean {
  let heard = false;
  for (const [commandId, expect] of win.expect) {
    if (
      !world.applied.has(commandId) ||
      entriesOf(win).some((entry) => entry.commandId === commandId) ||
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
  const effect = rpc.effect;
  const commandId = effect.commandId;
  const given = world.given.get(commandId);
  if (given?.end === "taken back" || given?.end === "replaced")
    violate(world, "once", `${commandId}, ${given.end}, was sent`);
  const requestId = answerOf(effect);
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
  const author = given?.author ?? (rpc.window === 0 ? "w0" : "w1");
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
    if (effect.type === "feedback") deliverText(world, found.thread, effect.text, requestId);
    world.applied.add(commandId);
    touch(world, found.thread);
    rpc.taken = "ok";
    return;
  }
  if (effect.type === "message") {
    const target =
      effect.notesKey !== null
        ? pinsTargetRequest(world, effect.notesKey)
        : (world.noteTargets.get(commandId) ?? null);
    deliverText(world, effect.thread.threadId, effect.message.text, target);
    world.threads.get(effect.thread.threadId)!.visitedMs = world.clock;
  } else if (effect.type === "snooze") {
    const th = world.threads.get(effect.thread.threadId)!;
    th.snoozedAtMs = world.clock;
    th.wakes = rpc.wakes;
  } else if (effect.type === "read") {
    const thread = effect.thread.threadId;
    if (effect.notes !== null) deliverText(world, thread, effect.notes.text, null);
    rpc.notesApplied = true;
    // Read as of when the user read it: a reply that came after stays unread.
    const th = world.threads.get(thread)!;
    if (effect.readAt !== null)
      th.visitedMs = Math.max(th.visitedMs, Date.parse(effect.readAt) + 1);
  }
  world.applied.add(commandId);
  touch(world, threadOfEffect(effect));
  rpc.taken = "ok";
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
    const author = pin.window === 0 ? "w0" : "w1";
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
  const win = world.windows[rpc.window];
  const before = win.machine.currentKey;
  dispatch(world, win, {
    type: "settled",
    commandId: rpc.effect.commandId,
    outcome,
    message: null,
    ...(rpc.effect.type === "read" ? { notesSent: rpc.notesApplied } : {}),
  });
  const expect = win.expect.get(rpc.effect.commandId);
  win.expect.delete(rpc.effect.commandId);
  const answered = answerOf(rpc.effect);
  // The window that gave the answer hears of it too, from the deliverer's mark in storage.
  if (answered !== null && outcome === "ok" && rpc.stays === true) {
    win.accepted.add(answered);
    const author = world.given.get(rpc.effect.commandId)?.author;
    if (author !== undefined) world.windows[author === "w0" ? 0 : 1].accepted.add(answered);
  }
  // A send whose outcome is unknown said so in its failure; how its request ended is unclear.
  const commandId = rpc.effect.commandId as string;
  // The window that gave the answer cannot know either, whichever window sent it.
  const givenBy = world.given.get(commandId)?.author;
  const knowers = new Set([
    win,
    ...(givenBy === undefined ? [] : [world.windows[givenBy === "w0" ? 0 : 1]]),
  ]);
  for (const knower of knowers) {
    if (answered !== null && outcome === "unknown")
      knower.unknown.set(answered, new Set([...(knower.unknown.get(answered) ?? []), commandId]));
    // A refusal of a command id proves no earlier send of that command landed.
    if (answered !== null && outcome === "refused") knower.unknown.get(answered)?.delete(commandId);
  }
  // A queued reply whose send may not have landed still waits to go, so its item stays closed.
  const waits = "outbox" in rpc.effect && rpc.effect.outbox && outcome === "unknown";
  // It goes again later; whether its item is still closed then is decided then.
  const closed = win.closedBy.get(rpc.effect.commandId);
  if (waits && closed !== undefined) closed.sentClosed = undefined;
  // Another window's word in storage that the same command landed moves this one as well.
  const heardLanded =
    waits &&
    world.applied.has(commandId) &&
    !entriesOf(win).some((entry) => entry.commandId === commandId);
  if (outcome !== "ok" && !heardLanded) {
    if (!waits) win.closedBy.delete(rpc.effect.commandId);
    // Its retry still leaves the item once it lands.
    else if (expect !== undefined) win.expect.set(rpc.effect.commandId, expect);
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
  for (const win of world.windows)
    dispatch(world, win, {
      type: "connected",
      environmentIds: new Set(world.online ? [ENV] : []),
    });
}

/** A send of a new answer, not a retry of one given before that went out meanwhile. */
const answers = (world: World, rpc: Rpc, known: ReadonlySet<string>) =>
  answerOf(rpc.effect) !== null && !known.has(rpc.effect.commandId);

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
      const rpc = world.rpcs
        .slice(sent)
        .find((candidate) => !("outbox" in candidate.effect && candidate.effect.outbox));
      // A reply leaves a card where nothing waits, once a card that asks has loaded its requests.
      const asking = card.kind === "question" || card.kind === "approval";
      const nothingWaits = live === 0 && (!asking || view.heard);
      const leaves =
        rpc === undefined ? false : answerOf(rpc.effect) !== null ? live <= 1 : nothingWaits;
      if (rpc !== undefined && leaves) {
        win.expect.set(rpc.effect.commandId, expectMove(win, from, card.key));
        if (answerOf(rpc.effect) === null)
          win.closedBy.set(rpc.effect.commandId, closer(win, card.key, thread));
      }
      const queued = entriesOf(win).filter(
        (entry) =>
          entry.queuedBy === win.machine.windowId && !queuedBefore.has(entry.commandId as string),
      );
      if (rpc === undefined && queued.length > 0 && nothingWaits) {
        for (const entry of queued)
          win.closedBy.set(entry.commandId, closer(win, card.key, thread));
        checkMove(world, win, expectMove(win, from, card.key), current);
      } else if (win.machine.currentKey !== current && !heardLanding(world, win, current))
        violate(world, "moves", `${w} moved on sending the dock`);
    });
  add(`${w} pins`, (world) => {
    const id = `p${world.nextId++}`;
    const target = meant(world, win);
    world.pins.set(id, { window: win.index, meant: target?.requestId ?? null });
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
      const closed = closer(win, card.key, thread);
      if (world.rpcs.some((rpc) => rpc.effect.commandId === commandId)) closed.sentClosed = true;
      win.closedBy.set(commandId, closed);
      world.leaves.set(commandId, { window: win.index, key: card.key, action: event.type });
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
      if (item != null) reopen(win, item);
      dispatch(world, win, { type: "undo" });
    });
  for (const entry of entriesOf(win))
    if (
      entry.queuedBy === win.machine.windowId &&
      entry.attemptedAt === undefined &&
      entry.settled === undefined
    )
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
        dispatch(w, win, { type: "storage" });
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
    const id = rpc.effect.commandId;
    if (rpc.taken === null) {
      add(`server takes ${id}`, (w) => take(w, rpc, false));
      if (answerOf(rpc.effect) !== null && rpc.effect.type !== "feedback")
        add(`server accepts ${id}, the request stays`, (w) => take(w, rpc, true));
      // The agent turns an answer down while its request waits on, as a provider error does, or
      // the server a Done, Keep or Remind.
      if (
        (answerOf(rpc.effect) !== null ||
          rpc.effect.type === "read" ||
          rpc.effect.type === "snooze") &&
        !world.applied.has(id)
      )
        add(`server refuses ${id}`, (w) => {
          rpc.taken = "refused";
          w.refused.add(id);
        });
    } else
      add(`reply ${id}`, (w) => {
        w.rpcs.splice(w.rpcs.indexOf(rpc), 1);
        settle(w, rpc, rpc.taken!);
      });
  }
  for (const win of world.windows)
    if (world.rpcs.some((rpc) => rpc.window === win.index))
      add(`w${win.index} socket drops`, (w) => {
        for (const rpc of w.rpcs.filter((candidate) => candidate.window === win.index)) {
          w.rpcs.splice(w.rpcs.indexOf(rpc), 1);
          settle(w, rpc, "unknown");
        }
      });
  add(world.online ? "offline" : "online", (w) => {
    w.online = !w.online;
    connect(w);
  });

  // The device and its windows.
  group = "device";
  add("time passes", (w) => {
    w.clock += QUIET_MS;
    for (const win of w.windows) dispatch(w, win, { type: "tick" });
  });
  add(world.storageFull ? "storage recovers" : "storage full", (w) => {
    w.storageFull = !w.storageFull;
  });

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
    const win = world.windows[leave.window];
    const held =
      world.applied.has(commandId) ||
      world.rpcs.some((rpc) => rpc.effect.commandId === commandId) ||
      stored(world).some((entry) => entry.commandId === commandId) ||
      entriesOf(win).some((entry) => entry.commandId === commandId);
    if (held) continue;
    const failed = (win.machine as { failed?: Readonly<Record<string, unknown>> }).failed;
    const again = [...world.leaves].some(
      ([other, later]) =>
        later.window === leave.window &&
        later.key === leave.key &&
        number(other) > number(commandId),
    );
    if (failed?.[leave.key] === undefined && !again)
      violate(
        world,
        "once",
        `${commandId}, ${leave.action} on ${leave.key}, was lost without a word`,
      );
    world.leaves.delete(commandId);
  }
}

/** How each answer or message given offline ended, once nothing holds it any more. */
function endGiven(world: World) {
  // Nothing given is lost: it is delivered, kept, refused with word, or a later answer to its
  // request from this device took its place.
  // Held where it can still go out: in storage, in the window that queued it, or on its way. A
  // copy another window has not heard is gone already.
  const stores = new Set(stored(world).map((entry) => entry.commandId as string));
  const sending = new Set(world.rpcs.map((rpc) => rpc.effect.commandId as string));
  const holds = (commandId: string, author: "w0" | "w1") =>
    stores.has(commandId) ||
    sending.has(commandId) ||
    entriesOf(world.windows[author === "w0" ? 0 : 1]).some(
      (entry) => entry.commandId === commandId,
    );
  const held = {
    has: (commandId: string) => holds(commandId, world.given.get(commandId)?.author ?? "w0"),
  };
  const number = (commandId: string) => Number(commandId.slice(1));
  for (const [commandId, given] of world.given) {
    if (!given.offline || given.end !== null || held.has(commandId) || world.applied.has(commandId))
      continue;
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
          answerOf(rpc.effect) === requestId &&
          (rpc.window === win.index ||
            world.given.get(rpc.effect.commandId)?.author === win.author),
      ) ||
      // Tried once and kept to try again: still on its way.
      stored(world).some(
        (entry) =>
          entry.kind === "answer" &&
          entry.requestId === requestId &&
          entry.queuedBy === win.machine.windowId &&
          entry.attemptedAt !== undefined &&
          entry.settled === undefined,
      );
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
            win.closedBy.has(rpc.effect.commandId) &&
            threadOfEffect(rpc.effect) === thread,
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
              answerOf(rpc.effect) === id &&
              (rpc.window === win.index ||
                world.given.get(rpc.effect.commandId)?.author === win.author),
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
        `${entry.commandId}${entry.settled === undefined ? "" : `:${entry.settled.outcome}`}`,
    );
    return `${win.machine.currentKey} view=${win.machine.view.current?.key ?? null} [${sections}] chosen=${win.machine.chosen[`${ENV}:${thread}`] ?? "-"} answers={${answers}} outbox=${entries} closing=${Object.keys(win.machine.closing)} leaving=${Object.keys(win.machine.leaving)} failed=${Object.keys(win.machine.failed)} pins=${Object.entries(win.machine.pins).map(([key, set]) => `${key}:${set.pins.map((pin) => pin.id)}`)}`;
  });
  const rpcs = world.rpcs.map(
    (rpc) => `w${rpc.window}:${rpc.effect.type}:${rpc.effect.commandId}:${rpc.taken ?? "-"}`,
  );
  return `\n    w0: ${windows[0]}\n    w1: ${windows[1]}\n    rpcs: ${rpcs}`;
}

/** Brings every window up to date: online, every send answered, everything heard. */
function quiesce(world: World) {
  world.storageFull = false;
  if (!world.online) {
    world.online = true;
    connect(world);
  }
  for (let round = 0; round < 400; round++) {
    const all = steps(world);
    const pick =
      all.hear[0] ??
      all.network.find(
        ([name]) =>
          name.startsWith("reply") || (name.startsWith("server takes") && !name.includes("stays")),
      ) ??
      null;
    if (pick !== null) {
      pick[1](world, 0);
      trackGiven(world);
      if (env.ZEN_MODEL_TRACE !== undefined)
        world.settles.push(`\n  settles: ${pick[0]} ${traceOf(world)}`);
      continue;
    }
    if (
      world.windows.some(
        (win) =>
          Object.keys(win.machine.outbox.retryAt).length > 0 ||
          Object.keys(win.machine.outbox.inFlight).length > 0,
      )
    ) {
      world.clock += QUIET_MS;
      for (const win of world.windows) dispatch(world, win, { type: "tick" });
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
    // Notes of a Done or Keep still waiting to go out, which carry the pin or give it back.
    const waiting = [...stored(world), ...world.windows.flatMap((other) => entriesOf(other))];
    if (
      waiting.some(
        (entry) =>
          entry.kind === "read" &&
          entry.settled?.outcome !== "ok" &&
          entry.notes?.text.includes(label(id)) === true,
      )
    )
      continue;
    const win = world.windows[pin.window];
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

function run(
  threadCount: number,
  choices: ReadonlyArray<number>,
  rules: ReadonlySet<Rule>,
  /** The steps a sequence takes from; all of them unless narrowed. */
  only?: (kind: Group, name: string) => boolean,
): { readonly names: ReadonlyArray<string>; readonly failure: string | null } {
  const world = fresh(threadCount);
  const names: string[] = [];
  const trail: string[] = [];
  connect(world);
  const own = () =>
    world.windows.map(
      (win) =>
        new Set(
          entriesOf(win)
            .filter((entry) => entry.queuedBy === win.machine.windowId)
            .map((entry) => entry.commandId as string),
        ),
    );
  const fail = () => {
    const found = world.violations.find((violation) => rules.has(violation.rule));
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
    return `${trail.join(" → ")}\n  ✗ ${found.text}${trace}${world.settles.join("")}`;
  };
  for (const choice of choices) {
    const groups = Object.entries(steps(world))
      .map(([kind, group]) =>
        only === undefined
          ? ([kind, group] as const)
          : ([kind, group.filter(([name]) => only(kind as Group, name))] as const),
      )
      .filter(([, group]) => group.length > 0);
    const [kind, group] = groups[choice % groups.length]!;
    const rest = Math.floor(choice / groups.length);
    const [name, step] = group[rest % group.length]!;
    names.push(name);
    trail.push(name);
    // Only the window the user acts in can take back what it queued.
    const acting = kind === "user0" ? 0 : kind === "user1" ? 1 : null;
    const before = own().map((set, index) => (index === acting ? set : new Set<string>()));
    // Held for this window: in storage, or kept in its memory while storage was full.
    const heldBefore = new Set(
      [
        ...stored(world),
        ...(acting === null
          ? []
          : Object.values(world.windows[acting]!.machine.outbox.pending.put)),
      ].map((entry) => entry.commandId as string),
    );
    step(world, Math.floor(rest / group.length));
    trackGiven(world);
    // What the acting window's user took off its own outbox was taken back, or replaced by a
    // later answer it gave to the same request.
    if (acting !== null) {
      const after = own()[acting]!;
      for (const commandId of before[acting]!) {
        const given = world.given.get(commandId);
        if (after.has(commandId) || given === undefined || given.end !== null) continue;
        // Still on its way, gone with a toast saying so, or gone from storage already by another
        // window's doing: not the user's.
        if (world.applied.has(commandId) || world.told.has(commandId)) continue;
        if (!heldBefore.has(commandId)) continue;
        if (world.rpcs.some((rpc) => rpc.effect.commandId === commandId)) continue;
        const win = world.windows[acting]!;
        const replaced = entriesOf(win).some(
          (entry) =>
            entry.kind === "answer" &&
            entry.requestId === given.requestId &&
            entry.commandId !== commandId &&
            entry.queuedBy === win.machine.windowId,
        );
        given.end = given.requestId !== null && replaced ? "replaced" : "taken back";
      }
    }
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

/** Sequences the model failed on once, each replayed by its seed and path. */
const REGRESSIONS: ReadonlyArray<{
  readonly rule: Rule;
  readonly seed: number;
  readonly path: string;
  /** The steps of the failure, which the replay still has to take before going on. */
  readonly steps: string;
  readonly oneWindow?: true;
}> = [
  {
    rule: "reachable",
    seed: -1696544016,
    path: "7:22:15:26:28:25:24:32:62:62:63:77:35:7:40:36:38:36:48:49:34:37:36:38:36:37:40:37:37:37:46:48:43:44:43:44:44:43:43:51:53:50:59:50:55:77:82:87:99:41:54:72:31:36:57:62:70:10:79:70:71:74:81:81:3:67:74:78:67",
    steps:
      "offline → new request → new request → new request → new request → new request → new request → new request → w0 hears t1 → w0 hears detail t1 → w0 picks A in r3 → online → server refuses c1 → w0 socket drops → offline",
    oneWindow: true,
  },
  {
    rule: "reachable",
    seed: -1645240093,
    path: "1452:21:6:16:4:6:6:15:13:13:39:50:40:40:40:40:57:4:29:37:46:38:38:38:50:52:65:74:51:67:66:74:80:82:85:29:67:89:64:69:65:69:65:65:65:77:97:124:40:44:45:61:64:61:73:69:68:68:68:68:95:101:101:129:121:126:129:130:139:128:136:138:135:160:135:152:151:195:184:184:184:184:198:191:191:193:191:209:225:226:2:8:9:22:23:33:33:39:56:58:56:56:56:125:71:67:81:56:65:8:56:57:62:56:56:57:58:71:55:83:67:56:56:58:56:67:61:72:61:85:84:100",
    steps:
      "new request → w0 hears t1 → w0 hears detail t1 → r1 answered elsewhere → a reply arrives on t1 → w0 hears t1 → w0 goes to reply:env:t1:2026-12-08T12:00:03.000Z → new request → w0 hears detail t1 → offline → w0 pins → w0 snoozes → w0 hears t1",
  },
  {
    rule: "moves",
    seed: -771828345,
    path: "220:13:6:11:6:6:6:23:23:29:46:3:3:6:6:8:6:8:10:6:20:15:18:15:17:25:30:18:15:33:23:23:67:60:77:106:129:23:6:6:6:14:5:8:16:14:14:18:18:16:15:14:23:22:22:26:23:29:20:25:102:4:0:17:11:11:13:11:11:14:21:10:23:58:48:58:57:14:97:100:51:66:82:85:80:82:81:80:94:49:90:87:68:34:61:74:78:83:82:102:88:88:65:74:73:136:133",
    steps:
      "new request → w0 hears t1 → r1 cancelled → a reply arrives on t1 → w1 hears t1 → w1 snoozes → w0 snoozes → server takes c2 → w0 undoes the snooze of t1 → new request → (everything settles)",
  },
  {
    rule: "once",
    seed: -715953985,
    path: "2875:5:0:11:22:85:77:81:77:95:98:122:123:31:29:139:129:142:177:36:35:32:35:33:33:61:38:43:38:109:120:81:37:90:108:82:88:86:89:81:81:85:84:82:67:82:114:113:111:115:111:134:121:135:161:154:111:111:121:127:130:134:127:132:161:169:182:183:142",
    steps:
      "storage full → new request → w1 hears t1 → offline → w0 hears t1 → w1 hears detail t1 → w0 hears detail t1 → storage recovers → new request → w0 hears detail t1 → w1 hears detail t1 → w1 picks A in r2 → w0 snoozes → w0 picks A in r2 → w1 picks A in r2 → new request → (everything settles)",
  },
  {
    rule: "pins",
    seed: 943004005,
    path: "2426:8:6:22:23:33:37:38:53:76:75:75:72:76:72:87:78:94:91:115:113:110:153:174:170:168:45:117:141:172:166:166:166:170:167:173:235:111:124:141:109:141:139:138:180",
    steps:
      "new request → w1 hears t1 → storage full → offline → w0 hears t1 → storage recovers → w0 hears detail t1 → w0 pins → w1 hears detail t1 → new request → w0 picks A in r1 → w1 picks B in r1 → new request → (everything settles)",
  },
];

describe("Zen model regressions", () => {
  it.each(REGRESSIONS)("$rule: $steps", ({ rule, seed, path, steps, oneWindow }) => {
    // fast-check goes on past the recorded case; only that one counts.
    let recorded = true;
    fc.assert(
      fc.property(sequences, ([threadCount, choices]) => {
        if (!recorded) return;
        recorded = false;
        const { names, failure } = run(
          threadCount,
          choices,
          new Set([rule]),
          oneWindow ? ONE_WINDOW : undefined,
        );
        // A changed generator replays other steps under the same seed: the case is recorded again.
        const taken = names.join(" → ");
        if (!`${taken} → `.startsWith(`${steps} → `))
          throw new Error(`the seed replays other steps now: ${taken}`);
        if (failure !== null) throw new Error(failure);
      }),
      { seed, path, numRuns: 1, endOnFailure: true },
    );
  });
});
