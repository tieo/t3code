import {
  type AgendaCandidateRead,
  type AgendaCandidateDecision,
  MessageId,
  EnvironmentId,
  type InfoItemId,
  OpenItemId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  createAgendaAtom,
  createCandidateSession,
  suggestionControls,
  agendaDetail,
  agendaBrief,
  agendaPreview,
  readOptionLabel,
  agendaSecret,
  agendaVisualIndex,
  agendaVisualMissing,
  agendaList,
  agendaAnswer,
  agendaSubmission,
  agendaSubmitAction,
  reviewQueue,
  reviewStep,
  agendaView,
  filterAgenda,
  agendaProjectOptions,
  agendaHosts,
  agendaCandidateScopes,
  type AgendaRow,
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
      shown: [] as Array<EnvironmentId>,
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
    const all = derive({ ...world, shown: [] });
    expect(hostsOf(all).toSorted()).toEqual([env, other]);
    expect(all.limits.map((limit) => limit.environmentId).toSorted()).toEqual([env, other]);

    const narrowed = derive({ ...world, shown: [other] });
    expect(hostsOf(narrowed)).toEqual([other]);
    expect(narrowed.limits.map((limit) => limit.environmentId)).toEqual([other]);
    // Start counts what needs you and new results on the shown host only.
    expect(narrowed.start).toBe(2);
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
      zenUnknownHosts({ notLoaded: [EnvironmentId.make("laptop")], options, shown: [] }),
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

it("Agenda keeps an unlinked choice and filters by environment plus source, even for repeated IDs", () => {
  const a = thread("same"),
    b = thread("sibling"),
    c = thread("same", { environmentId: EnvironmentId.make("other") });
  const rows = [a, b, c].map((shell): AgendaRow => ({
    key: JSON.stringify([shell.environmentId, shell.id]),
    id: shell.id,
    environmentId: shell.environmentId,
    host: "Fixture",
    available: true,
    kind: "decide",
    at: NOW,
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    text: "Study build or plan?",
    options: null,
    url: null,
    step: null,
    requestState: null,
    deliveryFailures: null,
    jobState: null,
    exitCode: null,
    visuals: [],
    sourceRevision: null,
    progressAt: null,
    waitUntil: null,
    requestId: null,
    requestThreadId: null,
    messageId: null,
    original: null,
    progress: null,
    context: null,
    waitingFor: null,
  }));
  const current = { environmentId: env, threadId: a.id };
  const view = (scope: "all" | "project" | "thread") => agendaView(rows, scope, current, [a, b]);
  expect(view("all").visible).toEqual(rows);
  expect(filterAgenda(rows, c.environmentId, "  pLaN ")).toEqual([rows[2]]);
  expect(filterAgenda(rows, env, "missing")).toEqual([]);
  const projects = agendaProjectOptions(
    [a, c].map((t) => ({ environmentId: t.environmentId, id: t.projectId, title: "Shared" })),
    [a, c].map((t) => ({
      environmentId: t.environmentId,
      environmentLabel: "Fixture",
      isEnabled: true,
    })),
  );
  const hosts = agendaHosts(
    [a, c].map((t) => ({
      environmentId: t.environmentId,
      environmentLabel: "Fixture",
      isEnabled: true,
    })),
  );
  expect(agendaCandidateScopes(hosts, "all", null, null).map((f) => f.scope)).toEqual(
    [a, c].map((t) => ({ environmentId: t.environmentId, projectId: null, threadId: null })),
  );
  expect(agendaCandidateScopes(hosts, "thread", a, null).map((f) => f.scope)).toEqual([
    { environmentId: env, threadId: a.id, projectId: a.projectId },
  ]);
  expect(agendaCandidateScopes(hosts, "project", a, c.environmentId)).toEqual([]);
  expect(agendaCandidateScopes(hosts, "project", null, null)).toEqual([]);
  expect(agendaCandidateScopes(hosts, projects[1]!.scope, a, null)).toEqual([
    { title: hosts[1]!.title, scope: { ...projects[1]!.scope, threadId: null } },
  ]);
  expect(projects[0]!.id).not.toBe(projects[1]!.id);
  expect(projects[0]!.title).not.toBe(projects[1]!.title);
  expect(agendaView(rows, projects[1]!.scope, null, [a, b, c]).visible).toEqual([rows[2]]);
  expect(view("project").visible).toEqual(rows.slice(0, 2));
  expect(view("thread").visible).toEqual(rows.slice(0, 1));
  expect(
    agendaView(rows, { environmentId: c.environmentId, projectId: c.projectId }, current, [a, b, c])
      .visible,
  ).toEqual([rows[2]]);
  expect(view("all").source(rows[2]!)).toBeNull();
  expect(view("all").source({ ...rows[0]!, available: false })).toBeNull();
  expect(view("thread").visible[0]).toBe(rows[0]);
  const transferred = { ...rows[0]!, requestThreadId: b.id };
  expect(view("thread").source(transferred, true)).toBeNull();
  expect(view("project").source(transferred, true)).toBe(b);
  expect(view("all").source({ ...transferred, requestThreadId: a.id }, true)).toBe(a);
  const decision = { ...rows[0]!, options: ["A", "B"] };
  expect(
    agendaSubmission({ ...decision, kind: "failure", deliveryFailures: 5 }, "B", "a later draft"),
  ).toEqual({
    itemId: decision.id,
    retryDelivery: true,
  });
  expect(
    agendaSubmission({ ...decision, kind: "status", deliveryFailures: 0 }, "A", "other"),
  ).toBeNull();
  expect(
    agendaSubmission(
      { ...decision, kind: "failure", deliveryFailures: 1, available: false },
      "A",
      "",
    ),
  ).toBeNull();
  const brief = agendaBrief({
    ...decision,
    text: "Build complete. Which [view](https://example.org/a?b=c) opens first? Keep both.",
    progress: "Deployment completed on the test host.",
    waitingFor: null,
  });
  expect(brief.heading).toBe("Which view opens first?");
  expect(brief.summary).toBe("Build complete.\nKeep both.");
  expect(brief.links).toEqual([{ href: "https://example.org/a?b=c", label: "view" }]);
  for (const text of [
    "First? Second?",
    "Build complete. Choose either session.",
    "Use a = b ? c : d",
  ]) {
    expect(agendaBrief({ ...decision, text }).heading).toBe(text);
  }
  const isolated = {
    ...decision,
    text: "Which view?",
    context: null,
    progress: "Deployment completed",
    waitingFor: null,
  };
  expect(
    agendaPreview(isolated, agendaBrief(isolated), agendaDetail(isolated, Date.parse(NOW))),
  ).toBeUndefined();
  expect(agendaDetail(isolated, Date.parse(NOW)).changes).toContain("Deployment completed");
  const offered = "Trial (Recommended, 70 %)";
  expect(readOptionLabel(offered)).toEqual({ label: "Trial", recommended: true, certainty: 70 });
  expect(agendaAnswer({ ...decision, options: [offered] }, offered, "note")).toEqual({
    itemId: decision.id,
    option: offered,
    note: "note",
  });
  const visual = {
    ...decision,
    visuals: ["B", "A"].map((title) => ({ title, attachmentId: title, height: 300 })),
  };
  const legacy = {
    ...decision,
    options: [offered, "Other"],
    text: "Choose a view. Compare density.\n[Trial](file:///a.html)\n[Other](file:///b.html)",
    visuals: [],
  };
  expect(agendaBrief(legacy)).toEqual({
    heading: "Choose a view.",
    summary: "Compare density.",
    links: [],
  });
  expect(agendaVisualMissing(legacy, "Other")).toBe(true);
  expect(agendaVisualIndex({ ...visual, visuals: visual.visuals.slice(0, 1) }, "A")).toBe(-1);
  const request = { ...isolated, kind: "request" as const };
  expect(
    agendaPreview(request, agendaBrief(request), agendaDetail(request, Date.parse(NOW))),
  ).toBeUndefined();
  expect(agendaList([visual, legacy, request], [0]).rows).toEqual([visual, request]);
  expect(agendaVisualIndex(visual)).toBe(1);
  expect(agendaVisualIndex(visual, "B")).toBe(0);
  expect(agendaVisualIndex(visual, "unrelated")).toBe(-1);
  expect(agendaVisualIndex({ ...visual, available: false })).toBe(-1);
  expect(agendaAnswer(decision, "A", "  first ")).toEqual({
    itemId: decision.id,
    option: "A",
    note: "  first ",
  });
  expect(agendaAnswer(decision, undefined, "  first ")).toEqual({
    itemId: decision.id,
    reply: "  first ",
  });
  const multiline = "  First line\nSecond line  ".padEnd(4000);
  expect(agendaAnswer(decision, undefined, multiline)?.reply).toBe(multiline);
  expect(agendaAnswer(decision, "A", multiline)?.note).toBe(multiline);
  expect(agendaAnswer(decision, "A", multiline + "x")).toBeNull();
  expect(agendaAnswer(decision, undefined, " ")).toBeNull();
  expect(agendaAnswer(decision, "C", "")).toBeNull();
  expect(agendaAnswer({ ...decision, requestState: "closed" }, "A", "")).toBeNull();
  expect(
    reviewQueue([decision, rows[1]!, { ...rows[2]!, available: false }], rows[1]!.key),
  ).toEqual([rows[1]!.key, decision.key]);
  const receipt = { ...rows[2]!, kind: "result" as const };
  const keys = reviewQueue([decision, rows[1]!, receipt], decision.key);
  expect(keys).toEqual([decision.key, rows[1]!.key, receipt.key]);
  const remaining = [decision, { ...rows[1]!, available: false }, receipt];
  expect(reviewStep(remaining, keys, 0, 1)).toBe(2);
  expect(reviewStep(remaining, keys, 2, -1)).toBe(0);
  expect(reviewStep([receipt], keys, 2, -1)).toBeNull();
  expect(reviewStep(remaining, keys, 2, 1)).toBeNull();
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

it("Agenda keeps runtime gates separate from ordinary replies and rejects unverified hosts", () => {
  const shell = thread("runtime", {
    hasPendingUserInput: true,
    ...request("user_input", at("09:10"), {
      prompt: "Continue?",
      userOnly: true,
      inlineAnswer: { kind: "pick", live: true, questionId: "wrong", options: [] },
    }),
  });
  const approval = thread("second", {
    hasPendingApprovals: true,
    ...request("command", at("09:11"), {
      prompt: "Allow?",
      inlineAnswer: { kind: "approval", live: true },
    }),
  });
  const shells = [shell, approval, thread("missing", { hasPendingUserInput: true })];
  const hosts = new Map([[env, "local"]]);
  const all = agendaView([], "all", null, shells, hosts).visible;
  expect(all.map((r) => r.kind)).toEqual(["approval", "secret"]);
  expect(all[1]?.runtime?.inlineAnswer).toBeUndefined();
  const task = {
    kind: "command" as const,
    taskId: "auth",
    description: "Finish sign-in",
    needsUserAction: true as const,
    needsUserActionAt: NOW,
  };
  const marked = {
    ...shell,
    pendingBackgroundTasks: [task, { kind: "monitor" as const, taskId: "quiet" }],
  };
  const actions = agendaView([], "all", null, [marked], hosts).visible;
  expect(actions.map((row) => row.kind)).toEqual(["act", "secret"]);
  expect(actions[0]?.text).toBe("Finish sign-in");
  expect(actions[0]?.runtime?.requestId).toBeUndefined();
  expect(agendaSubmission(actions[0]!, undefined, "yes")).toBeNull();
  expect(agendaView([], "all", null, [{ ...marked, archivedAt: NOW }], hosts).visible).toEqual([]);
  expect(
    agendaView([], "all", null, [{ ...marked, pendingBackgroundTasks: [] }], hosts).visible,
  ).toHaveLength(1);
  const retained = info(shell.id, { kind: "secret", text: "Continue?", source: "t3" });
  const status = info(shell.id, {
    kind: "status",
    text: "Continue?",
    eta: at("15:12"),
    etaKind: "estimate",
  });
  const zen = derive({ threads: shells, infoItems: [retained, status], openItems: [] });
  const zenItems = zen.sections.flatMap((section) => section.rows.flatMap((row) => row.items));
  const unverified = zenItems.filter((item) => !item.requestId && !item.infoItem);
  expect(unverified.map((item) => item.type)).toEqual(["question"]);
  const { runtime, ...base } = all[1]!;
  expect(runtime?.type).toBe("secret");
  const cards = [retained, status].map((card): AgendaRow => ({
    ...base,
    kind: card.kind,
    id: card.itemId,
    key: JSON.stringify([env, card.itemId]),
    cardState: card.state,
    eta: card.eta,
    etaKind: card.etaKind,
  }));
  const visible = agendaView(cards, "all", null, shells, hosts).visible;
  expect(visible.map((row) => row.id).sort()).toEqual(
    zenItems.flatMap((item) => item.requestId ?? item.infoItem?.itemId ?? []).sort(),
  );
  expect(new Set(visible.map((row) => row.key)).size).toBe(4);
  expect(agendaSecret(all[1]!)).toBeNull();
  expect(agendaSecret(cards[0]!)).toEqual({ environmentId: env, itemId: retained.itemId });
  expect(agendaSecret({ ...cards[0]!, available: false })).toBeNull();
  const detail = agendaDetail(cards[1]!, Date.parse(NOW), "en");
  expect(
    agendaDetail(
      {
        ...cards[1]!,
        text: "Build ready",
        waitingFor: " Build ready ",
        progress: "Verify package",
      },
      Date.parse(NOW),
    ).secondary,
  ).toBe("Verify package");
  expect(
    agendaDetail(
      {
        ...cards[1]!,
        text: "Build ready",
        waitingFor: " Build ready ",
        progress: null,
        context: "Build ready",
      },
      Date.parse(NOW),
    ).secondary,
  ).toBeUndefined();
  expect(detail.eta).toMatch(/^~/);
  expect(detail).not.toHaveProperty("tick");
  expect(agendaDetail({ ...cards[1]!, cardState: "done" }, Date.parse(NOW), "en")).toEqual(detail);
  for (const kind of ["result", "failure"] as const) {
    expect(agendaSubmitAction({ ...cards[1]!, kind })).toBeNull();
    expect(agendaSubmitAction({ ...cards[1]!, kind, threadId: null })).toBe("done");
  }
  expect(agendaSubmitAction({ ...cards[1]!, kind: "act", step: null })).toBe("done");
  expect(agendaSubmitAction({ ...cards[1]!, kind: "act", step: "phone" })).toBeNull();
  expect(all.map((row) => agendaSubmission(row, undefined, "ok"))).toEqual([null, null]);
  expect(agendaView([], "all", null, shells, new Map()).visible).toEqual([]);
  expect(
    agendaView([], "thread", { environmentId: env, threadId: shell.id }, shells, hosts).visible,
  ).toEqual([all[1]]);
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
      mFallback,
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
