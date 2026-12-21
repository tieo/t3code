import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import type { AgendaRow } from "./agenda.ts";
import { agendaRowSource, agendaScopeStatus, createAgendaAtom } from "./agenda.ts";
import {
  agendaThreadStates,
  agendaEffectiveScope,
  agendaInitialScope,
  agendaListV3,
  agendaProjectOptions,
  agendaReviewQueueV3,
  agendaScopeCounts,
  agendaScopeRows,
  agendaScopeSegments,
  lastQuestionSentence,
  type AgendaRowV3,
} from "./agendaV3.ts";

const env = EnvironmentId.make("env-1");
const other = EnvironmentId.make("env-2");
const proj = ProjectId.make("project-a");
const projB = ProjectId.make("project-b");
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - hours * 3_600_000));
const quote = (thread = "t-1", message = "m-1") => ({
  threadId: ThreadId.make(thread),
  messageId: MessageId.make(message),
  start: 0,
  end: 4,
});

let counter = 0;
function row(patch: Partial<AgendaRowV3> & Pick<AgendaRowV3, "kind">): AgendaRowV3 {
  const id = patch.id ?? `item-${++counter}`;
  const environmentId = patch.environmentId ?? env;
  const base: AgendaRow = {
    id,
    key: JSON.stringify([environmentId, id]),
    environmentId,
    host: "host",
    available: true,
    at: at(1),
    text: "Do the thing?",
    threadId: ThreadId.make("t-1"),
    projectId: proj,
    title: "Session",
    options: null,
    url: null,
    step: null,
    visuals: [],
    jobState: null,
    exitCode: null,
    deliveryFailures: null,
    requestState: null,
    progressAt: null,
    waitUntil: null,
    sourceRevision: null,
    original: null,
    requestId: null,
    requestThreadId: null,
    messageId: null,
    context: null,
    progress: null,
    waitingFor: null,
    ...patch,
  };
  return base as AgendaRowV3;
}
const shells = [
  { environmentId: env, id: ThreadId.make("t-1"), projectId: proj },
  { environmentId: env, id: ThreadId.make("t-2"), projectId: proj },
  { environmentId: env, id: ThreadId.make("t-3"), projectId: projB },
  { environmentId: other, id: ThreadId.make("t-1"), projectId: proj },
];
const current = { environmentId: env, threadId: ThreadId.make("t-1") };
const list = (
  rows: readonly AgendaRowV3[],
  extra: Partial<Parameters<typeof agendaListV3>[0]> = {},
) => agendaListV3({ rows, scope: "all", current, shells, now: NOW, ...extra });
const sec = (view: ReturnType<typeof agendaListV3>, id: string) =>
  view.sections.find((s) => s.id === id)!;
const flat = (view: ReturnType<typeof agendaListV3>) =>
  view.sections.flatMap((section) => section.rows.map((r) => r.key));

describe("scope", () => {
  it("disables This chat without an open chat and falls back to All projects", () => {
    expect(agendaScopeSegments(null)).toEqual([
      { scope: "chat", disabled: true },
      { scope: "project", disabled: true },
      { scope: "all", disabled: false },
    ]);
    expect(agendaScopeSegments(current).every((s) => !s.disabled)).toBe(true);
    expect(agendaEffectiveScope("chat", null)).toBe("all");
    expect(agendaEffectiveScope("project", null)).toBe("all");
    expect(agendaEffectiveScope("chat", current)).toBe("chat");
    expect(agendaInitialScope(current)).toBe("project");
    expect(agendaInitialScope(null)).toBe("all");
  });

  it("keeps only the open chat in This chat, matching the environment too", () => {
    const mine = row({ kind: "decide", threadId: ThreadId.make("t-1") });
    const sibling = row({ kind: "decide", threadId: ThreadId.make("t-2") });
    const sameIdElsewhere = row({
      kind: "decide",
      environmentId: other,
      threadId: ThreadId.make("t-1"),
    });
    const outside = row({ kind: "decide", threadId: ThreadId.make("t-3"), projectId: projB });
    const rows = [mine, sibling, sameIdElsewhere, outside];
    expect(agendaScopeRows(rows, "chat", current, shells)).toEqual([mine]);
    expect(agendaScopeRows(rows, "project", current, shells)).toEqual([mine, sibling]);
    expect(agendaScopeRows(rows, "all", current, shells)).toEqual(rows);
    expect(agendaScopeRows(rows, "chat", null, shells)).toEqual([]);
    expect(agendaScopeCounts(rows, current, shells)).toEqual({ chat: 1, project: 2, all: 4 });
    expect(agendaScopeCounts(rows, null, shells)).toEqual({ chat: 0, project: 0, all: 4 });
  });

  it("drops retired kinds from every scope", () => {
    const gone = (["result", "failure", "status", "secret", "held"] as const).map((kind) =>
      row({ kind }),
    );
    const kept = row({ kind: "request" });
    expect(flat(list([...gone, kept]))).toEqual([kept.key]);
    expect(agendaScopeCounts([...gone, kept], current, shells).all).toBe(1);
  });
});

describe("order", () => {
  it("puts a decision above a stalled request, sections in Needs you, New answers, Follow up, In progress, Waiting", () => {
    const stalled = row({
      kind: "request",
      at: at(1),
      stalledSince: at(100),
      asks: [
        { at: at(200), quote: quote() },
        { at: at(150), quote: quote("t-2", "m-2") },
      ],
    });
    const plain = row({ kind: "request", at: at(2) });
    const answer = row({ kind: "answer", at: at(3) });
    const decision = row({ kind: "decide", at: at(50) });
    const step = row({ kind: "act", at: at(60), url: "https://example.test" });
    const view = list([stalled, plain, answer, decision, step]);
    expect(view.sections.map((s) => s.id)).toEqual([
      "needs",
      "answers",
      "follow",
      "works",
      "blocked",
    ]);
    expect(flat(view)).toEqual([decision.key, step.key, answer.key, stalled.key, plain.key]);
  });

  it("files a request whose estimate passed or whose line failed under Follow up, not In progress or Waiting", () => {
    const late = row({
      kind: "request",
      state: "in_progress",
      section: "in_the_works",
      etaState: { at: at(5), status: "overdue", since: at(5), quote: null },
    });
    const failing = row({
      kind: "request",
      state: "blocked",
      section: "blocked",
      lines: [{ lineId: 1, quote: "run it", status: "failing" }],
    } as never);
    const fine = row({ kind: "request", state: "in_progress", section: "in_the_works" });
    const view = list([late, failing, fine]);
    const filed = Object.fromEntries(view.sections.map((s) => [s.id, s.rows.map((r) => r.key)]));
    expect(filed.follow).toEqual(expect.arrayContaining([late.key, failing.key]));
    expect(filed.follow).toHaveLength(2);
    expect(filed.works).toEqual([fine.key]);
    expect(filed.blocked).toEqual([]);
  });

  it("orders a section by server priority, then newest first, then id", () => {
    const ranked = row({ kind: "decide", id: "z", at: at(50), priority: 1 });
    const first = row({ kind: "decide", id: "b", at: at(10), priority: 2 });
    const newer = row({ kind: "decide", id: "a", at: at(1), priority: 2 });
    const tieB = row({ kind: "decide", id: "tie-b", at: at(5), priority: 3 });
    const tieA = row({ kind: "decide", id: "tie-a", at: at(5), priority: 3 });
    const unranked = row({ kind: "decide", id: "u", at: at(0) });
    const view = list([unranked, tieB, first, tieA, newer, ranked]);
    expect(flat(view)).toEqual([ranked, newer, first, tieA, tieB, unranked].map((r) => r.key));
  });

  it("answered or acted decisions and closed requests leave the list", () => {
    const answered = row({ kind: "decide", decisionState: "answered" });
    const acted = row({ kind: "decide", decisionState: "acted" });
    const open = row({ kind: "decide", decisionState: "open" });
    const closed = row({ kind: "request", requestState: "closed" });
    expect(flat(list([answered, acted, open, closed]))).toEqual([open.key]);
  });

  it("keeps order, counts and pages with 300 rows in any input order", () => {
    const rows: AgendaRowV3[] = [];
    for (let i = 0; i < 100; i++) {
      rows.push(
        row({ kind: "decide", id: `d-${i}`, at: at(i + 1), threadId: ThreadId.make("t-2") }),
      );
      rows.push(row({ kind: "answer", id: `a-${i}`, at: at(i + 1) }));
      rows.push(
        row({
          kind: "request",
          id: `r-${i}`,
          at: at(i + 1),
          ...(i % 4 === 0 ? { stalledSince: at(100 + i) } : {}),
        }),
      );
    }
    const forward = list(rows, { pageSize: 40 });
    const reversed = list([...rows].reverse(), { pageSize: 40 });
    expect(forward).toEqual(reversed);
    expect(forward.sections.map((s) => [s.total, s.rows.length, s.more])).toEqual([
      [100, 40, 60],
      [100, 40, 60],
      [0, 0, 0],
      [100, 40, 60],
      [0, 0, 0],
    ]);
    const full = list(rows, { pageSize: 1000 });
    expect(flat(full)).toHaveLength(300);
    expect(full.sections[0]!.rows.map((r) => r.key).slice(0, 3)).toEqual([
      JSON.stringify([env, "d-0"]),
      JSON.stringify([env, "d-1"]),
      JSON.stringify([env, "d-2"]),
    ]);
    expect(full.review.count).toBe(100);
    expect(full.counts).toEqual({ chat: 200, project: 300, all: 300 });
  });

  it("collapses the same entry to one row, a repeat only raises its priority", () => {
    const base = row({ kind: "request", id: "same", at: at(5), priority: 2 });
    const other = row({ kind: "request", id: "other", at: at(1), priority: 1 });
    const again = { ...base, priority: 0 } as AgendaRowV3;
    expect(sec(list([base, other]), "works").rows.map((r) => r.id)).toEqual(["other", "same"]);
    const second = sec(list([base, other, again]), "works").rows;
    expect(second.map((r) => r.id)).toEqual(["same", "other"]);
    expect(second[0]).not.toHaveProperty("asks");
  });

  it("files rows in the section the server names, ordered by its priority, lower first", () => {
    const decision = row({ kind: "decide", section: "needs_you", priority: 2 });
    const asks = row({ kind: "request", section: "needs_you", state: "needs_user", priority: 1 });
    const step = row({ kind: "act", section: "needs_you", priority: 3 });
    const working = row({ kind: "request", section: "in_the_works", state: "in_progress" });
    const stuck = row({
      kind: "request",
      section: "blocked",
      state: "blocked",
      blockedOn: { label: "dotfiles", kind: "session", ref: "t-2", quote: null },
    });
    const onYou = row({
      kind: "request",
      section: "needs_you",
      state: "blocked",
      blockedOn: { label: "your key", kind: "user", ref: null, quote: null },
      priority: 0,
    });
    const finished = row({ kind: "request", state: "done" });
    const view = list([finished, stuck, step, working, asks, decision, onYou]);
    const ids = (i: number) => view.sections[i]!.rows.map((r) => r.key);
    expect(ids(0)).toEqual([onYou.key, asks.key, decision.key, step.key]);
    expect(ids(3)).toEqual([working.key]);
    expect(ids(4)).toEqual([stuck.key]);
    expect(view.review.keys).toEqual(ids(0));
    expect(view.sections[4]!.rows[0]).toMatchObject({
      state: "blocked",
      blockedOn: { label: "dotfiles", kind: "session" },
    });
  });

  it("files rows without a section by kind", () => {
    const decision = row({ kind: "decide" });
    const step = row({ kind: "act" });
    const request = row({ kind: "request", state: "blocked" });
    const answer = row({ kind: "answer" });
    const view = list([answer, request, step, decision]);
    expect(view.sections.map((s) => s.rows.map((r) => r.key))).toEqual([
      [decision.key, step.key],
      [answer.key],
      [],
      [request.key],
      [],
    ]);
  });

  it("passes the eta through as the server sent it and reads none when absent", () => {
    const stated = row({
      kind: "request",
      etaState: { at: at(-4), status: "stated", since: null, quote: null },
    });
    const late = row({
      kind: "request",
      etaState: { at: at(5), status: "overdue", since: at(5), quote: null },
    });
    const bare = row({ kind: "request" });
    const view = list([stated, late, bare]);
    const rows = [...sec(view, "follow").rows, ...sec(view, "works").rows];
    const eta = (key: string) => {
      const r = rows.find((x) => x.key === key)!;
      if (r.kind !== "request") throw new Error("kind");
      return r.eta;
    };
    expect(eta(stated.key)).toEqual({ at: at(-4), status: "stated", since: null, quote: null });
    expect(eta(late.key)).toEqual({ at: at(5), status: "overdue", since: at(5), quote: null });
    expect(eta(bare.key)).toEqual({ at: null, status: "none", since: null, quote: null });
  });
});

describe("row views", () => {
  it("shows a request with one segment per line, stall, wait and reopened", () => {
    const lines = (["met", "claimed", "open", "open", "rejected", "waived"] as const).map(
      (status, id) => ({
        id,
        quote: `line ${id}`,
        status,
        statusAt: at(2),
        source: quote(),
        evidence: [],
      }),
    );
    const stalled = row({
      kind: "request",
      asks: [1, 2, 3, 4].map((n) => ({ at: at(n * 10), quote: quote("t-1", `m-${n}`) })),
      lines,
      stalledSince: at(72),
      reopened: 2,
      progressAt: at(5),
      title: "Owner session",
    });
    const view = list([stalled]).sections.flatMap((s) => s.rows)[0]!;
    expect(view).toMatchObject({
      kind: "request",
      owner: "Owner session",
      lastProgressAt: at(5),
      stall: { kind: "stalled", since: at(72), ageHours: 72 },
      reopened: 2,
    });
    if (view.kind !== "request") throw new Error("kind");
    expect(view.lines.map((l) => l.status)).toEqual([
      "met",
      "claimed",
      "open",
      "open",
      "rejected",
      "waived",
    ]);
    expect(view.lines).toHaveLength(6);

    const waiting = row({
      kind: "request",
      waitUntil: at(-3),
      waitingFor: "dotfiles",
      stalledSince: null,
    });
    const waitView = list([waiting]).sections[3]!.rows[0]!;
    expect(waitView).toMatchObject({
      stall: { kind: "waiting", until: at(-3), waitingFor: "dotfiles" },
      reopened: 0,
    });
  });

  it("reads the thread state per request and offers Start thread only without a thread", () => {
    const running = row({ kind: "request", threadId: ThreadId.make("t-2") });
    const unreadable = row({ kind: "request", threadId: ThreadId.make("t-3") });
    const bare = row({ kind: "request", threadId: null });
    const delegated = row({
      kind: "request",
      threadId: ThreadId.make("t-1"),
      ownerThreadId: ThreadId.make("t-2"),
    });
    const states = new Map([[JSON.stringify([env, "t-2"]), "running" as const]]);
    const rows = list([running, unreadable, bare, delegated], { threadStates: states }).sections[3]!
      .rows;
    const chip = (key: string) => {
      const r = rows.find((x) => x.key === key)!;
      if (r.kind !== "request") throw new Error("kind");
      return r.thread;
    };
    expect(chip(running.key)).toMatchObject({ state: "running", startable: false });
    expect(chip(unreadable.key)).toMatchObject({ state: "unknown", startable: false });
    expect(chip(bare.key)).toMatchObject({ state: "none", startable: true, threadId: null });
    expect(chip(delegated.key)).toMatchObject({ state: "running", threadId: "t-2" });
  });

  it("shows a decision with its options, recommendation and answer state", () => {
    const decision = row({
      kind: "decide",
      text: "Context first. Build it now or plan it first?",
      decisionQuestions: [
        {
          id: "q1",
          text: "Context first. Build it now or plan it first?",
          quote: quote(),
          state: "open",
          answer: null,
          options: [
            { id: "o1", label: "Build", recommended: { certainty: 85 } },
            { id: "o2", label: "Plan", recommended: { certainty: null } },
            { id: "o3", label: "Skip" },
          ],
        },
      ],
    });
    const view = list([decision]).sections[0]!.rows[0]!;
    if (view.kind !== "decide") throw new Error("kind");
    expect(view.subject).toBe("Build it now or plan it first?");
    expect(view.answerable).toBe(true);
    expect(view.questions[0]!.options.map((o) => [o.id, o.recommendation])).toEqual([
      ["o1", { percent: 85, cells: 4 }],
      ["o2", { percent: null, cells: 0 }],
      ["o3", null],
    ]);
  });

  it("keeps an option answerable when its mock is missing and shows the reason", () => {
    const decision = row({
      kind: "decide",
      decisionQuestions: [
        {
          id: "q1",
          text: "Which?",
          quote: quote(),
          state: "open",
          answer: null,
          options: [
            { id: "a", label: "A", mock: { href: "file:///a", quote: quote() } },
            { id: "b", label: "B", mock: { href: "file:///b", quote: quote() } },
            { id: "c", label: "C", mock: { href: "file:///c", quote: quote() } },
            { id: "d", label: "D" },
          ],
        },
      ],
      decisionMocks: {
        a: { attachmentId: "att-a", title: "A page", bytes: 1200, height: 800 },
        b: { missing: "file:///b", reason: "net::ERR_CONNECTION_TIMED_OUT" },
      },
    });
    const view = list([decision]).sections[0]!.rows[0]!;
    if (view.kind !== "decide") throw new Error("kind");
    expect(view.answerable).toBe(true);
    expect(view.questions[0]!.options.map((o) => o.mock)).toEqual([
      { state: "ready", attachmentId: "att-a", title: "A page", bytes: 1200, height: 800 },
      { state: "missing", reason: "net::ERR_CONNECTION_TIMED_OUT", retry: true },
      { state: "loading" },
      { state: "none" },
    ]);
  });

  it("reads plain option strings as options and marks an unavailable row unanswerable", () => {
    const plain = row({ kind: "decide", options: ["Yes", "No"] });
    const offline = row({ kind: "decide", options: ["Yes"], available: false });
    const rows = list([plain, offline]).sections[0]!.rows;
    const [a, b] = rows.map((r) => {
      if (r.kind !== "decide") throw new Error("kind");
      return r;
    });
    expect(a!.questions[0]!.options.map((o) => o.label)).toEqual(["Yes", "No"]);
    expect(a!.answerable).toBe(true);
    expect(b!.answerable).toBe(false);
    expect(b!.available).toBe(false);
  });

  it("lists every question of a decision with its own answer and keeps the first open one as subject", () => {
    const decision = row({
      kind: "decide",
      text: "Which port?",
      decisionQuestions: [
        {
          id: "q1",
          text: "Which port?",
          quote: quote(),
          state: "answered",
          answer: { optionId: "p80", quote: null, at: at(1) },
          options: [{ id: "p80", label: "80" }],
        },
        {
          id: "q2",
          text: "Which host?",
          quote: quote(),
          state: "open",
          answer: null,
          options: [{ id: "h1", label: "a" }],
        },
      ],
    });
    const view = list([decision]).sections[0]!.rows[0]!;
    if (view.kind !== "decide") throw new Error("kind");
    expect(view.subject).toBe("Which host?");
    expect(view.answerable).toBe(true);
    expect(
      view.questions.map((q) => [q.number, q.state, q.answerable, q.answer?.optionId ?? null]),
    ).toEqual([
      [1, "answered", false, "p80"],
      [2, "open", true, null],
    ]);
    expect(view.questions[0]!.options[0]!.picked).toBe(true);
    expect(new Set(view.questions.map((q) => q.flowKey)).size).toBe(2);
  });

  it("keeps a partly answered question open and points its answer at the other thread", () => {
    const decision = row({
      kind: "decide",
      origin: "promised",
      text: "Which port?",
      decisionQuestions: [
        {
          id: "q1",
          text: "Which port?",
          quote: quote(),
          state: "open",
          answer: { optionId: null, quote: quote("t-9", "m-9"), at: at(1) },
          options: [{ id: "p80", label: "80" }],
        },
      ],
    });
    const view = list([decision]).sections[0]!.rows[0]!;
    if (view.kind !== "decide") throw new Error("kind");
    const [question] = view.questions;
    expect(view.promised).toBe(true);
    expect([question!.state, question!.partial, question!.answerable]).toEqual([
      "open",
      true,
      true,
    ]);
    expect(question!.answer).toMatchObject({ elsewhere: true, quote: { threadId: "t-9" } });
  });

  it("shows an answer with the link to the message that answers", () => {
    const answer = row({
      kind: "answer",
      text: "Where is the config?",
      answer: {
        message: quote("t-2", "m-7"),
        question: quote("t-1", "m-3"),
        questionText: "where does it live?",
      },
    });
    const finding = row({
      kind: "answer",
      answer: { message: quote("t-2", "m-8"), question: null, questionText: "stale" },
    });
    const rows = list([answer, finding]).sections[1]!.rows;
    const view = rows.find((r) => r.key === answer.key);
    const lone = rows.find((r) => r.key === finding.key);
    expect(view).toMatchObject({
      kind: "answer",
      subject: "Where is the config?",
      message: { threadId: "t-2", messageId: "m-7" },
      questionText: "where does it live?",
    });
    expect(lone).toMatchObject({ question: null, questionText: null });
  });

  it("cuts a subject to the last question sentence of at most 140 characters", () => {
    expect(lastQuestionSentence("Intro. Which one? Because reasons.")).toBe("Which one?");
    expect(lastQuestionSentence("No question here")).toBe("No question here");
    const long = "x".repeat(300) + "?";
    expect(lastQuestionSentence(long).length).toBeLessThanOrEqual(140);
  });
});

describe("filters, backlog and review", () => {
  it("filters by host and query inside the scope", () => {
    const a = row({ kind: "decide", text: "Alpha plan?" });
    const b = row({ kind: "decide", text: "Beta plan?", environmentId: other, threadId: null });
    expect(flat(list([a, b], { query: "alpha" }))).toEqual([a.key]);
    expect(flat(list([a, b], { host: other }))).toEqual([b.key]);
    const hosts = new Map([
      [env, "East"],
      [other, "West"],
    ]);
    const projects = [env, other].map((environmentId) => ({
      environmentId,
      id: proj,
      title: "Editor",
    }));
    const options = agendaProjectOptions(projects, hosts, null);
    expect(options.map((p) => p.title)).toEqual(["East/Editor", "West/Editor"]);
    expect(agendaProjectOptions(projects, hosts, other).map((p) => p.title)).toEqual(["Editor"]);
    const selected = list([a, b, row({ kind: "act", projectId: projB })], { project: options[1]! });
    expect(flat(selected)).toEqual([b.key]);
    expect(selected.review.keys).toEqual([b.key]);
  });

  it("reviews by importance across pages and puts deferred decisions last", () => {
    const later = row({ kind: "decide", priority: 1 });
    const answer = row({ kind: "answer", priority: 3 });
    const request = row({ kind: "request", section: "needs_you", priority: 2 });
    const step = row({ kind: "act", priority: 4 });
    const offline = row({ kind: "act", priority: 0, available: false });
    const view = list([answer, later, request, step, offline], {
      pageSize: 1,
      reviewAll: { later: [later.key], opened: step.key },
    });
    expect(view.review.keys).toEqual([request.key, answer.key, step.key, later.key]);
    expect(view.review.opened?.key).toBe(step.key);
    expect(sec(view, "works").rows[0]?.key).toBe(request.key);
    expect(sec(view, "needs").more).toBe(2);
  });

  it("queues only decisions and steps that can be answered, rotated from a start row", () => {
    const d1 = row({ kind: "decide", at: at(1) });
    const d2 = row({ kind: "decide", at: at(2) });
    const off = row({ kind: "decide", at: at(3), available: false });
    const s = row({ kind: "act", at: at(4) });
    const answer = row({ kind: "answer" });
    const rows = [answer, s, off, d2, d1];
    const view = list(rows);
    expect(view.review.keys).toEqual([d1.key, d2.key, s.key]);
    expect(view.review.count).toBe(3);
    expect(agendaReviewQueueV3(view.review.keys, d2.key)).toEqual([d2.key, s.key, d1.key]);
    expect(agendaReviewQueueV3(view.review.keys, "missing")).toEqual([]);
  });
});

describe("subscription", () => {
  it("asks for answers and reports the assistant backlog across hosts", () => {
    const inputs: unknown[] = [];
    const registry = AtomRegistry.make();
    const atom = createAgendaAtom(
      Atom.make([
        {
          environmentId: env,
          environmentLabel: "a",
          isEnabled: true,
          connectionState: "connected" as const,
        },
        {
          environmentId: other,
          environmentLabel: "b",
          isEnabled: true,
          connectionState: "connected" as const,
        },
      ]),
      {
        agendaLive: ({
          environmentId,
          input,
        }: {
          environmentId: EnvironmentId;
          input: unknown;
        }) => {
          inputs.push(input);
          return Atom.make(
            AsyncResult.success({
              items: [],
              assistantBacklog: environmentId === env ? 3 : 4,
            }),
          );
        },
      } as never,
      { sessionStateAtom: () => Atom.make(AsyncResult.initial()) },
    );
    expect(registry.get(atom).assistantBacklog).toBe(7);
    expect(inputs.length).toBe(2);
    for (const input of inputs) expect(input).toMatchObject({ includeAnswers: true });
    registry.dispose();
  });
});

describe("agendaThreadStates", () => {
  const shell = (over: Record<string, unknown>) => ({
    environmentId: env,
    id: "t",
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    archivedAt: null,
    settledOverride: null,
    ...over,
  });
  it("reads waiting before running, then done, else idle", () => {
    const states = agendaThreadStates([
      shell({ id: "a", hasPendingUserInput: true, runtime: { status: "running" } }),
      shell({ id: "b", runtime: { status: "running" } }),
      shell({ id: "c", settledOverride: "settled" }),
      shell({ id: "d" }),
    ] as never);
    const at = (id: string) => states.get(JSON.stringify([env, id]));
    expect([at("a"), at("b"), at("c"), at("d"), at("x")]).toEqual([
      "waiting_on_you",
      "running",
      "done",
      "idle",
      undefined,
    ]);
  });

  it.each(["offline", "reconnecting"] as const)(
    "an empty chat or project is known while a host outside it is %s",
    (connectionState) => {
      const registry = AtomRegistry.make();
      const atom = createAgendaAtom(
        Atom.make([
          {
            environmentId: env,
            environmentLabel: "a",
            isEnabled: true,
            connectionState: "connected" as const,
          },
          {
            environmentId: other,
            environmentLabel: "b",
            isEnabled: true,
            connectionState,
          },
        ]),
        {
          agendaLive: () => Atom.make(AsyncResult.success({ items: [], assistantBacklog: 0 })),
        } as never,
        { sessionStateAtom: () => Atom.make(AsyncResult.initial()) },
      );
      const data = registry.get(atom);
      const status = (scope: string, current: EnvironmentId, filter?: string) => {
        const { known, unavailableHost, loading } = agendaScopeStatus(data, scope, current, filter);
        return { known, unavailableHost, loading };
      };
      for (const scope of ["chat", "project"]) {
        expect(status(scope, env)).toEqual({ known: true, unavailableHost: null, loading: false });
        expect(status(scope, other)).toEqual({
          known: false,
          unavailableHost: "b",
          loading: false,
        });
      }
      expect(status("all", env)).toEqual({ known: false, unavailableHost: "b", loading: false });
      expect(status("all", env, env)).toEqual({
        known: true,
        unavailableHost: null,
        loading: false,
      });
      registry.dispose();
    },
  );

  it("tracks per-host loading, connecting, answered and unavailable states and distinguishes duplicate host labels", () => {
    const third = EnvironmentId.make("env-3");
    const fourth = EnvironmentId.make("env-4");
    const registry = AtomRegistry.make();
    const atom = createAgendaAtom(
      Atom.make([
        {
          environmentId: env,
          environmentLabel: "build-host",
          isEnabled: true,
          connectionState: "connected" as const,
        },
        {
          environmentId: other,
          environmentLabel: "build-host",
          isEnabled: true,
          connectionState: "connected" as const,
        },
        {
          environmentId: third,
          environmentLabel: "desktop",
          isEnabled: true,
          connectionState: "connecting" as const,
        },
        {
          environmentId: fourth,
          environmentLabel: "laptop",
          isEnabled: true,
          connectionState: "offline" as const,
        },
      ]),
      {
        agendaLive: ({ environmentId }: { environmentId: EnvironmentId }) =>
          environmentId === env
            ? Atom.make(AsyncResult.success({ items: [], assistantBacklog: 0 }))
            : Atom.make(AsyncResult.initial()),
      } as never,
      { sessionStateAtom: () => Atom.make(AsyncResult.initial()) },
    );
    const data = registry.get(atom);
    const allStatus = agendaScopeStatus(data, "all", env);
    expect(allStatus.loading).toBe(true);
    expect(allStatus.known).toBe(false);
    expect(allStatus.unavailableHost).toBe("laptop");
    expect(allStatus.hosts.map((h) => [h.host, h.status, h.count])).toEqual([
      ["build-host (1)", "answered", 0],
      ["build-host (2)", "loading", 0],
      ["desktop", "connecting", 0],
      ["laptop", "unavailable", 0],
    ]);
    const chatStatus = agendaScopeStatus(data, "chat", env);
    expect(chatStatus.loading).toBe(false);
    expect(chatStatus.known).toBe(true);
    expect(chatStatus.unavailableHost).toBeNull();
    registry.dispose();
  });

  it("formats host/project source labels and omits the slash when project is missing", () => {
    expect(agendaRowSource("server", "project")).toEqual({
      host: "server",
      project: "project",
      full: "server/project",
    });
    expect(agendaRowSource("desktop", null)).toEqual({
      host: "desktop",
      project: null,
      full: "desktop",
    });
    expect(agendaRowSource("  ", "")).toBeNull();
  });
});
