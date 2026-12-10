import {
  EnvironmentId,
  OpenItemId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  type ThreadDigest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { ClientInfoItem } from "./infoItems.ts";
import {
  deriveZenBoard,
  zenLeftAfterThis,
  type ZenBoardAnswered,
  type ZenBoardSeat,
} from "./zenBoard.ts";
import { deriveZenOverview, type ZenOverviewThread } from "./zenOverview.ts";
import { deriveZenQueueView, type ZenOpenItem } from "./zenQueue.ts";

const env = EnvironmentId.make("environment-1");
const NOW = "2026-12-10T12:00:00.000Z";
const at = (time: string) => `2026-12-10T${time}:00.000Z`;
const ref = (id: string) => ({ environmentId: env, threadId: ThreadId.make(id) });

function thread(
  id: string,
  projectId: string,
  patch: Partial<ZenOverviewThread> = {},
): ZenOverviewThread {
  return {
    environmentId: env,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    title: id,
    lineage: { relationshipToParent: null } as ZenOverviewThread["lineage"],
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
    lastVisitedAt: at("11:50"),
    latestRun: null,
    runtime: null,
    updatedAt: at("09:00"),
    ...patch,
  };
}

const asking = (createdAt: string): Partial<ZenOverviewThread> => ({
  hasPendingUserInput: true,
  pendingUserInputAt: createdAt,
  source: {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`request-${createdAt}`),
      kind: "user_input" as never,
      createdAt: DateTime.makeUnsafe(createdAt),
      prompt: "Which card opens first?",
    },
  },
});

const finished = (completedAt: string): Partial<ZenOverviewThread> => ({
  lastVisitedAt: "2026-12-10T08:00:00.000Z",
  latestRun: {
    runId: "run-1" as never,
    status: "completed",
    requestedAt: null,
    startedAt: null,
    completedAt,
    assistantMessageId: null,
  },
});

const working = (since: string): Partial<ZenOverviewThread> => ({
  runtime: {
    status: "running",
    activeRunId: "run-active" as never,
    activityStartedAt: since,
    providerInstanceId: "codex" as never,
    providerName: null,
    lastError: null,
    updatedAt: since,
  },
});

const digest = (
  threadId: string,
  parts: ThreadDigest["parts"],
  status: ThreadDigest["status"] = "ready",
): ThreadDigest => ({
  threadId: ThreadId.make(threadId),
  runId: "run-1" as never,
  status,
  messageIds: [],
  asks: [],
  parts,
  blocks: [],
  createdAt: at("11:00") as never,
});

const part = (
  kind: ThreadDigest["parts"][number]["kind"],
  headline: string,
  patch: Partial<ThreadDigest["parts"][number]> = {},
): ThreadDigest["parts"][number] => ({
  kind,
  answers: null,
  topic: "Topic",
  headline,
  blocks: [],
  focus: null,
  facts: [],
  state: "done",
  user_action: null,
  ...patch,
});

const owed = (owner: string, patch: Partial<ZenOpenItem> = {}): ZenOpenItem => ({
  environmentId: env,
  itemId: OpenItemId.make(`open:${owner}:${patch.createdAt ?? ""}`),
  text: `request of ${owner}`,
  askerThreadId: ThreadId.make("asker"),
  blockedOnThreadId: ThreadId.make(owner),
  createdAt: at("08:00"),
  lastProgressAt: null,
  lastNote: null,
  waitUntil: null,
  waitingFor: null,
  ...patch,
});

function board(input: {
  threads: ReadonlyArray<ZenOverviewThread>;
  openItems?: ReadonlyArray<ZenOpenItem>;
  infoItems?: ReadonlyArray<ClientInfoItem>;
  digests?: ReadonlyArray<ThreadDigest>;
  answered?: ReadonlyArray<ZenBoardAnswered>;
  seats?: ReadonlyArray<ZenBoardSeat>;
}) {
  const digests = new Map(input.digests?.map((entry) => [`${env}:${entry.threadId}`, entry]));
  const overview = deriveZenOverview({
    threads: input.threads,
    openItems: input.openItems ?? [],
    infoItems: input.infoItems ?? [],
    turnEnds: [],
    now: NOW,
  });
  const queue = deriveZenQueueView({
    threads: input.threads,
    openItems: input.openItems ?? [],
    infoItems: input.infoItems ?? [],
    digests,
    now: NOW,
  });
  return {
    queue,
    board: deriveZenBoard({
      overview,
      queue,
      digests,
      ...(input.answered === undefined ? {} : { answered: input.answered }),
      ...(input.seats === undefined ? {} : { seats: input.seats }),
      now: NOW,
    }),
  };
}

const rowOf = (result: ReturnType<typeof board>["board"], project: string) =>
  result.sections.flatMap((section) => section.rows).find((row) => row.projectId === project)!;

describe("deriveZenBoard", () => {
  it("puts each project in the section by what it needs from him", () => {
    const { board: result } = board({
      threads: [
        thread("ask", "p-ask", asking(at("10:00"))),
        thread("read", "p-read", finished(at("11:00"))),
        thread("busy", "p-busy", working(at("11:30"))),
        thread("still", "p-still"),
      ],
      digests: [
        digest("read", [part("result", "The report is in", { answers: "U1" })]),
        digest("ask", [part("question", "Which card first?")]),
      ],
    });
    expect(result.sections.map((section) => section.id)).toEqual([
      "answered",
      "need",
      "new",
      "working",
      "quiet",
    ]);
    expect(rowOf(result, "p-ask").section).toBe("need");
    expect(rowOf(result, "p-read").section).toBe("new");
    expect(rowOf(result, "p-busy").section).toBe("working");
    expect(rowOf(result, "p-still").section).toBe("quiet");
    expect(result.counts).toEqual({ all: 4, need: 1, new: 1, working: 1 });
  });

  it("is one row per project however many sessions it has, with its sessions as text", () => {
    const { board: result } = board({
      threads: [
        thread("a", "p1", working(at("11:00"))),
        thread("b", "p1"),
        thread("c", "p1", { snoozedUntil: "2026-12-11T00:00:00.000Z" }),
      ],
    });
    const rows = result.sections.flatMap((section) => section.rows);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sessions.map((session) => session.state).sort()).toEqual([
      "idle",
      "snoozed",
      "working",
    ]);
    expect(rows[0]!.working).toBe(1);
  });

  it("numbers a project by the place of its best card in the queue", () => {
    const { board: result, queue } = board({
      threads: [
        thread("old", "p-old", asking(at("08:00"))),
        thread("new", "p-new", asking(at("09:00"))),
        thread("res", "p-res", finished(at("11:00"))),
      ],
    });
    expect(queue.items.map((item) => item.thread.threadId)).toEqual(["old", "new", "res"]);
    expect(rowOf(result, "p-old").rank).toBe(1);
    expect(rowOf(result, "p-new").rank).toBe(2);
    expect(rowOf(result, "p-res").rank).toBe(3);
    expect(result.sections[1]!.rows.map((row) => row.projectId)).toEqual(["p-old", "p-new"]);
  });

  it("leads with what asks of him, then what answers him, and shows state as no headline", () => {
    const { board: result } = board({
      threads: [thread("a", "p-a", finished(at("11:00")))],
      digests: [
        digest("a", [
          part("state", "Building the shell"),
          part("answer", "The cost table", { answers: "U2", topic: "Costs" }),
        ]),
      ],
    });
    const row = rowOf(result, "p-a");
    expect(row.headline).toEqual({ kind: "digest", text: "The cost table" });
    expect(row.topic).toBe("Costs");
  });

  it("names what is asked: questions counted by the digest, an approval, or his move", () => {
    const { board: result } = board({
      threads: [
        thread("q", "p-q", asking(at("08:00"))),
        thread("m", "p-m", { ...finished(at("11:00")) }),
      ],
      digests: [
        digest("q", [part("question", "One?"), part("question", "Two?")]),
        digest("m", [part("todo", "Merge the branch")]),
      ],
    });
    expect(rowOf(result, "p-q").ask).toEqual({ kind: "questions", count: 2 });
    expect(rowOf(result, "p-m").ask).toEqual({ kind: "move" });
  });

  it("shows the agent's own first line, marked pending, while the digest is not ready", () => {
    const pending = board({
      threads: [thread("a", "p-a", finished(at("11:00")))],
      digests: [digest("a", [], "pending")],
      infoItems: [],
    }).board;
    expect(rowOf(pending, "p-a").headline).toEqual({ kind: "state", state: "waiting" });
    const withNote = board({
      threads: [thread("a", "p-a", finished(at("11:00")))],
      openItems: [owed("a", { lastNote: "Rebuilding the index\nmore" })],
      digests: [digest("a", [], "pending")],
    }).board;
    expect(rowOf(withNote, "p-a").headline).toEqual({
      kind: "line",
      text: "Rebuilding the index",
      pending: true,
    });
  });

  it("counts a project's open requests and how long the quietest has been quiet", () => {
    const { board: result } = board({
      threads: [thread("a", "p1"), thread("b", "p1")],
      openItems: [
        owed("a", { createdAt: at("06:00"), lastProgressAt: at("10:00") }),
        owed("b", { createdAt: at("07:00"), lastProgressAt: null }),
      ],
    });
    const row = rowOf(result, "p1");
    expect(row.requests).toHaveLength(2);
    expect(row.requestsQuietSince).toBe(at("07:00"));
  });

  it("holds a limit that resumes by itself as a quiet line, never a card or a count", () => {
    const limited = thread("lim", "p-lim", {
      ...finished(at("11:00")),
      limitRecovery: {
        runId: "run-1" as never,
        resetAt: "2026-12-10T17:00:00.000Z" as never,
        autoResume: true,
      },
    });
    const { board: result, queue } = board({ threads: [limited, thread("other", "p-lim")] });
    const row = rowOf(result, "p-lim");
    expect(row.limitLines).toEqual([
      { thread: ref("lim"), title: "lim", resumesAt: "2026-12-10T17:00:00.000Z", resumes: true },
    ]);
    expect(row.sessions.find((session) => session.thread.threadId === "lim")!.state).toBe(
      "limited",
    );
    // The queue counts cards only; a limit line never adds one.
    expect(zenLeftAfterThis(queue.items.length)).toBe(Math.max(0, queue.items.length - 1));
  });

  describe("a thread whose turn failed on a usage limit", () => {
    const failedOnLimit = (patch: Partial<NonNullable<ZenOverviewThread["runtime"]>> = {}) =>
      ({
        runtime: {
          status: "failed",
          activeRunId: null,
          providerInstanceId: "replay" as never,
          providerName: null,
          lastError: "Replay (dev) is out of usage",
          lastErrorClass: "usage_limit",
          updatedAt: at("11:00"),
          ...patch,
        },
      }) as Partial<ZenOverviewThread>;

    it("shows a quiet line with the reset from its own runtime, with no recovery set", () => {
      const { board: result } = board({
        threads: [
          thread("lim", "p-lim", failedOnLimit({ usageLimitResetAt: "2026-12-10T17:00:00.000Z" })),
        ],
      });
      const row = rowOf(result, "p-lim");
      expect(row.limitLines).toEqual([
        { thread: ref("lim"), title: "lim", resumesAt: "2026-12-10T17:00:00.000Z", resumes: false },
      ]);
      expect(row.sessions[0]!.state).toBe("limited");
    });

    it("shows paused with no reset when the limit names none", () => {
      const { board: result } = board({ threads: [thread("lim", "p-lim", failedOnLimit())] });
      expect(rowOf(result, "p-lim").limitLines).toEqual([
        { thread: ref("lim"), title: "lim", resumesAt: null, resumes: false },
      ]);
    });

    it("shows the limit that holds its queue", () => {
      const { board: result } = board({
        threads: [
          thread("lim", "p-lim", {
            heldQueue: {
              count: 1,
              earliestHeldAt: at("11:00"),
              reason: "usageLimit",
              firstPreview: null,
              usageLimitResetAt: "2026-12-10T17:00:00.000Z",
            },
          }),
        ],
      });
      expect(rowOf(result, "p-lim").limitLines[0]?.resumesAt).toBe("2026-12-10T17:00:00.000Z");
    });

    it("shows nothing once its reset has passed and nothing resumes it", () => {
      const { board: result } = board({
        threads: [thread("lim", "p-lim", failedOnLimit({ usageLimitResetAt: at("11:30") }))],
      });
      expect(rowOf(result, "p-lim").limitLines).toEqual([]);
    });
  });

  describe("usage, one seat per reading state", () => {
    const seat = (name: string, reading: ZenBoardSeat["reading"]): ZenBoardSeat => ({
      environmentId: env,
      instanceId: name,
      name,
      reading,
    });
    const usage = (seats: ReadonlyArray<ZenBoardSeat>) =>
      board({ threads: [thread("a", "p1")], seats }).board.usage;

    it("counts only the seats read and limited, with the first limit that lifts", () => {
      const result = usage([
        seat("notYet", { state: "notYet" }),
        seat("unsupported", { state: "unsupported" }),
        seat("needsAccess", { state: "needsAccess" }),
        seat("failed", { state: "failed", failedAt: at("10:00"), reason: "probe timed out" }),
        seat("free", { state: "read", readAt: at("11:00"), limited: false }),
        seat("late", { state: "read", readAt: at("11:00"), limited: true, limitedUntil: at("19:00") }),
        seat("soon", { state: "read", readAt: at("11:00"), limited: true, limitedUntil: at("17:00") }),
        seat("passed", { state: "read", readAt: at("11:00"), limited: true, limitedUntil: at("11:30") }),
      ]);
      expect(result.seats).toHaveLength(8);
      expect(result.limited.map((entry) => entry.name)).toEqual(["late", "soon"]);
      expect(result.firstBack).toBe(at("17:00"));
      expect(result.attention).toBe(true);
    });

    it("counts a seat limited with no known reset, without a time to come back", () => {
      const result = usage([seat("a", { state: "read", readAt: at("11:00"), limited: true })]);
      expect(result.limited).toHaveLength(1);
      expect(result.firstBack).toBeNull();
    });

    it("needs no attention when every seat that reports is read and none is limited", () => {
      const result = usage([
        seat("unsupported", { state: "unsupported" }),
        seat("free", { state: "read", readAt: at("11:00"), limited: false }),
      ]);
      expect(result.limited).toHaveLength(0);
      expect(result.attention).toBe(false);
    });
  });

  it("moves a project he answered to You answered and out of the others", () => {
    const { board: result } = board({
      threads: [thread("q", "p-q", asking(at("08:00")))],
      answered: [{ thread: ref("q"), at: at("11:58"), text: "Fine, widen the mandate" }],
    });
    const row = rowOf(result, "p-q");
    expect(row.section).toBe("answered");
    expect(row.answered?.text).toBe("Fine, widen the mandate");
    expect(result.counts.need).toBe(0);
  });

  it("shows a reply the queue holds back as quiet, with its headline, so nothing is invisible", () => {
    const { board: result, queue } = board({
      threads: [thread("q", "p-q", finished(at("11:00")))],
      digests: [
        {
          ...digest("q", [part("state", "Building the web client shell", { state: "working" })]),
          startedByHim: false,
        },
      ],
    });
    expect(queue.items).toHaveLength(0);
    expect(queue.quiet).toHaveLength(1);
    const row = rowOf(result, "p-q");
    expect(row.section).toBe("quiet");
    expect(row.quiet).toEqual([
      {
        key: queue.quiet[0]!.key,
        thread: ref("q"),
        headline: { kind: "digest", text: "Building the web client shell" },
      },
    ]);
  });

  it("numbers the rows in the order shown, without gaps, however many cards a project holds", () => {
    const { board: result, queue } = board({
      threads: [
        thread("a1", "p-a", asking(at("08:00"))),
        thread("a2", "p-a", asking(at("08:30"))),
        thread("b", "p-b", asking(at("09:00"))),
        thread("c", "p-c", finished(at("11:00"))),
      ],
    });
    expect(queue.items).toHaveLength(4);
    expect(rowOf(result, "p-a").rank).toBe(1);
    expect(rowOf(result, "p-b").rank).toBe(2);
    expect(rowOf(result, "p-c").rank).toBe(3);
  });

  it("starts the numbers at 1 again once the first project is answered and moves to You answered", () => {
    const { board: result, queue } = board({
      threads: [
        thread("a", "p-a", asking(at("08:00"))),
        thread("b", "p-b", asking(at("09:00"))),
        thread("c", "p-c", finished(at("11:00"))),
      ],
      answered: [{ thread: ref("a"), at: at("11:58"), text: "x" }],
    });
    expect(queue.items).toHaveLength(3);
    expect(rowOf(result, "p-a").section).toBe("answered");
    expect(rowOf(result, "p-b").rank).toBe(1);
    expect(rowOf(result, "p-c").rank).toBe(2);
  });

  it("never leaves a row without words: no message shows the session's state", () => {
    const { board: result } = board({ threads: [thread("a", "p-a", working(at("11:00")))] });
    expect(rowOf(result, "p-a").headline).toEqual({ kind: "state", state: "working" });
  });

  it("counts the cards left after the one in view, never below zero", () => {
    expect(zenLeftAfterThis(46)).toBe(45);
    expect(zenLeftAfterThis(1)).toBe(0);
    expect(zenLeftAfterThis(0)).toBe(0);
  });
});
