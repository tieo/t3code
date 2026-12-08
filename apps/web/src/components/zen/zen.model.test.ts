// Random sequences of what the server, the network, the device and the user do to Zen, each step
// one that applies in the state reached, with Zen's rules checked after every step. A failure
// shrinks to its shortest sequence; replay it with ZEN_MODEL_SEED and ZEN_MODEL_PATH.
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { deriveZenQueue, type ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import * as DateTime from "effect/DateTime";
import fc from "fast-check";
import { describe, it } from "vite-plus/test";

import {
  resolveZenSections,
  resolveZenShown,
  staleZenLeaving,
  zenActiveSection,
  zenAnswerStep,
  zenCardEnd,
  zenDockSection,
  zenFollowingKey,
  zenMarkOf,
  zenNumberKeyQuestion,
  zenRequestMark,
  visibleZenItems,
  type ZenAnswer,
  type ZenAnswerEvent,
  type ZenSection,
  type ZenSectionEnd,
  type ZenShown,
} from "./zen.logic";
import {
  canTakeBackZenOutbox,
  dropZenOutboxEntry,
  dropZenOutboxEntryWithNotes,
  isZenOutboxBegun,
  joinZenOutbox,
  NO_ZEN_OUTBOX_PENDING,
  queueZenOutboxEntry,
  takeBackZenOutboxEntry,
  writeZenOutbox,
  zenOutboxBeginSend,
  zenOutboxDue,
  zenOutboxNotesAfter,
  type ZenOutboxEntry,
  type ZenOutboxPending,
} from "./zenOutbox";

const ENV = "env";
const THREADS = ["t1", "t2", "t3"] as const;
const START = Date.parse("2026-12-08T12:00:00.000Z");
const SNOOZED_UNTIL = "2026-12-10T12:00:00.000Z";
const STORAGE_KEY = "t3code:zen-outbox:v2";
const MAX_REQUESTS = 6;
// Longer than a send counts as on its way, so a send whose window went quiet goes out again.
const QUIET_MS = 3 * 60_000;

type Status = "pending" | "resolved" | "cancelled" | "expired";
/** Window 0 is the Zen under test; window 1 shares its device; anything else is elsewhere. */
type Author = "w0" | "w1" | "elsewhere";
type Rule = "reachable" | "elsewhere" | "once" | "pins" | "moves" | "picked";

interface Request {
  readonly id: string;
  readonly thread: string;
  readonly kind: "question" | "approval";
  /** A question that takes typed text, or an approval that takes feedback. */
  readonly freeText: boolean;
  readonly created: number;
}

interface ServerRequest extends Request {
  status: Status;
  by: Author | null;
}

/** The view an action was taken from, as the closure of the click holds it. */
interface Leave {
  readonly items: ReadonlyArray<ZenItem>;
  readonly index: number;
  readonly keptShown: boolean;
  readonly key: string;
  readonly currentKey: string | null;
}

interface Rpc {
  readonly kind: "answer" | "message" | "snooze";
  readonly window: 0 | 1;
  readonly thread: string;
  readonly requestId: string | null;
  readonly commandId: string;
  /** The outbox entry it sends, or null for an answer given online. */
  readonly entryId: string | null;
  readonly from: Leave | null;
  taken: "ok" | "refused" | null;
}

/** An answer or message given in Zen, and how it ended. */
interface Given {
  readonly author: Author;
  readonly kind: "answer" | "message";
  readonly requestId: string;
  readonly offline: boolean;
  readonly pins: ReadonlyArray<string>;
  end: "delivered" | "refused" | "taken back" | "replaced" | null;
}

interface Pin {
  readonly id: string;
}

interface OutboxWindow {
  entries: Readonly<Record<string, ZenOutboxEntry>>;
  pending: ZenOutboxPending;
  /** A write of the other window this one has not heard of yet. */
  stale: boolean;
  readonly inFlight: Set<string>;
  readonly retrying: Set<string>;
}

interface World {
  clock: number;
  readonly server: {
    readonly requests: ServerRequest[];
    readonly snoozed: Set<string>;
    readonly applied: Set<string>;
  };
  /** What window 0 last heard: each thread's shell, and the detail of the thread in view. */
  readonly seen: {
    readonly shells: Map<string, { pending: ReadonlyArray<Request>; snoozed: boolean }>;
    readonly detail: Map<string, ReadonlyArray<Request>>;
    /** How the requests of the thread in view ended, as its detail tells. */
    readonly outcomes: Map<string, Status>;
  };
  readonly store: {
    answers: Record<string, ZenAnswer>;
    leaving: Record<string, true>;
    currentKey: string | null;
    dockTarget: Record<string, string>;
    dock: Record<string, string>;
    pins: Record<string, Pin[]>;
  };
  shown: ZenShown | null;
  sections: ReadonlyArray<ZenSection>;
  sectionsOf: string | null;
  view: {
    items: ReadonlyArray<ZenItem>;
    index: number;
    keptShown: boolean;
    banner: ZenSectionEnd | null;
    current: ZenItem | null;
  };
  /** The section the user last clicked or typed into, by thread. */
  readonly chose: Record<string, string>;
  online: boolean;
  storageFull: boolean;
  readonly storage: Map<string, string>;
  readonly windows: [OutboxWindow, OutboxWindow];
  readonly rpcs: Rpc[];
  nextId: number;
  readonly given: Map<string, Given>;
  readonly pins: Map<
    string,
    { readonly meant: string; state: "kept" | "queued" | "sent" | "returned" }
  >;
  /** The pins window 0 keeps, by where they are kept. */
  readonly violations: Array<{ readonly rule: Rule; readonly text: string }>;
}

const outboxWindow = (): OutboxWindow => ({
  entries: {},
  pending: NO_ZEN_OUTBOX_PENDING,
  stale: false,
  inFlight: new Set(),
  retrying: new Set(),
});

const fresh = (): World => ({
  clock: START,
  server: { requests: [], snoozed: new Set(), applied: new Set() },
  seen: { shells: new Map(), detail: new Map(), outcomes: new Map() },
  store: { answers: {}, leaving: {}, currentKey: null, dockTarget: {}, dock: {}, pins: {} },
  shown: null,
  sections: [],
  sectionsOf: null,
  view: { items: [], index: 0, keptShown: false, banner: null, current: null },
  chose: {},
  online: true,
  storageFull: false,
  storage: new Map(),
  windows: [outboxWindow(), outboxWindow()],
  rpcs: [],
  nextId: 1,
  given: new Map(),
  pins: new Map(),
  violations: [],
});

const iso = (ms: number) => new Date(ms).toISOString();
const threadKey = (thread: string) => `${ENV}:${thread}`;
const mark = (requestId: string) => zenRequestMark(ENV, requestId);
const answerId = (requestId: string) => `answer:${ENV}:${requestId}`;
const violate = (world: World, rule: Rule, text: string) => world.violations.push({ rule, text });
const request = (world: World, id: string) =>
  world.server.requests.find((candidate) => candidate.id === id)!;
const pendingOf = (world: World, thread: string): ReadonlyArray<Request> =>
  world.server.requests
    .filter((candidate) => candidate.thread === thread && candidate.status === "pending")
    .map(({ id, kind, freeText, created }) => ({ id, thread, kind, freeText, created }));

/** How a request ended, as window 0 should tell it. */
function truth(world: World, requestId: string): "waiting" | "here" | "elsewhere" | Status {
  const found = request(world, requestId);
  if (found.status === "pending") return "waiting";
  if (found.status !== "resolved") return found.status;
  return found.by === "w0" ? "here" : "elsewhere";
}

function asPending(requests: ReadonlyArray<Request>): PendingThreadRequests {
  const createdAt = (created: number) => iso(START - 3_600_000 + created * 1000);
  return {
    approvals: requests
      .filter((candidate) => candidate.kind === "approval")
      .map(
        (candidate) =>
          ({
            requestId: candidate.id,
            createdAt: createdAt(candidate.created),
            requestKind: "command",
            responseCapability: "live",
            supportsFeedback: candidate.freeText,
          }) as unknown as ThreadPendingApproval,
      ),
    userInputs: requests
      .filter((candidate) => candidate.kind === "question")
      .map(
        (candidate) =>
          ({
            requestId: candidate.id,
            createdAt: createdAt(candidate.created),
            questions: [
              {
                id: "q",
                question: "Which?",
                options: [{ label: "A" }, { label: "B" }],
                allowCustomAnswer: candidate.freeText,
                multiSelect: false,
              },
            ],
            responseCapability: "live",
          }) as unknown as ThreadPendingUserInput,
      ),
  };
}

/** The queue from the shells window 0 heard; the shell names an approval first, newest first. */
function queueOf(world: World): ZenItem[] {
  const threads = [...world.seen.shells].map(([thread, shell]) => {
    const named =
      shell.pending.toSorted(
        (left, right) =>
          Number(left.kind === "question") - Number(right.kind === "question") ||
          right.created - left.created,
      )[0] ?? null;
    return {
      environmentId: ENV,
      id: thread,
      lineage: { rootThreadId: thread, parentThreadId: null, relationshipToParent: null },
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      snoozedUntil: shell.snoozed ? SNOOZED_UNTIL : null,
      snoozeWakesOnRequest: false,
      snoozedAt: shell.snoozed ? iso(START) : null,
      hasPendingApprovals: shell.pending.some((candidate) => candidate.kind === "approval"),
      hasPendingUserInput: shell.pending.some((candidate) => candidate.kind === "question"),
      pendingUserInputAt: null,
      pendingSubagentRequest: null,
      pendingGuestMessageCount: 0,
      latestUserAuthoredMessageAt: null,
      latestUserMessageAt: null,
      lastVisitedAt: null,
      latestRun: null,
      runtime: null,
      updatedAt: iso(START),
      source: {
        pendingRuntimeRequest:
          named === null
            ? null
            : {
                id: named.id,
                kind: named.kind === "question" ? "user_input" : "dynamic_tool_call",
                createdAt: DateTime.makeUnsafe(START - 3_600_000 + named.created * 1000),
              },
      },
    };
  });
  return deriveZenQueue({ threads: threads as never, openItems: [], now: iso(world.clock) });
}

/** What window 0 shows after a step, computed as useZenQueue, ZenView and ZenItem do. */
function render(world: World) {
  const queue = queueOf(world);
  const items = visibleZenItems(queue, world.store.leaving, world.store.currentKey);
  const liveKeys = new Set(queue.map((item) => item.key));
  const shown = resolveZenShown({
    items,
    liveKeys,
    currentKey: world.store.currentKey,
    shown: world.shown,
    answers: world.store.answers,
    leaving: world.store.leaving,
  });
  if (
    shown.current !== null &&
    !shown.keptShown &&
    (world.shown?.item.key !== shown.current.key || world.shown.index !== shown.index)
  )
    world.shown = { item: shown.current, index: shown.index };
  const card = shown.current;
  // A card mounts afresh: its sections start empty and its thread's detail loads again.
  if ((card?.key ?? null) !== world.sectionsOf) {
    world.sections = [];
    world.sectionsOf = card?.key ?? null;
    if (card !== null) world.seen.detail.delete(card.thread.threadId);
  }
  const outcome = (requestId: string) => {
    const status = world.seen.outcomes.get(requestId);
    return status === undefined || status === "pending" ? undefined : status;
  };
  if (card !== null && (card.kind === "question" || card.kind === "approval")) {
    const detail = world.seen.detail.get(card.thread.threadId);
    const answer = (requestId: string) => world.store.answers[mark(requestId)];
    world.sections = resolveZenSections({
      pending: detail === undefined ? null : asPending(detail),
      previous: world.sections,
      hidden: (requestId) => answer(requestId)?.sending === true,
      answeredHere: (requestId) => answer(requestId) !== undefined,
      outcome,
    });
  }
  world.view = {
    items,
    index: shown.index,
    keptShown: shown.keptShown,
    banner:
      shown.keptShown && card !== null
        ? zenCardEnd(world.sections, card.requestId === null ? undefined : outcome(card.requestId))
        : null,
    current: card,
  };
  // ZenView's effect: a closed item's flag ends once the server stops listing it.
  const stale = staleZenLeaving(world.store.leaving, liveKeys, world.store.currentKey);
  if (stale.length > 0) {
    for (const key of stale) delete world.store.leaving[key];
    render(world);
  }
}

const cardThread = (world: World) => world.view.current?.thread.threadId ?? null;
const liveSections = (world: World) => world.sections.filter((section) => section.ended === null);

// ZenItem's choices, as it makes them.

/** The section the dock, the number keys and the pins act on. */
function activeOf(world: World): ZenSection | null {
  const thread = cardThread(world);
  if (thread === null) return null;
  return zenActiveSection(world.sections, world.store.dockTarget[threadKey(thread)] ?? null);
}

/** The section the dock answers, null when it sends a reply. */
const dockSectionOf = (world: World) => zenDockSection(activeOf(world));

/** Clicking or focusing into a section. */
function choose(world: World, section: ZenSection) {
  world.chose[cardThread(world)!] = section.requestId;
  if (section.ended === null)
    world.store.dockTarget[threadKey(cardThread(world)!)] = section.requestId;
}

/** Where a pin made now is kept. */
function pinKeyOf(world: World): string {
  const active = activeOf(world);
  return active === null ? world.view.current!.key : mark(active.requestId);
}

/** What the user means: the section they last chose while it waits, else the one the dock starts on. */
function meant(world: World): ZenSection | null {
  const live = liveSections(world);
  const chose = world.chose[cardThread(world) ?? ""];
  return (
    live.find((section) => section.requestId === chose) ??
    live.find((section) => zenDockSection(section) !== null) ??
    live[0] ??
    null
  );
}

// The device's storage, shared by both windows; a full device refuses every write.

function storageOf(world: World) {
  return {
    getItem: (key: string) => world.storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (world.storageFull) throw new Error("QuotaExceededError");
      world.storage.set(key, value);
    },
    removeItem: (key: string) => void world.storage.delete(key),
  };
}

function stored(world: World): Readonly<Record<string, ZenOutboxEntry>> {
  const raw = world.storage.get(STORAGE_KEY);
  return raw === undefined
    ? {}
    : (JSON.parse(raw) as { entries: Record<string, ZenOutboxEntry> }).entries;
}

/** zenOutbox's change(), in one window. */
function change(
  world: World,
  index: 0 | 1,
  apply: (
    entries: Readonly<Record<string, ZenOutboxEntry>>,
  ) => Readonly<Record<string, ZenOutboxEntry>>,
  options?: { readonly forget?: boolean },
) {
  const window = world.windows[index];
  const write = writeZenOutbox(storageOf(world), apply, window.pending, options);
  window.pending = write.pending;
  window.entries = write.entries;
  lost(world, index, write.lost);
  if (!write.failed) world.windows[index === 0 ? 1 : 0].stale = true;
}

/** zenOutbox's storage listener. */
function hear(world: World, index: 0 | 1) {
  const window = world.windows[index];
  const joined = joinZenOutbox(stored(world), window.pending);
  window.pending = joined.pending;
  window.entries = joined.entries;
  lost(world, index, joined.lost);
  window.stale = false;
}

/** reportLost: another window's answer took their place; the window says so and keeps the text. */
function lost(world: World, index: 0 | 1, entries: ReadonlyArray<ZenOutboxEntry>) {
  for (const entry of entries) {
    world.given.get(entry.commandId)!.end = "refused";
    if (index === 0 && entry.kind === "answer") step(world, entry.requestId, "unqueue");
    if (entry.kind === "message")
      for (const pin of world.given.get(entry.commandId)!.pins)
        world.pins.get(pin)!.state = "returned";
  }
}

/** stepZenAnswer, in window 0. */
function step(world: World, requestId: string, event: ZenAnswerEvent) {
  const next = zenAnswerStep(world.store.answers[mark(requestId)], event);
  if (next === undefined) delete world.store.answers[mark(requestId)];
  else world.store.answers[mark(requestId)] = next;
}

const holds = (world: World, commandId: string) =>
  world.windows.some((window) =>
    Object.values(window.entries).some((entry) => entry.commandId === commandId),
  );

function newCommand(world: World, given: Omit<Given, "end">): string {
  const commandId = `c${world.nextId++}`;
  world.given.set(commandId, { ...given, end: null });
  return commandId;
}

/** setZenCurrent. */
function setCurrent(world: World, key: string | null) {
  if (world.store.currentKey === key) return;
  world.store.currentKey = key;
  if (key !== null) delete world.store.leaving[key];
}

function leaveOf(world: World): Leave {
  return {
    items: world.view.items,
    index: world.view.index,
    keptShown: world.view.keptShown,
    key: world.view.current!.key,
    currentKey: world.store.currentKey,
  };
}

/** ZenView's advance, called with the view the action was taken from. */
function advance(world: World, from: Leave) {
  const before = world.store.currentKey;
  const leaving = { ...world.store.leaving };
  setCurrent(
    world,
    zenFollowingKey({
      items: from.items,
      index: from.index,
      keptShown: from.keptShown,
      currentAtAction: from.currentKey,
      currentKey: world.store.currentKey,
      answers: world.store.answers,
      leaving: world.store.leaving,
    }),
  );
  render(world);
  if (before !== from.currentKey) {
    if (world.store.currentKey !== before)
      violate(
        world,
        "moves",
        `leaving ${from.key} moved the view to ${world.store.currentKey} after the user went to ${before}`,
      );
    return;
  }
  const listed = new Set(world.view.items.map((item) => item.key));
  const after = from.keptShown
    ? [...from.items.slice(from.index), ...from.items.slice(0, from.index)]
    : [...from.items.slice(from.index + 1), ...from.items.slice(0, from.index)];
  // An item the user answered a moment ago counts as acted on.
  const expected = after.find(
    (item) =>
      item.key !== from.key &&
      listed.has(item.key) &&
      world.store.answers[zenMarkOf(item)]?.sending !== true,
  )?.key;
  const now = world.view.current?.key;
  if (expected !== undefined && now !== expected)
    violate(world, "moves", `leaving ${from.key} went to ${now ?? "nothing"}, past ${expected}`);
  if (now !== undefined && now !== expected && leaving[now] !== undefined)
    violate(world, "moves", `leaving ${from.key} went back to ${now}, which the user left`);
}

/** Pins sent with the answer to a request: none meant for it may stay behind, none meant for another may go. */
function pinsWent(world: World, key: string, requestId: string, state: "queued" | "sent") {
  for (const pin of world.store.pins[key] ?? []) {
    const known = world.pins.get(pin.id)!;
    known.state = state;
    if (known.meant !== requestId)
      violate(
        world,
        "pins",
        `pin ${pin.id} for ${known.meant} went with the answer to ${requestId}`,
      );
  }
  delete world.store.pins[key];
  for (const [id, pin] of world.pins)
    if (pin.meant === requestId && pin.state === "kept")
      violate(world, "pins", `pin ${id} stayed behind when ${requestId} was answered`);
}

/** An answer given online: its section leaves at once, the card when nothing else of it waits. */
function answerOnline(world: World, section: ZenSection) {
  const thread = cardThread(world)!;
  const others = liveSections(world).length > 1;
  const from = leaveOf(world);
  step(world, section.requestId, "send");
  const commandId = newCommand(world, {
    author: "w0",
    kind: "answer",
    requestId: section.requestId,
    offline: false,
    pins: [],
  });
  world.rpcs.push({
    kind: "answer",
    window: 0,
    thread,
    requestId: section.requestId,
    commandId,
    entryId: null,
    from: null,
    taken: null,
  });
  if (!others) advance(world, from);
}

/** An answer given offline waits in the outbox; picking the waiting answer again takes it back. */
function answerOffline(world: World, index: 0 | 1, requestId: string, option: string) {
  const window = world.windows[index];
  const id = answerId(requestId);
  const waiting = window.entries[id];
  if (waiting !== undefined && !canTakeBackZenOutbox(waiting)) return;
  if (
    waiting !== undefined &&
    waiting.kind === "answer" &&
    waiting.answers.q === (option as never)
  ) {
    takeBack(world, index, waiting);
    return;
  }
  const thread = request(world, requestId).thread;
  const commandId = newCommand(world, {
    author: index === 0 ? "w0" : "w1",
    kind: "answer",
    requestId,
    offline: true,
    pins: [],
  });
  const entry = {
    id,
    commandId,
    kind: "answer",
    environmentId: ENV,
    threadId: thread,
    itemKey: `request:${threadKey(thread)}`,
    requestId,
    answers: { q: option },
    queuedAt: iso(world.clock),
  } as unknown as ZenOutboxEntry;
  let replaced: ZenOutboxEntry | undefined;
  change(world, index, (entries) => {
    replaced = entries[id];
    return queueZenOutboxEntry(entries, entry);
  });
  if (window.entries[id]?.commandId !== commandId) {
    world.given.get(commandId)!.end = "replaced";
    return;
  }
  if (replaced !== undefined) world.given.get(replaced.commandId)!.end = "replaced";
  if (index !== 0) return;
  step(world, requestId, "queue");
  queuePinnedNotes(world, mark(requestId), thread, requestId);
}

/** queuePinnedNotes: offline, the notes wait as a message to the thread, sent after the answer. */
function queuePinnedNotes(world: World, key: string, thread: string, requestId: string) {
  const pins = world.store.pins[key] ?? [];
  if (pins.length > 0) {
    const commandId = newCommand(world, {
      author: "w0",
      kind: "message",
      requestId,
      offline: true,
      pins: pins.map((pin) => pin.id),
    });
    const entry = {
      id: `message:${commandId}`,
      commandId,
      kind: "message",
      environmentId: ENV,
      threadId: thread,
      itemKey: `request:${threadKey(thread)}`,
      queuedAt: iso(world.clock),
      messageId: commandId,
      text: "notes",
      runtimeMode: "full-access",
      interactionMode: "default",
      after: answerId(requestId),
      pins: { key, pins },
    } as unknown as ZenOutboxEntry;
    change(world, 0, (entries) => queueZenOutboxEntry(entries, entry));
  }
  pinsWent(world, key, requestId, "queued");
}

/** takeBackZenOutbox: the entry goes with the notes after it, whose pins go back where they were. */
function takeBack(world: World, index: 0 | 1, entry: ZenOutboxEntry) {
  const window = world.windows[index];
  const taken = [entry, ...zenOutboxNotesAfter(window.entries, entry.id)];
  change(world, index, (entries) => takeBackZenOutboxEntry(entries, entry.id, entry.commandId));
  if (window.entries[entry.id]?.commandId === entry.commandId) return;
  for (const gone of taken) {
    if (holds(world, gone.commandId) && window.entries[gone.id]?.commandId === gone.commandId)
      continue;
    world.given.get(gone.commandId)!.end = "taken back";
    if (index !== 0) continue;
    if (gone.kind === "answer") step(world, gone.requestId, "unqueue");
    if (gone.kind === "message" && gone.pins !== undefined) {
      const kept = world.store.pins[gone.pins.key] ?? [];
      world.store.pins[gone.pins.key] = [...(gone.pins.pins as unknown as Pin[]), ...kept];
      for (const pin of gone.pins.pins as unknown as Pin[]) world.pins.get(pin.id)!.state = "kept";
    }
  }
}

/** ZenOutboxDelivery's run: sends what is due from one window. */
function deliver(world: World, index: 0 | 1) {
  const window = world.windows[index];
  const { send } = zenOutboxDue(window.entries, {
    now: world.clock,
    connected: () => world.online,
    busy: (id) => window.inFlight.has(id) || window.retrying.has(id),
    windowId: `w${index}`,
  });
  for (const entry of send) {
    const now = iso(world.clock);
    change(world, index, (entries) => zenOutboxBeginSend(entries, entry, now, `w${index}`));
    if (!isZenOutboxBegun(window.entries, entry, now, `w${index}`)) continue;
    window.inFlight.add(entry.id);
    if (index === 0 && entry.kind === "answer") step(world, entry.requestId, "send");
    world.rpcs.push({
      kind: entry.kind,
      window: index,
      thread: entry.threadId,
      requestId: entry.kind === "answer" ? entry.requestId : null,
      commandId: entry.commandId,
      entryId: entry.id,
      from: null,
      taken: null,
    });
  }
}

/** The server takes a command; a command id it saw before is answered from its receipt. */
function take(world: World, rpc: Rpc) {
  if (rpc.kind === "snooze") {
    world.server.snoozed.add(rpc.thread);
    rpc.taken = "ok";
    return;
  }
  const given = world.given.get(rpc.commandId)!;
  if (given.end === "taken back" || given.end === "replaced")
    violate(world, "once", `${given.kind} ${rpc.commandId}, ${given.end}, was sent`);
  if (world.server.applied.has(rpc.commandId)) {
    rpc.taken = "ok";
    return;
  }
  if (rpc.kind === "message") {
    if (truth(world, given.requestId) !== "here")
      violate(world, "pins", `notes for ${given.requestId} went out without its answer`);
    for (const pin of given.pins) world.pins.get(pin)!.state = "sent";
    world.server.applied.add(rpc.commandId);
    given.end = "delivered";
    rpc.taken = "ok";
    return;
  }
  const found = request(world, given.requestId);
  if (found.status !== "pending") {
    rpc.taken = "refused";
    return;
  }
  found.status = "resolved";
  found.by = given.author;
  world.server.applied.add(rpc.commandId);
  given.end = "delivered";
  rpc.taken = "ok";
}

/** What the window that sent a command does with its outcome. */
function settle(world: World, rpc: Rpc, outcome: "ok" | "refused" | "unknown") {
  if (rpc.kind === "snooze") {
    if (outcome === "ok") advance(world, rpc.from!);
    else delete world.store.leaving[rpc.from!.key];
    return;
  }
  if (rpc.entryId === null) {
    step(
      world,
      rpc.requestId!,
      outcome === "ok" ? "sent" : outcome === "refused" ? "failed" : "unsure",
    );
    if (outcome === "ok") pinsWent(world, mark(rpc.requestId!), rpc.requestId!, "sent");
    return;
  }
  const window = world.windows[rpc.window];
  window.inFlight.delete(rpc.entryId);
  const own = rpc.window === 0 && rpc.requestId !== null;
  if (outcome === "unknown") {
    if (own) step(world, rpc.requestId!, "unsure");
    window.retrying.add(rpc.entryId);
    return;
  }
  if (outcome === "ok") {
    if (own) {
      step(world, rpc.requestId!, "sent");
      step(world, rpc.requestId!, "unqueue");
    }
    change(
      world,
      rpc.window,
      (entries) => dropZenOutboxEntry(entries, rpc.entryId!, rpc.commandId),
      {
        forget: true,
      },
    );
    return;
  }
  // Refused: it never goes out, nor do the notes after it; their text moves to the message box.
  if (own) {
    step(world, rpc.requestId!, "failed");
    step(world, rpc.requestId!, "unqueue");
  }
  for (const note of [
    { commandId: rpc.commandId },
    ...zenOutboxNotesAfter(window.entries, rpc.entryId),
  ])
    world.given.get(note.commandId)!.end = "refused";
  change(
    world,
    rpc.window,
    (entries) => dropZenOutboxEntryWithNotes(entries, rpc.entryId!, rpc.commandId),
    { forget: true },
  );
}

type Step = readonly [name: string, run: (world: World, n: number) => void];
type Group = "server" | "hear" | "network" | "device" | "user";

/** Every step that applies now, by who takes it, so each kind of actor gets its turns. */
function steps(world: World): Record<Group, Step[]> {
  const out: Record<Group, Step[]> = { server: [], hear: [], network: [], device: [], user: [] };
  let group: Group = "server";
  const add = (name: string, run: (world: World, n: number) => void) =>
    out[group].push([name, run]);

  // The server and other devices.
  if (world.server.requests.length < MAX_REQUESTS)
    add("new request", (w, n) => {
      const id = `r${w.server.requests.length + 1}`;
      w.server.requests.push({
        id,
        thread: THREADS[n % THREADS.length]!,
        kind: Math.floor(n / 3) % 3 === 0 ? "approval" : "question",
        freeText: Math.floor(n / 9) % 2 === 0,
        created: w.server.requests.length + 1,
        status: "pending",
        by: null,
      });
    });
  for (const found of world.server.requests.filter((candidate) => candidate.status === "pending")) {
    add(`${found.id} answered elsewhere`, () => {
      found.status = "resolved";
      found.by = "elsewhere";
    });
    add(`${found.id} cancelled`, () => void (found.status = "cancelled"));
    add(`${found.id} expired`, () => void (found.status = "expired"));
  }
  // Zen's undo brings the item back, whatever the server's list showed of the snooze.
  for (const thread of world.server.snoozed)
    add(`undo snooze ${thread}`, (w) => {
      w.server.snoozed.delete(thread);
      for (const key of Object.keys(w.store.leaving)) delete w.store.leaving[key];
    });

  // What window 0 hears.
  group = "hear";
  const ids = (requests: ReadonlyArray<Request> | undefined) =>
    requests?.map((candidate) => candidate.id).join() ?? "";
  for (const thread of THREADS) {
    const shell = world.seen.shells.get(thread);
    const truthNow = pendingOf(world, thread);
    if (
      (shell === undefined && truthNow.length > 0) ||
      (shell !== undefined &&
        (ids(shell.pending) !== ids(truthNow) ||
          shell.snoozed !== world.server.snoozed.has(thread)))
    )
      add(`shell ${thread}`, (w) =>
        w.seen.shells.set(thread, {
          pending: pendingOf(w, thread),
          snoozed: w.server.snoozed.has(thread),
        }),
      );
  }
  const thread = cardThread(world);
  if (
    thread !== null &&
    (!world.seen.detail.has(thread) ||
      ids(world.seen.detail.get(thread)) !== ids(pendingOf(world, thread)))
  )
    add(`detail ${thread}`, (w) => {
      w.seen.detail.set(thread, pendingOf(w, thread));
      for (const found of w.server.requests)
        if (found.thread === thread) w.seen.outcomes.set(found.id, found.status);
    });

  // The network.
  group = "network";
  for (const rpc of world.rpcs) {
    if (rpc.taken === null) add(`server takes ${rpc.commandId}`, (w) => take(w, rpc));
    else
      add(`reply ${rpc.commandId}`, (w) => {
        w.rpcs.splice(w.rpcs.indexOf(rpc), 1);
        settle(w, rpc, rpc.taken!);
      });
  }
  if (world.rpcs.length > 0)
    add("socket drops", (w) => {
      for (const rpc of w.rpcs.splice(0)) settle(w, rpc, "unknown");
    });
  add(world.online ? "offline" : "online", (w) => void (w.online = !w.online));

  // The device and its windows.
  group = "device";
  add("time passes", (w) => void (w.clock += QUIET_MS));
  add(world.storageFull ? "storage recovers" : "storage full", (w) => {
    w.storageFull = !w.storageFull;
  });
  for (const index of [0, 1] as const) {
    const window = world.windows[index];
    if (window.stale) add(`window ${index} hears`, (w) => hear(w, index));
    if (world.online) add(`window ${index} delivers`, (w) => deliver(w, index));
    for (const id of window.retrying)
      add(`window ${index} retries ${id}`, (w) => void w.windows[index].retrying.delete(id));
    for (const entry of Object.values(window.entries))
      if (canTakeBackZenOutbox(entry))
        add(`window ${index} takes back ${entry.commandId}`, (w) => takeBack(w, index, entry));
  }
  if (!world.online)
    for (const found of world.server.requests.filter(
      (candidate) => candidate.status === "pending" && candidate.kind === "question",
    ))
      add(`window 1 answers ${found.id} offline`, (w, n) =>
        answerOffline(w, 1, found.id, n % 2 === 0 ? "A" : "B"),
      );

  // The user in window 0.
  group = "user";
  const card = world.view.current;
  for (const item of world.view.items)
    if (item.key !== card?.key) add(`go to ${item.key}`, (w) => setCurrent(w, item.key));
  if (card === null || thread === null) return out;
  if (world.view.items.length > 1)
    add("next", (w) => {
      const from = w.view.keptShown ? w.view.index - 1 : w.view.index;
      const length = w.view.items.length;
      setCurrent(w, w.view.items[(from + 1 + length) % length]!.key);
    });
  if (
    world.online &&
    !world.view.keptShown &&
    !world.rpcs.some((rpc) => rpc.kind === "snooze" && rpc.thread === thread)
  )
    add("snooze", (w) => {
      const from = leaveOf(w);
      w.store.leaving[from.key] = true;
      w.rpcs.push({
        kind: "snooze",
        window: 0,
        thread,
        requestId: null,
        commandId: `c${w.nextId++}`,
        entryId: null,
        from,
        taken: null,
      });
    });
  const fixed = (requestId: string) => {
    const waiting = world.windows[0].entries[answerId(requestId)];
    return waiting !== undefined && !canTakeBackZenOutbox(waiting);
  };
  for (const section of liveSections(world)) {
    add(`choose ${section.requestId}`, (w) => choose(w, section));
    if (section.kind === "question" && !fixed(section.requestId))
      add(`pick ${section.requestId}`, (w, n) => {
        choose(w, section);
        if (w.online) answerOnline(w, section);
        else answerOffline(w, 0, section.requestId, n % 2 === 0 ? "A" : "B");
      });
    if (section.kind === "approval" && world.online)
      add(`approve ${section.requestId}`, (w) => {
        choose(w, section);
        answerOnline(w, section);
      });
  }
  if (world.sections.some((section) => section.kind === "question"))
    add("number key", (w, n) => {
      const questions = w.sections
        .filter((section) => section.kind === "question")
        .map((section) => ({
          requestId: section.requestId,
          questionId: "q",
          picked: false,
          enabled: section.ended === null && !fixed(section.requestId),
        }));
      const picked = zenNumberKeyQuestion(questions, activeOf(w)?.requestId ?? null);
      const want = meant(w);
      const wanted = want?.kind === "question" && !fixed(want.requestId) ? want.requestId : null;
      if ((picked?.requestId ?? null) !== wanted)
        violate(
          w,
          "picked",
          `a number key picked in ${picked?.requestId ?? "nothing"}, the user is in ${want?.requestId ?? "nothing"}`,
        );
      if (picked === null) return;
      const section = w.sections.find((candidate) => candidate.requestId === picked.requestId)!;
      if (w.online) answerOnline(w, section);
      else answerOffline(w, 0, section.requestId, n % 2 === 0 ? "A" : "B");
    });
  const target = meant(world);
  if (target !== null)
    add("pin", (w) => {
      const key = pinKeyOf(w);
      const id = `p${w.nextId++}`;
      w.store.pins[key] = [...(w.store.pins[key] ?? []), { id }];
      w.pins.set(id, { meant: target.requestId, state: "kept" });
    });
  const dock = dockSectionOf(world);
  if (dock !== null && !fixed(dock.requestId)) {
    add("type in dock", (w) => {
      w.chose[thread] = dock.requestId;
      w.store.dockTarget[threadKey(thread)] = dock.requestId;
      w.store.dock[mark(dock.requestId)] = "typed";
    });
    if (
      world.store.dock[mark(dock.requestId)] !== undefined &&
      (world.online || dock.kind === "question")
    )
      add("send dock", (w) => {
        delete w.store.dock[mark(dock.requestId)];
        if (w.online) answerOnline(w, dock);
        else answerOffline(w, 0, dock.requestId, "typed");
      });
  }
  return out;
}

/** The rules that hold after every step. */
function check(world: World) {
  const card = world.view.current;
  // A request window 0 knows waits, and is not answering, is reachable in Zen.
  const answering = (requestId: string) =>
    world.rpcs.some((rpc) => rpc.window === 0 && rpc.requestId === requestId) ||
    world.windows[0].inFlight.has(answerId(requestId)) ||
    world.windows[0].retrying.has(answerId(requestId));
  // Snoozing hides a card at once; should the snooze not take, it comes back.
  const snoozing = (thread: string) =>
    world.server.snoozed.has(thread) ||
    world.rpcs.some((rpc) => rpc.kind === "snooze" && rpc.thread === thread);
  for (const [thread, shell] of world.seen.shells) {
    if (shell.snoozed || snoozing(thread)) continue;
    const waiting = shell.pending.filter(
      (candidate) => truth(world, candidate.id) === "waiting" && !answering(candidate.id),
    );
    if (waiting.length === 0) continue;
    const listed =
      world.view.items.some((item) => item.thread.threadId === thread) ||
      card?.thread.threadId === thread;
    if (!listed)
      violate(world, "reachable", `${waiting.map((found) => found.id).join()} waits, out of Zen`);
    const detail = world.seen.detail.get(thread);
    if (card?.thread.threadId !== thread || detail === undefined) continue;
    for (const found of waiting)
      if (
        detail.some((candidate) => candidate.id === found.id) &&
        !liveSections(world).some((section) => section.requestId === found.id)
      )
        violate(world, "reachable", `${found.id} waits, but its card does not show it`);
  }

  // Answered elsewhere only for a request answered somewhere else.
  for (const section of world.sections) {
    if (section.ended === null) continue;
    const was = truth(world, section.requestId);
    if (section.ended !== was)
      violate(world, "elsewhere", `${section.requestId} shows ${section.ended}, but it was ${was}`);
  }
  if (world.view.banner !== null && world.view.banner !== "gone" && card !== null) {
    const ids = new Set([
      ...world.sections.map((section) => section.requestId),
      ...(card.requestId === null ? [] : [card.requestId as string]),
    ]);
    if (![...ids].some((id) => truth(world, id) === world.view.banner))
      violate(
        world,
        "elsewhere",
        `${card.key} shows ${world.view.banner}, but ${[...ids].map((id) => `${id} was ${truth(world, id)}`).join(", ")}`,
      );
  }

  // Nothing given offline is lost: it is delivered, kept, shown as failed, or a later answer to
  // its request from this device took its place.
  const number = (commandId: string) => Number(commandId.slice(1));
  const lands = (commandId: string) =>
    holds(world, commandId) || world.server.applied.has(commandId);
  for (const [commandId, given] of world.given)
    if (
      given.offline &&
      given.end === null &&
      !lands(commandId) &&
      ![...world.given].some(
        ([later, other]) =>
          other.kind === "answer" &&
          given.kind === "answer" &&
          other.offline &&
          other.requestId === given.requestId &&
          number(later) > number(commandId) &&
          lands(later),
      )
    )
      violate(world, "once", `${given.kind} ${commandId} for ${given.requestId} was lost`);
}

function run(choices: ReadonlyArray<number>, rules: ReadonlySet<Rule>): string | null {
  const world = fresh();
  const trail: string[] = [];
  render(world);
  for (const choice of choices) {
    const groups = Object.values(steps(world)).filter((group) => group.length > 0);
    const group = groups[choice % groups.length]!;
    const rest = Math.floor(choice / groups.length);
    const [name, step] = group[rest % group.length]!;
    trail.push(name);
    step(world, Math.floor(rest / group.length));
    render(world);
    check(world);
    const found = world.violations.find((violation) => rules.has(violation.rule));
    if (found !== undefined) return `${trail.join(" → ")}\n  ✗ ${found.text}`;
  }
  return null;
}

const sequences = fc.array(fc.nat({ max: 1_000_000 }), {
  minLength: 1,
  maxLength: 80,
  size: "max",
});
const env = typeof process === "undefined" ? {} : process.env;
const replay =
  env.ZEN_MODEL_SEED === undefined
    ? {}
    : { seed: Number(env.ZEN_MODEL_SEED), path: env.ZEN_MODEL_PATH ?? "" };

describe.each<[string, Rule]>([
  ["a request still waiting is reachable in Zen", "reachable"],
  ["answered elsewhere shows only for a request answered somewhere else", "elsewhere"],
  ["what is given offline is delivered once, kept or shown as failed", "once"],
  ["pins reach the agent with the answer they were made for", "pins"],
  ["Zen moves on to the item after the one the user left", "moves"],
  ["keys answer the section the user is in", "picked"],
])("Zen model: %s", (_name, rule) => {
  it("holds for random sequences", () => {
    fc.assert(
      fc.property(sequences, (choices) => {
        const failure = run(choices, new Set([rule]));
        if (failure !== null) throw new Error(failure);
      }),
      { numRuns: Number(env.ZEN_MODEL_RUNS ?? 400), ...replay },
    );
  });
});
