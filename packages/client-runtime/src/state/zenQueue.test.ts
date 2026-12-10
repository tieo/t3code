import {
  EnvironmentId,
  OpenItemId,
  RuntimeRequestId,
  type ThreadDigest,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { ZEN_CORPUS } from "./zenQueue.corpus.ts";
import {
  deriveZenQueue,
  deriveZenQueueView,
  readZenOpenItems,
  type ZenItem,
  type ZenOpenItem,
  type ZenQueueThread,
} from "./zenQueue.ts";

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-12-07T12:00:00.000Z";

function thread(id: string, patch: Partial<ZenQueueThread> = {}): ZenQueueThread {
  return {
    environmentId,
    id: ThreadId.make(id),
    lineage: { relationshipToParent: null } as ZenQueueThread["lineage"],
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    snoozedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingUserInputAt: null,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    latestUserAuthoredMessageAt: null,
    latestUserMessageAt: null,
    lastVisitedAt: "2026-12-07T08:00:00.000Z",
    latestRun: null,
    runtime: null,
    updatedAt: "2026-12-07T09:00:00.000Z",
    ...patch,
  };
}

const asking = (at: string, patch: Partial<ZenQueueThread> = {}) => ({
  hasPendingUserInput: true,
  pendingUserInputAt: at,
  source: {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`request-${at}`),
      kind: "user_input" as const,
      createdAt: DateTime.makeUnsafe(at),
    },
  },
  ...patch,
});

const replied = (at: string) => ({
  latestRun: {
    runId: "run" as never,
    status: "completed" as const,
    requestedAt: null,
    startedAt: null,
    completedAt: at,
    assistantMessageId: null,
  },
});

const openItem = (itemId: string, owner: string, createdAt: string): ZenOpenItem => ({
  environmentId,
  itemId: OpenItemId.make(itemId),
  text: `request ${itemId}`,
  askerThreadId: ThreadId.make("asker"),
  blockedOnThreadId: ThreadId.make(owner),
  createdAt,
  lastProgressAt: null,
  lastNote: null,
  waitUntil: null,
  waitingFor: null,
});

describe("deriveZenQueue", () => {
  it("keeps one key while a thread asks, so a new request never reads as the shown one going", () => {
    const keyOf = (patch: Partial<ZenQueueThread>) =>
      deriveZenQueue({ threads: [thread("t", patch)], openItems: [], now: NOW })[0];
    const question = keyOf(asking("2026-12-07T10:00:00.000Z"));
    const approvalToo = keyOf({
      ...asking("2026-12-07T10:00:00.000Z"),
      hasPendingApprovals: true,
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("approval-a"),
          kind: "command" as const,
          createdAt: DateTime.makeUnsafe("2026-12-07T11:00:00.000Z"),
        },
      },
    });
    expect(approvalToo?.key).toBe(question?.key);
    expect(approvalToo?.requestId).toBe("approval-a");
  });

  it("names a reply by its completion and a request by the one the shell shows", () => {
    const itemOf = (patch: Partial<ZenQueueThread>) =>
      deriveZenQueue({ threads: [thread("t", patch)], openItems: [], now: NOW })[0];
    const first = itemOf(asking("2026-12-07T10:00:00.000Z"));
    const second = itemOf(asking("2026-12-07T11:00:00.000Z"));
    expect(first?.requestId).toBeDefined();
    expect(second?.requestId).not.toBe(first?.requestId);
    expect(itemOf(replied("2026-12-07T10:00:00.000Z"))?.key).not.toBe(
      itemOf(replied("2026-12-07T11:00:00.000Z"))?.key,
    );
  });

  it("orders requests oldest first, then open requests and replies, and questions talked past", () => {
    const queue = deriveZenQueue({
      now: NOW,
      threads: [
        thread("reply", replied("2026-12-07T10:00:00.000Z")),
        thread("late-question", asking("2026-12-07T11:00:00.000Z")),
        thread(
          "talked-past",
          asking("2026-12-07T09:00:00.000Z", {
            latestUserAuthoredMessageAt: "2026-12-07T09:30:00.000Z",
          }),
        ),
        thread("early-question", asking("2026-12-07T10:30:00.000Z")),
        thread("quiet"),
      ],
      openItems: [openItem("owed", "owner-without-item", "2026-12-07T07:00:00.000Z")],
    });
    expect(queue.map((item) => [item.kind, item.thread.threadId])).toEqual([
      ["question", "early-question"],
      ["question", "late-question"],
      ["openItem", "owner-without-item"],
      ["reply", "reply"],
      ["question", "talked-past"],
    ]);
  });

  it("ranks his own open request ahead of replies, as news about what he asked", () => {
    const queue = deriveZenQueue({
      now: NOW,
      threads: [thread("reply", replied("2026-12-07T10:00:00.000Z"))],
      openItems: [openItem("owed", "elsewhere", "2026-12-07T07:00:00.000Z")],
    });
    expect(queue.map((item) => [item.kind, item.rank])).toEqual([
      ["openItem", 2],
      ["reply", 3],
    ]);
  });

  it("marks a question as talked past only by a message he typed, falling back on the old field only when the server lacks the new one", () => {
    const flagOf = (patch: Partial<ZenQueueThread>) =>
      deriveZenQueue({
        threads: [thread("t", asking("2026-12-07T09:00:00.000Z", patch))],
        openItems: [],
        now: NOW,
      })[0]?.repliedWithoutAnswer;
    const restartNote = { latestUserMessageAt: "2026-12-07T09:30:00.000Z" };
    // He never typed in the thread: a server note after the question is not his reply.
    expect(flagOf({ ...restartNote, latestUserAuthoredMessageAt: null })).toBe(false);
    // An old server sends no typed-message field: its newest user message stands in.
    const { latestUserAuthoredMessageAt: _ignored, ...old } = thread("t");
    expect(
      deriveZenQueue({
        threads: [
          { ...old, ...asking("2026-12-07T09:00:00.000Z"), ...restartNote } as ZenQueueThread,
        ],
        openItems: [],
        now: NOW,
      })[0]?.repliedWithoutAnswer,
    ).toBe(true);
    expect(flagOf({ latestUserAuthoredMessageAt: "2026-12-07T09:30:00.000Z" })).toBe(true);
  });

  it("leaves out snoozed, archived, settled and subagent replies, and attaches open requests to their owner", () => {
    const queue = deriveZenQueue({
      now: NOW,
      threads: [
        thread("snoozed", {
          ...replied("2026-12-07T10:00:00.000Z"),
          snoozedUntil: "2026-12-08T00:00:00.000Z",
          snoozedAt: "2026-12-07T09:00:00.000Z",
        }),
        thread("archived", { ...replied("2026-12-07T10:00:00.000Z"), archivedAt: NOW }),
        thread("settled", { ...replied("2026-12-07T10:00:00.000Z"), settledOverride: "settled" }),
        thread("child", {
          ...replied("2026-12-07T10:00:00.000Z"),
          lineage: { relationshipToParent: "subagent" } as ZenQueueThread["lineage"],
        }),
        thread("child-asking", {
          ...asking("2026-12-07T10:00:00.000Z"),
          lineage: { relationshipToParent: "subagent" } as ZenQueueThread["lineage"],
        }),
        // Snoozed before the question came: the question wakes it.
        thread(
          "woken",
          asking("2026-12-07T11:00:00.000Z", {
            snoozedUntil: "2026-12-08T00:00:00.000Z",
            snoozedAt: "2026-12-07T10:00:00.000Z",
          }),
        ),
        thread("owner", replied("2026-12-07T11:30:00.000Z")),
      ],
      openItems: [
        openItem("on-owner", "owner", "2026-12-07T06:00:00.000Z"),
        openItem("on-snoozed", "snoozed", "2026-12-07T06:00:00.000Z"),
      ],
    });
    expect(queue.map((item) => [item.kind, item.thread.threadId])).toEqual([
      ["question", "child-asking"],
      ["question", "woken"],
      ["reply", "owner"],
    ]);
    expect(queue[2]!.openItems.map((item) => item.itemId)).toEqual(["on-owner"]);
  });
});

describe("readZenOpenItems", () => {
  const other = EnvironmentId.make("environment-2");
  const request = (environment: EnvironmentId, id: string): ZenOpenItem => ({
    environmentId: environment,
    itemId: OpenItemId.make(id),
    text: "Check the build",
    askerThreadId: ThreadId.make("asker"),
    blockedOnThreadId: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    lastProgressAt: null,
    lastNote: null,
    waitUntil: null,
    waitingFor: null,
  });

  it("keeps a machine's last known requests while it reconnects and never reads a failure as none", () => {
    const first = readZenOpenItems({
      machines: [
        {
          environmentId,
          connected: true,
          result: { _tag: "loaded", items: [request(environmentId, "a")], complete: true },
        },
        { environmentId: other, connected: true, result: { _tag: "failed" } },
      ],
      lastKnown: new Map(),
    });
    expect(first.items.map((item) => item.itemId)).toEqual(["a"]);
    expect(first.unknown).toEqual([other]);

    const reconnecting = readZenOpenItems({
      machines: [{ environmentId, connected: false, result: { _tag: "waiting" } }],
      lastKnown: first.lastKnown,
    });
    expect(reconnecting.items.map((item) => item.itemId)).toEqual(["a"]);
    expect(reconnecting.unknown).toEqual([]);

    const failedAfterLoad = readZenOpenItems({
      machines: [{ environmentId, connected: true, result: { _tag: "failed" } }],
      lastKnown: first.lastKnown,
    });
    expect(failedAfterLoad.items.map((item) => item.itemId)).toEqual(["a"]);
    expect(failedAfterLoad.unknown).toEqual([environmentId]);
  });
});

describe("deriveZenQueueView ranking", () => {
  const run = (id: string) => `run-${id}` as never;
  const unread = (id: string, at: string) => ({
    ...thread(id, { lastVisitedAt: "2026-12-01T00:00:00.000Z" }),
    latestRun: { ...replied(at).latestRun, runId: run(id) },
  });
  const digestOf = (
    id: string,
    parts: ReadonlyArray<readonly [string, string | null]>,
    status: ThreadDigest["status"] = "ready",
  ): ThreadDigest => ({
    threadId: ThreadId.make(id),
    runId: run(id),
    status,
    messageIds: [],
    asks: [],
    // The corpus turns were not started by a typed message of his.
    startedByHim: false,
    parts: parts.map(([kind, answers]) => ({
      kind: kind as ThreadDigest["parts"][number]["kind"],
      answers,
      topic: "",
      headline: "",
      blocks: [],
      focus: null,
      facts: [],
      // A state part reports what is going on; the other kinds are finished.
      state: kind === "state" ? ("working" as const) : ("done" as const),
      user_action: null,
    })),
    blocks: [],
    createdAt: NOW,
  });
  const view = (
    threads: ReadonlyArray<ZenQueueThread>,
    digests: ReadonlyArray<ThreadDigest>,
    openItems: ReadonlyArray<ZenOpenItem> = [],
  ) =>
    deriveZenQueueView({
      threads,
      openItems,
      digests: new Map(digests.map((d) => [`${environmentId}:${d.threadId}`, d])),
      now: NOW,
    });
  const ids = (items: ReadonlyArray<ZenItem>) => items.map((item) => item.thread.threadId);

  it("ranks a reply with a pending, failed, missing or stale digest with the results, never as quiet", () => {
    const threads = ["pending", "failed", "none", "stale"].map((id) =>
      unread(id, "2026-12-07T10:00:00.000Z"),
    );
    const { items, quiet } = view(threads, [
      digestOf("pending", [["state", null]], "pending"),
      digestOf("failed", [["state", null]], "failed"),
      { ...digestOf("stale", [["state", null]]), runId: run("older") },
    ]);
    expect(quiet).toEqual([]);
    expect(items.map((item) => item.rank)).toEqual([3, 3, 3, 3]);
    expect(items.find((item) => item.thread.threadId === "stale")?.digest).toBeNull();
  });

  it("holds a run that failed on a usage limit as quiet, no card, and keeps the other failures as cards", () => {
    const failed = (id: string, runFailure: ThreadDigest["runFailure"]): ThreadDigest => ({
      ...digestOf(id, [], "failed"),
      ...(runFailure === undefined ? {} : { runFailure }),
    });
    const { items, quiet } = view(
      ["limit", "error", "stopped", "model"].map((id) => unread(id, "2026-12-07T10:00:00.000Z")),
      [
        failed("limit", { kind: "usageLimit", resetsAt: NOW }),
        failed("error", { kind: "providerError" }),
        failed("stopped", { kind: "interrupted" }),
        failed("model", undefined),
      ],
    );
    expect(ids(quiet)).toEqual(["limit"]);
    expect(ids(items).toSorted()).toEqual(["error", "model", "stopped"]);
  });

  it("leaves a reply that only reports state out of the queue and holds it as quiet", () => {
    const { items, quiet, left } = view(
      [unread("limit", "2026-12-07T10:00:00.000Z")],
      [digestOf("limit", [["state", null]])],
    );
    expect(items).toEqual([]);
    expect(ids(quiet)).toEqual(["limit"]);
    expect(left).toBe(0);
  });

  it("holds a reply as quiet only when every part is a state still working with nothing for him to do", () => {
    const withParts = (
      id: string,
      parts: ReadonlyArray<Record<string, unknown>>,
    ): ThreadDigest => ({
      ...digestOf(id, []),
      parts: parts.map((patch) => ({ ...digestOf(id, [["state", null]]).parts[0]!, ...patch })),
    });
    const digests = [
      withParts("empty", []),
      withParts("failed-state", [{ state: "failed" }]),
      withParts("blocked-state", [{ state: "blocked" }]),
      withParts("waiting-state", [{ state: "waiting_on_user" }]),
      withParts("action-state", [{ user_action: { verb: "Plug in", what: "the phone" } }]),
      withParts("working", [{ state: "working" }]),
      withParts("done", [{ state: "done" }, { state: "working" }]),
      withParts("working-twice", [{ state: "working" }, { state: "working" }]),
    ];
    const { items, quiet } = view(
      digests.map((digest) => unread(digest.threadId, "2026-12-07T10:00:00.000Z")),
      digests,
    );
    expect(new Set(ids(quiet))).toEqual(new Set(["working", "working-twice"]));
    expect(new Set(ids(items))).toEqual(
      new Set(["empty", "failed-state", "blocked-state", "waiting-state", "action-state", "done"]),
    );
    expect(items.map((item) => item.rank)).toEqual([3, 3, 3, 3, 3, 3]);
  });

  it("never hides a turn his typed message started, nor one whose origin the digest does not say", () => {
    const only = (id: string, startedByHim: boolean | undefined): ThreadDigest => {
      const { startedByHim: _dropped, ...rest } = digestOf(id, [["state", null]]);
      return startedByHim === undefined ? rest : { ...rest, startedByHim };
    };
    const digests = [only("his", true), only("unknown", undefined), only("tool", false)];
    const { items, quiet } = view(
      digests.map((digest) => unread(digest.threadId, "2026-12-07T10:00:00.000Z")),
      digests,
    );
    expect(new Set(ids(items))).toEqual(new Set(["his", "unknown"]));
    expect(ids(quiet)).toEqual(["tool"]);
    // A quiet reply stays on the board with what it said.
    expect(quiet[0]?.digest?.parts.map((part) => part.state)).toEqual(["working"]);
  });

  it("keeps a thread with an open request of his in the queue even when its reply is only state", () => {
    const { items } = view(
      [unread("t", "2026-12-07T10:00:00.000Z")],
      [digestOf("t", [["state", null]])],
      [openItem("i1", "t", "2026-12-07T06:00:00.000Z")],
    );
    expect(ids(items)).toEqual(["t"]);
  });

  it("puts what needs him first oldest first, and answers and results below newest first", () => {
    const { items, left } = view(
      [
        unread("result-old", "2026-12-07T08:00:00.000Z"),
        unread("result-new", "2026-12-07T11:00:00.000Z"),
        unread("answer-old", "2026-12-07T07:00:00.000Z"),
        unread("answer-new", "2026-12-07T10:00:00.000Z"),
        unread("asks-new", "2026-12-07T09:30:00.000Z"),
        unread("todo-old", "2026-12-07T06:00:00.000Z"),
        thread(
          "passed-over",
          asking("2026-12-07T05:00:00.000Z", {
            latestUserAuthoredMessageAt: "2026-12-07T05:30:00.000Z",
          }),
        ),
      ],
      [
        digestOf("result-old", [["result", null]]),
        digestOf("result-new", [["failure", null]]),
        digestOf("answer-old", [
          ["answer", "U1"],
          ["state", null],
        ]),
        digestOf("answer-new", [["result", "U2"]]),
        digestOf("asks-new", [["question", null]]),
        digestOf("todo-old", [
          ["todo", null],
          ["answer", "U1"],
        ]),
      ],
    );
    expect(ids(items)).toEqual([
      "todo-old",
      "asks-new",
      "answer-new",
      "answer-old",
      "result-new",
      "result-old",
      "passed-over",
    ]);
    expect(items.map((item) => item.rank)).toEqual([1, 1, 2, 2, 3, 3, 1]);
    expect(left).toBe(7);
  });

  it("ranks an approval or question first and a thread with an open decide item first", () => {
    const { items } = deriveZenQueueView({
      threads: [
        unread("reply", "2026-12-07T10:00:00.000Z"),
        unread("decides", "2026-12-07T10:00:00.000Z"),
        thread("approval", { hasPendingApprovals: true, updatedAt: "2026-12-07T09:30:00.000Z" }),
      ],
      openItems: [],
      infoItems: [
        {
          environmentId,
          kind: "decide",
          state: "delivered",
          threadId: ThreadId.make("decides"),
        },
      ],
      digests: new Map([
        [`${environmentId}:reply`, digestOf("reply", [["result", null]])],
        [`${environmentId}:decides`, digestOf("decides", [["result", null]])],
      ]),
      now: NOW,
    });
    expect(items.map((item) => [item.thread.threadId, item.rank])).toEqual([
      ["approval", 1],
      ["decides", 1],
      ["reply", 3],
    ]);
  });

  it("ranks the corpus cards by the labels: needs him, answers, results, and no state only card", () => {
    const threads = ZEN_CORPUS.map((card) => unread(card.id, card.completedAt));
    const digests = ZEN_CORPUS.map((card) => digestOf(card.id, card.parts));
    const { items, quiet } = view(threads, digests);
    const rankOf = (id: string) =>
      items.find((item) => item.thread.threadId === id)?.rank ?? (4 as const);
    let agree = 0;
    for (const card of ZEN_CORPUS) if (rankOf(card.id) === card.label) agree += 1;
    // The model's own run agreed on 48 of 59; a few disagreements are expected.
    expect(agree).toBeGreaterThanOrEqual(45);
    for (const card of ZEN_CORPUS) {
      if (card.label === 1) expect(rankOf(card.id), card.id).toBe(1);
      // c01 answers his message "test" with "Here and ready.": the digest rightly links it, so it
      // ranks 2; the labeller called it noise.
      // c34's digest holds no part at all: that is a digest that told nothing, so it ranks 3 and
      // stays visible, though the labeller called the message noise.
      if (card.label === 4 && card.id !== "c01" && card.id !== "c34") {
        expect(rankOf(card.id), card.id).toBe(4);
      }
    }
    expect(rankOf("c65")).toBe(2);
    expect(rankOf("c90")).toBe(4);
    expect(ids(quiet)).toContain("c90");
  });
});
