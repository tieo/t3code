import { mSource } from "gt-i18n";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  agendaEmptyState,
  agendaUnavailableHost,
  createAgendaAtom,
  createCandidateSession,
  suggestionControls,
} from "./agenda.ts";
import type { ClientInfoItem } from "./infoItems.ts";
import {
  createZenOverviewDeriver,
  deriveZenOverview,
  stabilizeZenOverview,
  type ZenOverview,
  type ZenOverviewThread,
  zenEtaHistory,
  zenOwedEtaHistory,
  zenPinPage,
  zenPinStep,
  zenThreadPins,
  zenUnknownHosts,
  zenTopicSections,
  createZenReadingStore,
  zenActionCount,
  zenNarration,
  zenTranscript,
  zenContext,
  zenTopics,
  zenMove,
  zenFocus,
} from "./zenOverview.ts";
import type { HostFilterOption } from "./hostFilter.ts";
import type { ZenOpenItem } from "./zenQueue.ts";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type {
  AgendaCandidateRead,
  AgendaCandidateDecision,
  InfoItemId,
} from "@t3tools/contracts/infoItems";
import {
  MessageId,
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OpenItemId } from "@t3tools/contracts/orchestratorMcp";

// The mock's world: 14:20 on 9 Dec, the sessions of mock-zen-overview.html.
const env = EnvironmentId.make("environment-1");
const NOW = "2026-12-09T14:20:00.000Z";
const at = (time: string, day = "2026-12-09") => `${day}T${time}:00.000Z`;
const project = ProjectId.make("project-t3code");

function thread(id: string, patch: Partial<ZenOverviewThread> = {}): ZenOverviewThread {
  return {
    environmentId: env,
    id: ThreadId.make(id),
    projectId: project,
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
    lastVisitedAt: at("14:19"),
    latestRun: null,
    runtime: null,
    updatedAt: at("09:00"),
    ...patch,
  };
}

const request = (kind: "user_input" | "command", createdAt: string, extra = {}) => ({
  source: {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`request-${createdAt}`),
      kind,
      createdAt: DateTime.makeUnsafe(createdAt),
      ...extra,
    },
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

const finished = (completedAt: string, lastVisitedAt: string): Partial<ZenOverviewThread> => ({
  lastVisitedAt,
  latestRun: {
    runId: "run" as never,
    status: "completed",
    requestedAt: null,
    startedAt: null,
    completedAt,
    assistantMessageId: null,
  },
});

let nextId = 0;
const info = (threadId: string | null, patch: Partial<ClientInfoItem>): ClientInfoItem => ({
  environmentId: env,
  itemId: `info:${(nextId += 1)}` as InfoItemId,
  kind: "result",
  text: "Done.",
  source: "agent",
  threadId: threadId === null ? null : ThreadId.make(threadId),
  state: "delivered",
  createdAt: at("12:00"),
  ...patch,
});

const owed = (owner: string, patch: Partial<ZenOpenItem> = {}): ZenOpenItem => ({
  environmentId: env,
  itemId: OpenItemId.make(`open-item:${owner}`),
  text: `request of ${owner}`,
  askerThreadId: ThreadId.make("asker"),
  blockedOnThreadId: ThreadId.make(owner),
  createdAt: at("08:12"),
  lastProgressAt: null,
  lastNote: null,
  waitUntil: null,
  waitingFor: null,
  ...patch,
});

/** The fourteen sessions of the mock's main list, as T3 holds them. */
function mockWorld() {
  const threads = [
    thread("refund"),
    thread("release", {
      hasPendingApprovals: true,
      ...request("command", at("14:11"), { prompt: "Run a command" }),
    }),
    thread("zen11", {
      hasPendingUserInput: true,
      pendingUserInputAt: at("14:02"),
      ...request("user_input", at("14:02"), { prompt: "Which card opens first when Zen starts?" }),
    }),
    thread("franke"),
    thread("cpu"),
    thread("model"),
    thread("cron"),
    thread("sync"),
    thread("deploy"),
    thread("signin", working(at("14:16"))),
    thread("t3last", finished(at("14:08"), at("14:00"))),
    thread("hex", { updatedAt: at("13:18") }),
    thread("rule", { updatedAt: at("09:18") }),
    thread("fool", { updatedAt: at("07:45") }),
  ];
  const infoItems = [
    info("refund", {
      kind: "status",
      key: "status:refund",
      text: "Neuland signs in to claude.ai with Google for the refund quote.",
      eta: at("14:24"),
      etaKind: "estimate",
      createdAt: at("14:15"),
    }),
    info("franke", {
      kind: "decide",
      text: "Franke box: the 258 EUR offer is gone; cheapest orderable is 269.00 EUR.",
      options: ["Wait until 16 Dec", "Order at 269.00"],
      createdAt: at("02:53"),
    }),
    info("cpu", {
      zenContext: "What caused the spike?",
      kind: "result",
      text: "Cause found.",
      createdAt: at("14:18"),
    }),
    info("model", {
      zenContext: "Can I use the new build?",
      kind: "failure",
      text: "Both builders died.",
      createdAt: at("10:47"),
    }),
    info("deploy", {
      kind: "status",
      key: "status:deploy",
      text: "Deploy of staging queued.",
      eta: at("14:31"),
      etaKind: "known",
      createdAt: at("14:12"),
    }),
    info("hex", {
      zenContext: "What happened?",
      state: "seen",
      seenAt: at("13:20"),
      createdAt: at("13:18"),
    }),
    info("rule", {
      zenContext: "What happened?",
      state: "seen",
      seenAt: at("09:30"),
      createdAt: at("09:18"),
    }),
    info("fool", {
      zenContext: "What happened?",
      state: "seen",
      seenAt: at("08:00"),
      createdAt: at("07:45"),
    }),
    info(null, {
      kind: "failure",
      key: "limit:codex",
      source: "t3",
      text: "Codex",
      eta: at("00:00", "2026-12-12"),
      etaKind: "known",
    }),
  ];
  const openItems = [
    owed("cron", {
      text: "are we doing cron jobs with llms now?",
      lastNote: "Replacing it with a timer.",
    }),
    owed("sync", {
      createdAt: at("02:52"),
      text: "display how long it will take",
      lastProgressAt: at("12:00"),
      lastNote: "Mock ready.",
      waitUntil: at("17:00"),
    }),
  ];
  return { threads, infoItems, openItems };
}

const derive = (world: ReturnType<typeof mockWorld>, now = NOW) =>
  deriveZenOverview({ ...world, turnEnds: [], now });

const table = (overview: ZenOverview) =>
  overview.sections.flatMap((section) =>
    section.rows.map((row) => [section.id, row.thread.threadId, row.top?.type ?? null]),
  );

describe("deriveZenOverview", () => {
  it("Z1: sorts the mock's sessions into need, res, owed, run and quiet", () => {
    const overview = derive(mockWorld());
    expect(overview.sections.map((section) => section.id)).toEqual([
      "need",
      "res",
      "owed",
      "run",
      "quiet",
    ]);
    expect(table(overview)).toEqual([
      // Needs you: the longest waiting first.
      ["need", "franke", "decide"],
      ["need", "zen11", "question"],
      ["need", "release", "approval"],
      // New results: the newest first.
      ["res", "cpu", "result"],
      ["res", "model", "failure"],
      // Owed you: the oldest first.
      ["owed", "sync", "owed"],
      ["owed", "cron", "owed"],
      // Running: the soonest end first, then work with no end.
      ["run", "refund", "status"],
      ["run", "deploy", "status"],
      ["run", "signin", null],
      // Quiet: the latest first.
      ["quiet", "t3last", null],
      ["quiet", "hex", "result"],
      ["quiet", "rule", "result"],
      ["quiet", "fool", "result"],
    ]);
    expect(overview.start).toBe(5);
  });

  it("Z1: each row carries what its cell shows", () => {
    const rows = derive(mockWorld()).sections.flatMap((section) => section.rows);
    const row = (id: string) => rows.find((candidate) => candidate.thread.threadId === id)!;

    expect(row("franke").top).toMatchObject({
      type: "decide",
      open: true,
      tick: "delivered",
      options: ["Wait until 16 Dec", "Order at 269.00"],
    });
    expect(row("release").top).toMatchObject({
      type: "approval",
      text: "Run a command",
      tick: null,
      requestId: "request-2026-12-09T14:11:00.000Z",
    });
    expect(row("refund").top).toMatchObject({ eta: at("14:24"), etaKind: "estimate" });
    expect(row("refund").top?.overdueMinutes).toBeUndefined();
    expect(row("cron").top).toMatchObject({
      text: "are we doing cron jobs with llms now?",
      progress: "Replacing it with a timer.",
      owedMinutes: 368,
      stale: false,
    });
    expect(row("cron").top?.eta).toBeUndefined();
    expect(row("sync").top).toMatchObject({ eta: at("17:00"), etaKind: "estimate" });
    expect(row("signin").activity).toEqual({ kind: "working", since: at("14:16") });
    expect(row("t3last").activity).toEqual({ kind: "waiting", since: at("14:08") });
    expect(row("hex").top).toMatchObject({ tick: "seen", seenAt: at("13:20") });
    expect(row("hex").title).toBe("hex");
    expect(row("hex").projectId).toBe(project);
  });

  it("shows a provider limit as the one global pill, in no session", () => {
    const overview = derive(mockWorld());
    expect(overview.limits.map((limit) => [limit.provider, limit.eta, limit.etaKind])).toEqual([
      ["Codex", at("00:00", "2026-12-12"), "known"],
    ]);
    expect(overview.global).toEqual([]);
  });

  it("Z3: an act from the sign-in puts the session in need, its status a mark", () => {
    const world = mockWorld();
    world.infoItems.push(
      info("refund", {
        kind: "act",
        text: "Google asks you to confirm the sign-in on your phone.",
        url: "https://accounts.google.com/",
        step: "phone",
        createdAt: at("14:22"),
      }),
    );
    const refund = derive(world)
      .sections.find((section) => section.id === "need")!
      .rows.find((row) => row.thread.threadId === "refund")!;
    expect(refund.top).toMatchObject({
      type: "act",
      url: "https://accounts.google.com/",
      step: "phone",
    });
    expect(refund.marks).toEqual(["status"]);
  });

  it("Z4: once the act is done the session runs on its status", () => {
    const world = mockWorld();
    world.infoItems.push(
      info("refund", { kind: "act", url: "https://accounts.google.com/", state: "done" }),
    );
    expect(table(derive(world))).toContainEqual(["run", "refund", "status"]);
  });

  it("Z5: a status past the session's own eta is overdue by its minutes and runs first", () => {
    const world = mockWorld();
    world.infoItems[0] = info("refund", {
      kind: "status",
      text: "Tile-drag reader deploying.",
      eta: at("13:00"),
      etaKind: "estimate",
      createdAt: at("12:29"),
    });
    world.infoItems.push(
      info("deploy-early", { kind: "status", eta: at("13:30"), etaKind: "estimate" }),
    );
    world.threads.push(thread("deploy-early"));
    const run = derive(world).sections.find((section) => section.id === "run")!;
    expect(run.rows.map((row) => [row.thread.threadId, row.top?.overdueMinutes])).toEqual([
      ["refund", 80],
      ["deploy-early", 50],
      ["deploy", undefined],
      ["signin", undefined],
    ]);
  });

  it("a known end T3 read from a system never reads as overdue", () => {
    const world = mockWorld();
    world.infoItems.push(
      info("model", {
        kind: "status",
        source: "t3",
        eta: at("13:00"),
        etaKind: "known",
      }),
    );
    const model = derive(world)
      .sections.flatMap((section) => section.rows)
      .find((row) => row.thread.threadId === "model")!;
    expect(model.items.find((item) => item.type === "status")?.overdueMinutes).toBeUndefined();
  });

  it("Z8: a seen result moves to quiet, keeping when it was seen", () => {
    const world = mockWorld();
    world.infoItems[2] = info("cpu", {
      zenContext: "What caused the spike?",
      state: "seen",
      seenAt: at("14:19"),
      createdAt: at("14:18"),
    });
    const overview = derive(world);
    expect(table(overview)).toContainEqual(["quiet", "cpu", "result"]);
    expect(overview.start).toBe(4);
  });

  it("Z10: an answered decision leaves need; the to-do it became is owed", () => {
    const world = mockWorld();
    world.infoItems[1] = info("franke", {
      kind: "decide",
      options: ["Wait until 16 Dec", "Order at 269.00"],
      state: "done",
      answer: "Wait until 16 Dec",
    });
    world.openItems.push(
      owed("franke", {
        text: "get the franke box",
        createdAt: at("14:21"),
        lastNote: "Waiting for an offer at or under 260 EUR.",
        waitUntil: at("00:00", "2026-12-16"),
      }),
    );
    const overview = derive(world, at("14:21"));
    const franke = overview.sections
      .flatMap((section) => section.rows)
      .find((row) => row.thread.threadId === "franke")!;
    expect(franke.section).toBe("owed");
    expect(franke.top).toMatchObject({ type: "owed", text: "get the franke box" });
    expect(franke.marks).toEqual([]);
  });

  it("an owed item a day without progress is stale; one past its waitUntil is overdue", () => {
    const world = mockWorld();
    world.openItems[0] = owed("cron", { createdAt: at("10:00", "2026-12-08") });
    world.openItems[1] = owed("sync", { waitUntil: at("13:50") });
    const rows = derive(world).sections.find((section) => section.id === "owed")!.rows;
    expect(
      rows.map((row) => [row.thread.threadId, row.top?.stale, row.top?.overdueMinutes]),
    ).toEqual([
      ["sync", false, 30],
      ["cron", true, undefined],
    ]);
  });

  it("a sign-in that lapsed waits in need with its page; a live one reads from the shell", () => {
    const world = mockWorld();
    world.infoItems.push(
      info("hex", {
        kind: "secret",
        source: "t3",
        text: "Google password",
        url: "https://accounts.example.com/",
        createdAt: at("14:00"),
      }),
    );
    world.threads.push(
      thread("live-secret", {
        hasPendingUserInput: true,
        pendingUserInputAt: at("14:10"),
        ...request("user_input", at("14:10"), { userOnly: true }),
      }),
    );
    const need = derive(world).sections.find((section) => section.id === "need")!.rows;
    expect(need.map((row) => [row.thread.threadId, row.top?.type, row.top?.url])).toContainEqual([
      "hex",
      "secret",
      "https://accounts.example.com/",
    ]);
    expect(need.find((row) => row.thread.threadId === "hex")?.marks).toEqual(["result"]);
    expect(need.find((row) => row.thread.threadId === "live-secret")?.top?.type).toBe("secret");
  });

  it("a snoozed session stays quiet, unless its agent is blocked on the user", () => {
    const world = mockWorld();
    const snooze = { snoozedUntil: at("18:00"), snoozedAt: at("14:05") };
    // zen11 asks a question and cpu holds a new result; both are snoozed.
    world.threads[2] = { ...world.threads[2]!, ...snooze };
    world.threads[4] = { ...world.threads[4]!, ...snooze };
    const overview = derive(world);
    expect(table(overview)).toContainEqual(["need", "zen11", "question"]);
    expect(table(overview)).toContainEqual(["quiet", "cpu", "result"]);
    const zen11 = overview.sections[0]!.rows.find((row) => row.thread.threadId === "zen11");
    expect(zen11?.snoozed).toBe(true);
    expect(overview.start).toBe(4);
  });

  it("keeps owed requests of a session it does not know, archived or deleted, marked", () => {
    const world = mockWorld();
    world.openItems.push(owed("elsewhere"), owed("gone"));
    world.threads[6] = { ...world.threads[6]!, archivedAt: at("13:00") };
    world.threads.push(thread("gone", { deletedAt: at("13:30") }));
    world.infoItems.push(info("cron", { kind: "result", text: "Old result" }));
    const rows = derive(world).sections.flatMap((section) => section.rows);
    expect(rows.find((row) => row.thread.threadId === "elsewhere")).toMatchObject({
      section: "owed",
      title: null,
      projectId: null,
      sessionEnded: null,
    });
    const cron = rows.find((row) => row.thread.threadId === "cron");
    expect(cron).toMatchObject({ section: "owed", title: "cron", sessionEnded: "archived" });
    // Only what is still owed stays; the archived session's own items left with it.
    expect(cron?.items.map((item) => item.type)).toEqual(["owed"]);
    expect(rows.find((row) => row.thread.threadId === "gone")).toMatchObject({
      section: "owed",
      sessionEnded: "deleted",
    });
  });

  it("a subagent's items show on its top-level session's row, naming the subagent", () => {
    const world = mockWorld();
    const subagentOf = (parent: string) => ({
      lineage: {
        relationshipToParent: "subagent",
        parentThreadId: ThreadId.make(parent),
      } as ZenOverviewThread["lineage"],
    });
    world.threads.push(thread("sub", subagentOf("rule")), thread("subsub", subagentOf("sub")));
    world.infoItems.push(
      info("subsub", {
        kind: "decide",
        text: "Which cache?",
        options: ["Redis", "None"],
        createdAt: at("14:10"),
      }),
    );
    world.openItems.push(owed("sub"));
    const overview = derive(world);
    const rows = overview.sections.flatMap((section) => section.rows);
    expect(rows.map((row) => row.thread.threadId)).not.toContain("sub");
    expect(rows.map((row) => row.thread.threadId)).not.toContain("subsub");
    const rule = rows.find((row) => row.thread.threadId === "rule")!;
    expect(rule.section).toBe("need");
    expect(rule.top).toMatchObject({
      type: "decide",
      subagent: { thread: { environmentId: env, threadId: "subsub" }, title: "subsub" },
    });
    expect(rule.items.find((item) => item.type === "owed")?.subagent?.title).toBe("sub");

    world.threads.splice(
      world.threads.findIndex((entry) => entry.id === "rule"),
      1,
    );
    const partial = derive(world).sections.flatMap((section) => section.rows);
    expect(partial.find((row) => row.key === rule.key)).toMatchObject({
      title: "subsub",
      thread: rule.thread,
      top: { subagent: { title: "subsub" } },
    });
  });

  it("Z2: forty sessions each get exactly one row", () => {
    const world = mockWorld();
    for (let index = 0; index < 26; index += 1) {
      const id = `more-${index}`;
      const time = `${String(13 - Math.floor(index / 2)).padStart(2, "0")}:${index % 2 ? "00" : "30"}`;
      world.threads.push(
        index % 5 === 0 ? thread(id, working(at(time))) : thread(id, { updatedAt: at(time) }),
      );
    }
    const overview = derive(world);
    const rows = overview.sections.flatMap((section) => section.rows);
    expect(rows).toHaveLength(40);
    expect(new Set(rows.map((row) => row.key)).size).toBe(40);
    expect(overview.sections.map((section) => [section.id, section.rows.length])).toEqual([
      ["need", 3],
      ["res", 2],
      ["owed", 2],
      ["run", 9],
      ["quiet", 24],
    ]);
    const quiet = overview.sections.find((section) => section.id === "quiet")!.rows;
    const since = quiet.map((row) => row.activity.since ?? "");
    expect(since).toEqual([...since].sort().reverse());
  });
});

describe("zenEtaHistory", () => {
  it("D2: reads each earlier status with its eta as met or missed", () => {
    const status = info("refund", {
      kind: "status",
      text: "Tile-drag reader deploying.",
      eta: at("13:00"),
      etaKind: "estimate",
      createdAt: at("12:29"),
      earlier: [
        {
          kind: "status",
          text: "Building the line solver.",
          at: at("11:40"),
          eta: at("12:30"),
          etaKind: "estimate",
        },
        {
          kind: "status",
          text: "Refund flows run live.",
          at: at("10:15"),
          eta: at("11:30"),
          etaKind: "estimate",
        },
        { kind: "status", text: "Reading the quote page.", at: at("09:50") },
      ],
    });
    expect(
      zenEtaHistory(status, Date.parse(NOW)).map((entry) => [
        entry.text,
        entry.outcome,
        entry.endedAt,
        entry.lateMinutes,
      ]),
    ).toEqual([
      ["Tile-drag reader deploying.", "missed", null, 80],
      ["Building the line solver.", "met", at("12:29"), null],
      // Replaced at 11:40, ten minutes past its eta.
      ["Refund flows run live.", "missed", at("11:40"), 10],
      ["Reading the quote page.", "none", at("10:15"), null],
    ]);
  });

  it("an eta still ahead is open", () => {
    const status = info("deploy", { kind: "status", eta: at("14:31"), etaKind: "known" });
    expect(zenEtaHistory(status, Date.parse(NOW))).toMatchObject([
      { outcome: "open", eta: at("14:31"), etaKind: "known", endedAt: null },
    ]);
  });
});

describe("zenOwedEtaHistory", () => {
  it("reads each replaced wait of an owed request as met or missed by when it was replaced", () => {
    const item = owed("release", {
      lastProgressAt: at("13:50"),
      lastNote: "Deploying.",
      waitUntil: at("15:00"),
      waitHistory: [
        { eta: at("13:00"), statedAt: at("12:00"), replacedAt: at("13:50"), note: "Tests run." },
        { eta: at("12:30"), statedAt: at("10:00"), replacedAt: at("12:00"), note: "Building." },
      ],
    });
    expect(
      zenOwedEtaHistory(item, Date.parse(NOW)).map((entry) => [
        entry.text,
        entry.at,
        entry.outcome,
        entry.endedAt,
        entry.lateMinutes,
      ]),
    ).toEqual([
      ["Deploying.", at("13:50"), "open", null, null],
      ["Tests run.", at("12:00"), "missed", at("13:50"), 50],
      ["Building.", at("10:00"), "met", at("12:00"), null],
    ]);
  });

  it("a request that never waited on a time shows only its last word", () => {
    expect(zenOwedEtaHistory(owed("quiet"), Date.parse(NOW))).toMatchObject([
      { text: "request of quiet", at: at("08:12"), outcome: "none", endedAt: null },
    ]);
  });
});

describe("zenThreadPins", () => {
  const pinned = (items: ReadonlyArray<ClientInfoItem>) =>
    zenThreadPins({
      items,
      thread: { environmentId: env, threadId: ThreadId.make("refund") },
      now: NOW,
    }).map((item) => [item.type, item.text]);

  it("pins only what waits on the user, oldest first", () => {
    expect(
      pinned([
        info("refund", { kind: "result", text: "Older result.", createdAt: at("12:00") }),
        info("refund", { kind: "result", text: "Newer result.", createdAt: at("13:00") }),
        info("refund", {
          kind: "decide",
          text: "Refund or credit?",
          options: ["Refund", "Credit"],
          createdAt: at("13:30"),
        }),
        info("refund", {
          kind: "act",
          text: "Confirm on your phone.",
          url: "https://accounts.example.com/",
          step: "phone",
          createdAt: at("11:00"),
        }),
        info("refund", { kind: "failure", text: "Upload failed.", createdAt: at("12:30") }),
      ]),
    ).toEqual([
      ["act", "Confirm on your phone."],
      ["decide", "Refund or credit?"],
    ]);
  });

  it("leaves out what is done or read, other sessions and statuses", () => {
    expect(
      pinned([
        info("refund", { kind: "act", url: "https://a.example/", state: "done" }),
        info("refund", { kind: "decide", options: ["a", "b"], answer: "a", state: "done" }),
        info("refund", { kind: "result", text: "Read.", state: "seen" }),
        info("refund", { kind: "status", text: "Running." }),
        info("other", { kind: "result", text: "Elsewhere." }),
        info(null, { kind: "result", text: "No session." }),
      ]),
    ).toEqual([]);
  });

  it("keeps a seen action pending when dozens of result cards arrive", () => {
    const action = info("refund", {
      kind: "act",
      text: "Confirm the move.",
      url: "https://a.example/",
      state: "seen",
    });
    const results = Array.from({ length: 67 }, () => info("refund", { kind: "result" }));
    expect(pinned([action, ...results])).toEqual([["act", "Confirm the move."]]);
  });
});

describe("zenPinPage", () => {
  const items = (count: number, kind: "decide" | "act" = "decide") =>
    Array.from({ length: count }, (_, index) =>
      info("refund", {
        kind,
        text: `Question ${index + 1}`,
        options: ["Yes", "No"],
        createdAt: at(`10:0${index}`),
      }),
    );
  const pinsOf = (list: ReadonlyArray<ClientInfoItem>) =>
    zenThreadPins({
      items: list,
      thread: { environmentId: env, threadId: ThreadId.make("refund") },
      now: NOW,
    });
  const none = { key: null, index: 0 };

  it("shows exactly one of three pending decisions, the oldest first", () => {
    const pins = pinsOf(items(3));
    expect(pins).toHaveLength(3);
    const page = zenPinPage(pins, none)!;
    expect([page.item.text, page.index, page.total]).toEqual(["Question 1", 0, 3]);
  });

  it("shows the picked card and keeps it when a new one arrives before it", () => {
    const made = items(3);
    const three = pinsOf(made);
    const picked = { key: three[1]!.key, index: 1 };
    expect(zenPinPage(three, picked)!.item.text).toBe("Question 2");
    const older = info("refund", {
      kind: "decide",
      options: ["a", "b"],
      text: "Older",
      createdAt: at("09:00"),
    });
    const four = pinsOf([older, ...made]);
    const page = zenPinPage(four, picked)!;
    expect([page.item.text, page.index, page.total]).toEqual(["Question 2", 2, 4]);
  });

  it("answering the shown card shows the next one, and the last one when it was the last", () => {
    const [first, second, third] = items(3);
    const picked = { key: pinsOf([first!])[0]!.key, index: 0 };
    const afterFirst = pinsOf([{ ...first!, state: "done" }, second!, third!]);
    expect(zenPinPage(afterFirst, picked)!.item.text).toBe("Question 2");
    const lastPicked = { key: pinsOf([third!])[0]!.key, index: 2 };
    const afterLast = pinsOf([first!, second!, { ...third!, state: "done" }]);
    expect(zenPinPage(afterLast, lastPicked)!.item.text).toBe("Question 2");
    expect(zenPinPage([], lastPicked)).toBeNull();
  });

  it("steps one card either way and stops at the ends", () => {
    const pins = pinsOf(items(3));
    const first = zenPinPage(pins, none)!;
    expect(zenPinStep(pins, first, -1)).toBeNull();
    expect(zenPinStep(pins, first, 1)!.text).toBe("Question 2");
    const last = zenPinPage(pins, { key: pins[2]!.key, index: 2 })!;
    expect(zenPinStep(pins, last, 1)).toBeNull();
    expect(zenPinStep(pins, last, -1)!.text).toBe("Question 2");
  });
});

describe("createZenOverviewDeriver", () => {
  // 200 sessions, each with a result, as one overview holds them.
  const bigWorld = () => {
    const threads = Array.from({ length: 200 }, (_, index) =>
      thread(`s${index}`, { updatedAt: at("10:00") }),
    );
    const infoItems = threads.map((entry) =>
      info(entry.id, {
        kind: "result",
        text: `Result of ${entry.id}`,
        zenContext: "Requested outcome",
        state: "seen",
      }),
    );
    return {
      threads,
      infoItems,
      openItems: [] as Array<ZenOpenItem>,
      turnEnds: [],
      now: NOW,
      shown: null as ReadonlyArray<EnvironmentId> | null,
    };
  };
  const rowsOf = (overview: ZenOverview) => overview.sections.flatMap((section) => section.rows);

  it("derives once per change of its inputs and keeps every unchanged row the same object", () => {
    const derive = createZenOverviewDeriver();
    const world = bigWorld();
    const first = derive(world);
    expect(rowsOf(first)).toHaveLength(200);
    expect(derive({ ...world })).toBe(first);
    // One session's event: only its row is a new object, so only it re-renders.
    const threads = world.threads.map((entry, index) =>
      index === 7 ? { ...entry, updatedAt: at("14:00") } : entry,
    );
    const next = derive({ ...world, threads });
    const before = new Set(rowsOf(first));
    const rerendered = rowsOf(next).filter((row) => !before.has(row));
    expect(rerendered.map((row) => row.thread.threadId)).toEqual(["s7"]);
  });
});

describe("the overview under a host filter", () => {
  const other = EnvironmentId.make("environment-2");
  const twoHosts = () => {
    const world = mockWorld();
    return {
      threads: [
        ...world.threads,
        thread("away", { environmentId: other }),
        thread("away-ask", { environmentId: other, hasPendingApprovals: true }),
      ],
      infoItems: [
        ...world.infoItems,
        info("away", {
          environmentId: other,
          zenContext: "What happened?",
          kind: "result",
          text: "Away result.",
        }),
        info(null, {
          environmentId: other,
          kind: "failure",
          key: "limit:claude",
          source: "t3",
          text: "Claude",
          eta: at("18:00"),
          etaKind: "known",
        }),
      ],
      openItems: [...world.openItems, owed("away", { environmentId: other })],
      turnEnds: [],
      now: NOW,
    };
  };
  const hostsOf = (overview: ZenOverview) => [
    ...new Set(
      overview.sections.flatMap((section) => section.rows.map((row) => row.thread.environmentId)),
    ),
  ];

  it("shows every host when nothing is hidden, and only the shown hosts otherwise", () => {
    const derive = createZenOverviewDeriver();
    const world = twoHosts();
    const all = derive({ ...world, shown: null });
    expect(hostsOf(all).toSorted()).toEqual([env, other]);
    expect(all.limits.map((limit) => limit.environmentId).toSorted()).toEqual([env, other]);

    const narrowed = derive({ ...world, shown: [other] });
    expect(hostsOf(narrowed)).toEqual([other]);
    expect(narrowed.limits.map((limit) => limit.environmentId)).toEqual([other]);
    // Start counts what needs you and new results on the shown host only.
    expect(narrowed.start).toBe(2);

    expect(hostsOf(derive({ ...world, shown: [] }))).toEqual([]);
  });

  it("keeps the narrowed overview as the same object until the data or the shown hosts change", () => {
    const derive = createZenOverviewDeriver();
    const world = twoHosts();
    const first = derive({ ...world, shown: [other] });
    // A client rebuilds the shown list each render; the same hosts are the same overview.
    expect(derive({ ...world, shown: [other] })).toBe(first);
    expect(derive({ ...world, shown: [env] })).not.toBe(first);
  });
});

describe("zenUnknownHosts", () => {
  const host = (id: string, connectionState: HostFilterOption["connectionState"]) => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    connectionState,
    isPinned: false,
  });
  const options = [
    host("laptop", "connected"),
    host("server", "offline"),
    host("nas", "reconnecting"),
  ];

  it("lists shown hosts whose items have not loaded and shown hosts it cannot reach", () => {
    expect(
      zenUnknownHosts({ notLoaded: [EnvironmentId.make("laptop")], options, shown: null }),
    ).toEqual(["laptop", "server", "nas"]);
  });

  it("leaves out hosts the filter hides", () => {
    expect(
      zenUnknownHosts({
        notLoaded: [EnvironmentId.make("laptop")],
        options,
        shown: [EnvironmentId.make("laptop"), EnvironmentId.make("nas")],
      }),
    ).toEqual(["laptop", "nas"]);
  });
});

describe("stabilizeZenOverview", () => {
  it("keeps an unchanged overview as the same object and replaces a changed row", () => {
    const world = mockWorld();
    const first = derive(world);
    expect(stabilizeZenOverview(first, derive(world))).toBe(first);
    world.infoItems[0] = { ...world.infoItems[0]!, eta: at("15:00") };
    const moved = stabilizeZenOverview(first, derive(world));
    const refund = moved.sections
      .flatMap((section) => section.rows)
      .find((row) => row.thread.threadId === "refund");
    expect(refund?.top?.eta).toBe(at("15:00"));
  });
});

it("keeps decisions on one session separate and resumes the deferred one by identity", () => {
  const overview = deriveZenOverview({
    threads: [thread("Sink cabinet")],
    openItems: [],
    turnEnds: [],
    now: NOW,
    infoItems: ["Machine removal", "Lid guide length"].map((text) =>
      info("Sink cabinet", { kind: "decide", text, options: ["Rear", "Front"] }),
    ),
  });
  const topics = zenTopics(overview.sections);
  expect(topics.map((row) => row.top?.text)).toEqual(["Machine removal", "Lid guide length"]);
  const first = topics[0]!;
  const later = zenMove(topics, { key: first.key, later: [] }, "later");
  expect(zenNarration(first)).toEqual(["Machine removal", "Rear", "Front"]);
  expect(
    zenTopicSections(topics, later, null).map((section) => [section.id, section.rows.length]),
  ).toEqual([
    ["need", 1],
    ["later", 1],
  ]);
  expect(zenFocus(topics, later)?.key).toBe(topics[1]!.key);
  expect(zenMove(topics, later, "undo")).toEqual({ key: first.key, later: [] });
  expect(zenMove(topics, later, "next").later).toEqual([first.key]);
});

it("keeps a native edit made before storage responds and retains the other draft", async () => {
  const initial = Promise.withResolvers<string>();
  const written = Promise.withResolvers<string>();
  const store = createZenReadingStore(
    () => initial.promise,
    async (text) => written.resolve(text),
  );
  const pinned = { environmentId: env, projectId: ProjectId.make("pinned") };
  store.setAgendaScope(pinned);
  store.setAgendaHost(env);
  store.choose("machine", "Rear");
  initial.resolve(
    JSON.stringify({
      cursor: { key: "machine", later: ["guide"] },
      choices: { machine: "Front", guide: "Measure" },
    }),
  );
  expect(JSON.parse(await written.promise)).toEqual({
    cursor: { key: "machine", later: ["guide"] },
    choices: { machine: "Rear", guide: "Measure" },
    agendaScope: pinned,
    agendaHost: env,
  });
});

it("keeps the original request across sessions and reviews only server answers", () => {
  const request = owed("source", { text: "320 mm above floor. Distance unknown." });
  const decision = info("reader", {
    about: request.itemId,
    kind: "decide",
    text: "Within 300 mm?",
    options: ["Measure", "Later"],
  });
  const overview = deriveZenOverview({
    threads: [thread("reader"), thread("source"), thread("quiet")],
    openItems: [
      request,
      { ...request, environmentId: EnvironmentId.make("elsewhere"), text: "Wrong host" },
    ],
    turnEnds: [],
    now: NOW,
    infoItems: [
      decision,
      info("reader", {
        ...decision,
        itemId: "info:old" as InfoItemId,
        state: "done",
        answer: "Measure",
      }),
      info("reader", { kind: "decide", state: "done", text: "Dismissed" }),
    ],
  });
  const topics = zenTopics(overview.sections, { history: true });
  const active = topics[0]!;
  expect(zenActionCount(overview.sections, new Set())).toBe(1);
  expect(zenActionCount(overview.sections, new Set([active.key]))).toBe(0);
  expect(zenNarration(active)).toEqual([request.text, decision.text, "Measure", "Later"]);
  expect(zenContext(active)).toEqual([
    { key: "info:environment-1:info:old", text: decision.text, answer: "Measure" },
  ]);
  const transcript = zenTranscript(active);
  expect(transcript.markdown.slice(transcript.responseAt)).toBe(
    "Within 300 mm?\n\nMeasure\n\nLater",
  );
  const history = zenTopicSections(topics, { key: null, later: [] }, null).find(
    (section) => section.id === "history",
  );
  expect(history?.rows).toHaveLength(1);
  const review = history!.rows[0]!;
  expect(review.top?.open).toBe(false);
  expect(zenNarration(review)).toEqual([request.text, decision.text, "Measure"]);
  expect(zenFocus(topics, { key: review.key, later: [] })).toBe(review);
  expect(zenMove(topics, { key: review.key, later: [] }, "next").key).toBe(review.key);
});

it("omits 173 routine reports and keeps a consequential result without a tracking link", () => {
  const request = owed("work");
  const reports = Array.from({ length: 173 }, () => info("work", { text: "Tests passed" }));
  const topics = (items: ClientInfoItem[]) =>
    zenTopics(
      deriveZenOverview({
        threads: [thread("work")],
        infoItems: items,
        openItems: [request],
        turnEnds: [],
        now: NOW,
      }).sections,
    );
  const background = topics(reports);
  const cursor = { key: null, later: [] };
  expect(zenFocus(background, cursor)).toBeNull();
  expect(background).toEqual([]);
  expect(topics([info("work", { kind: "status", text: "Building" })])).toEqual([]);
  expect(background.filter((row) => row.section === "res")).toHaveLength(0);
  expect(background.flatMap((row) => row.items).some((item) => item.type === "result")).toBe(false);
  const routine = info("work", { about: request.itemId, text: "All 53 tests passed." });
  const answer = info("work", {
    zenContext: "What did the backup contain?",
    text: "All 2511 originals are present.",
    createdAt: at("11:00"),
  });
  const receipt = info("work", { zenContext: "Order the drive", text: "Order confirmed." });
  const mixed = topics([...reports, routine, answer]);
  expect(zenFocus(mixed, cursor)?.top?.sourceText).toBe(answer.zenContext);
  expect(zenFocus(topics([routine, receipt]), cursor)?.top?.text).toBe(receipt.text);
  expect(zenFocus(topics([...reports, { ...answer, state: "seen" }]), cursor)).toBeNull();
  expect(zenFocus(topics([info("work", { kind: "failure" })]), cursor)).toBeNull();
  expect(zenFocus(topics([answer, info("work", { kind: "decide" })]), cursor)?.top?.type).toBe(
    "decide",
  );
});

it("Agenda identifies unavailable connections independently when their host labels match", () => {
  const registry = AtomRegistry.make();
  const environments = ["one", "two"].map((id) => ({
    environmentId: EnvironmentId.make(id),
    environmentLabel: "same",
    isEnabled: true,
    connectionState: "offline" as const,
  }));
  const atom = createAgendaAtom(
    Atom.make(environments),
    {
      agendaLive: () => {
        throw new Error("offline");
      },
    },
    { sessionStateAtom: () => Atom.make(AsyncResult.initial()) },
  );
  expect(registry.get(atom).unavailable.map((source) => source.environmentId)).toEqual([
    "one",
    "two",
  ]);
  registry.dispose();
});

it("Agenda excludes connected hosts while agendaLive is still in its initial loading state", () => {
  const registry = AtomRegistry.make();
  const loading = EnvironmentId.make("loading");
  const failed = EnvironmentId.make("failed");
  const offline = EnvironmentId.make("offline");
  const atom = createAgendaAtom(
    Atom.make([
      {
        environmentId: loading,
        environmentLabel: "host-loading",
        isEnabled: true,
        connectionState: "connected" as const,
      },
      {
        environmentId: failed,
        environmentLabel: "host-failed",
        isEnabled: true,
        connectionState: "connected" as const,
      },
      {
        environmentId: offline,
        environmentLabel: "host-offline",
        isEnabled: true,
        connectionState: "offline" as const,
      },
    ]),
    {
      agendaLive: ({ environmentId }) =>
        Atom.make(
          environmentId === failed
            ? AsyncResult.fail(new Error("boom") as never)
            : AsyncResult.initial(),
        ),
    },
    { sessionStateAtom: () => Atom.make(AsyncResult.initial()) },
  );
  const state = registry.get(atom);
  expect(state.unavailable.map((source) => source.environmentId)).toEqual([failed, offline]);
  expect(state.hosts.has(loading)).toBe(false);
  registry.dispose();
});

it("agendaUnavailableHost deduplicates host labels, filters by scope, and joins distinct hosts", () => {
  const one = EnvironmentId.make("one");
  const two = EnvironmentId.make("two");
  const three = EnvironmentId.make("three");
  const entries = [
    { environmentId: one, host: "host-a" },
    { environmentId: two, host: "host-a" },
    { environmentId: three, host: "host-b" },
  ];
  expect(agendaUnavailableHost(entries, "all", null)).toBe("host-a, host-b");
  expect(agendaUnavailableHost(entries.slice(0, 2), "all", null)).toBe("host-a");
  expect(agendaUnavailableHost(entries, "project", three)).toBe("host-b");
  expect(agendaUnavailableHost(entries, "chat", EnvironmentId.make("other"))).toBeNull();
  expect(agendaUnavailableHost([], "all", null)).toBeNull();
});

it("agendaEmptyState reads only the environments the scope covers", () => {
  const here = EnvironmentId.make("here");
  const away = EnvironmentId.make("away");
  const data = {
    hosts: new Map([[here, "here"]]),
    unavailable: [{ environmentId: away }],
    loading: [] as EnvironmentId[],
  };
  expect(agendaEmptyState(data, "thread", here)).toBe("nothing");
  expect(agendaEmptyState(data, "project", here)).toBe("nothing");
  expect(agendaEmptyState(data, "all", here)).toBe("unavailable");
  expect(agendaEmptyState({ ...data, unavailable: [], loading: [here] }, "thread", here)).toBe(
    "loading",
  );
  expect(agendaEmptyState({ ...data, unavailable: [], loading: [away] }, "thread", here)).toBe(
    "nothing",
  );
  expect(agendaEmptyState({ hosts: new Map(), unavailable: [], loading: [] }, "all", null)).toBe(
    "unavailable",
  );
});

it("keeps live suggestion windows across native stack transitions and isolates equal peer refs", async () => {
  const second = EnvironmentId.make("second");
  const feeds = [env, second].map((environmentId) => ({
    title: "Fixture",
    scope: { environmentId, projectId: null, threadId: null },
  }));
  const events = new Map<EnvironmentId, (value: number | null) => void>();
  const reads: AgendaCandidateRead[] = [];
  const writes: AgendaCandidateDecision[] = [];
  let version = 0;
  const ref = {
    environmentId: env,
    threadId: ThreadId.make("thread"),
    projectId: ProjectId.make("project"),
    sequence: 101,
    start: 0,
    messageId: MessageId.make("same"),
    extractorVersion: 1,
  };
  const target = OpenItemId.make("target");
  const session = createCandidateSession({
    watch(scope, next) {
      events.set(scope.environmentId, next);
      next(0);
      return () => events.delete(scope.environmentId);
    },
    async read(input) {
      reads.push(input);
      const { environmentId } = input.scope;
      const current = { ...ref, environmentId, sequence: input.after ? 100 : 101 };
      return {
        items: [
          {
            ref: current,
            at: "2026-01-01T00:00:00.000Z",
            threadTitle: "Fixture",
            kind: "request",
            state: version === 1 ? "attached" : "pending",
            version,
            target: null,
          },
        ],
        next: input.ref || input.after ? null : { ...current, window: input.scope },
        source: input.ref && !input.metadataOnly ? environmentId : null,
        targets: input.ref ? [{ itemId: target, text: "Target" }] : [],
        targetNext: null,
        linkedText: null,
      };
    },
    async decide(input) {
      writes.push(input);
      events.get(env)?.(++version);
      return true;
    },
  });
  const available = new Map([
    [env, "Fixture"],
    [second, "Fixture"],
  ]);
  session.sync(feeds, available);
  await session.settled();
  expect(events.size).toBe(2);
  expect(reads).toHaveLength(2);
  expect(reads.every((r) => !r.ref)).toBe(true);
  await session.more(env);
  expect(session.snapshot().pages.get(env)?.items).toHaveLength(2);
  await session.open(ref);
  expect(reads.at(-1)?.scope).toEqual({
    environmentId: env,
    projectId: ref.projectId,
    threadId: ref.threadId,
  });
  expect(session.snapshot().detail?.source).toBe(env);
  const render = (write: boolean) =>
    suggestionControls(
      mSource,
      session,
      session.snapshot(),
      feeds,
      available,
      new Map(),
      true,
      write,
      () => {
        throw new Error("unexpected navigation");
      },
      () => "now",
    );
  expect(render(false).some((c) => c.press)).toBe(false);
  expect(render(true).map((c) => c.key)).toEqual([
    "kind",
    "source",
    "create",
    "dismiss",
    "targets",
    "target:" + target,
  ]);
  render(true).at(-1)?.press?.();
  expect(render(true).at(-1)?.title).toBe("Link request");
  session.sync(feeds, new Map([[env, "Fixture"]]));
  events.get(env)?.(0);
  await session.settled();
  expect(events.size).toBe(1);
  expect(session.snapshot().target).toBe(target);
  expect(reads).toHaveLength(4);
  await Promise.all([session.apply("attach"), session.apply("attach")]);
  await session.settled();
  expect(writes).toEqual([{ ref, target, version: 0, action: "attach" }]);
  expect(session.snapshot().detail?.items[0]?.state).toBe("attached");
  expect(render(true).at(-1)?.key).toBe("undo");
  expect(reads.filter((r) => r.after)).toHaveLength(2);
  expect(reads.filter((r) => r.scope.environmentId === second)).toHaveLength(1);
  expect(reads.filter((r) => r.ref && !r.metadataOnly)).toHaveLength(1);
  const count = reads.length;
  session.close();
  session.sync(feeds, new Map([[env, "Fixture"]]));
  await session.settled();
  expect(reads).toHaveLength(count);
  expect(session.snapshot().pages.get(env)?.items).toHaveLength(2);
  const late = session.open(ref);
  session.sync(feeds, new Map());
  await late;
  expect(session.snapshot().detail).toBeNull();
  expect(events.size).toBe(0);
  session.dispose();
});
