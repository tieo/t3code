import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  agendaListV3,
  type AgendaRowV3,
  type AgendaThreadChip,
} from "@t3tools/client-runtime/state/agenda-v3";
import { describe, expect, it } from "@effect/vitest";

import {
  agendaBlockedChip,
  agendaEtaDisplay,
  agendaThreadChipView,
  agendaThreadStateOf,
  etaIsWarning,
  LINE_ICON,
} from "./agendaPresentation.ts";
import { agendaScopeAvailability } from "./agendaScope.ts";

const env = EnvironmentId.make("env-1");
const project = ProjectId.make("project-a");

function row(i: number, patch: Partial<AgendaRowV3>): AgendaRowV3 {
  return {
    id: `item-${i}`,
    key: JSON.stringify([env, `item-${i}`]),
    environmentId: env,
    host: "host",
    available: true,
    at: "2026-12-17T10:00:00.000Z",
    text: `Question ${i}?`,
    threadId: ThreadId.make("t-1"),
    projectId: project,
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
  } as AgendaRowV3;
}
const shells = [{ environmentId: env, id: ThreadId.make("t-1"), projectId: project }];
const list = (rows: AgendaRowV3[], extra = {}) =>
  agendaListV3({
    rows,
    scope: "all",
    current: null,
    shells,
    now: Date.parse("2026-12-17T10:00:00.000Z"),
    ...extra,
  });

describe("agenda list sections", () => {
  it("orders Needs you, New answers, In progress, Waiting", () => {
    const rows = [
      row(1, { kind: "request", section: "in_the_works", state: "in_progress" }),
      row(2, { kind: "decide", section: "needs_you", options: ["A"] }),
      row(3, { kind: "request", section: "blocked", state: "blocked" }),
      row(4, { kind: "answer", section: "answers" }),
      row(5, { kind: "request", section: "needs_you", state: "needs_user" }),
    ];
    const result = list(rows);
    expect(result.sections.map((s) => s.id)).toEqual([
      "needs",
      "answers",
      "follow",
      "works",
      "blocked",
    ]);
    expect(result.review.count).toBe(2);
  });

  it("holds a 300 row list in pages with an n more tail", () => {
    const rows = Array.from({ length: 300 }, (_, i) =>
      row(i, {
        kind: "request",
        section: i < 125 ? "needs_you" : "in_the_works",
        state: "needs_user",
      }),
    );
    const result = list(rows, { pageSize: 50 });
    expect(result.sections[0]!.total).toBe(125);
    expect(result.sections[0]!.rows).toHaveLength(50);
    expect(result.sections[0]!.more).toBe(75);
    expect(result.sections.find((s) => s.id === "works")!.total).toBe(175);
  });
});

describe("agenda scope segments", () => {
  it("disables This chat and This project without an open chat", () => {
    expect(agendaScopeAvailability(null)).toEqual([
      { scope: "chat", disabled: true, tooltip: "No chat is open" },
      { scope: "project", disabled: true, tooltip: "No chat is open" },
      { scope: "all", disabled: false, tooltip: null },
    ]);
  });
});

describe("request row display", () => {
  const at = "2026-12-17T18:30:00.000Z";
  const since = "2026-12-17T13:40:00.000Z";
  it("shows the stated time, late with the new estimate, overdue since, asked and none", () => {
    expect(agendaEtaDisplay({ at, status: "stated", since: null, quote: null })).toEqual({
      kind: "time",
      at,
    });
    expect(agendaEtaDisplay({ at, status: "stated", since, quote: null })).toEqual({
      kind: "late",
      at,
    });
    expect(agendaEtaDisplay({ at, status: "overdue", since, quote: null })).toEqual({
      kind: "late",
      at,
    });
    expect(agendaEtaDisplay({ at: since, status: "overdue", since, quote: null })).toEqual({
      kind: "overdue",
      since,
    });
    expect(agendaEtaDisplay({ at: null, status: "overdue", since, quote: null })).toEqual({
      kind: "overdue",
      since,
    });
    expect(agendaEtaDisplay({ at: null, status: "asked", since: null, quote: null })).toEqual({
      kind: "asked",
    });
    expect(agendaEtaDisplay(undefined)).toEqual({ kind: "none" });
  });
  it("warns only for late and overdue", () => {
    expect(etaIsWarning({ kind: "late", at })).toBe(true);
    expect(etaIsWarning({ kind: "overdue", since })).toBe(true);
    expect(etaIsWarning({ kind: "time", at })).toBe(false);
  });
  it("opens the blocked ref, else the quote, with the kind icon", () => {
    const quote = { threadId: ThreadId.make("t-9"), messageId: "m" as never, start: 0, end: 1 };
    expect(
      agendaBlockedChip({ kind: "session", ref: "t-2", label: "Deploy", quote: null }),
    ).toEqual({
      icon: "bubble.left.and.bubble.right",
      label: "Deploy",
      target: "ref",
    });
    expect(agendaBlockedChip({ kind: "external", ref: null, label: "Vendor", quote })?.target).toBe(
      "quote",
    );
    expect(agendaBlockedChip({ kind: "user", ref: null, label: "You", quote: null })?.target).toBe(
      "none",
    );
    expect(agendaBlockedChip(null)).toBeNull();
  });
});

describe("thread chip", () => {
  it("shows state icons, unknown, and Start thread without a thread", () => {
    const named = (state: AgendaThreadChip["state"]) =>
      ({ state, threadId: "t-1", name: "S", startable: false }) as AgendaThreadChip;
    expect(agendaThreadChipView(named("running"))).toMatchObject({
      icon: "play.fill",
      tone: "mint",
    });
    expect(agendaThreadChipView(named("waiting_on_you"))).toMatchObject({
      icon: "hand.tap",
      tone: "gold",
    });
    expect(agendaThreadChipView(named("unknown"))).toMatchObject({
      icon: "clock.badge.exclamationmark",
    });
    expect(
      agendaThreadChipView({ state: "none", threadId: null, name: null, startable: true }),
    ).toEqual({ kind: "start" });
  });
  it("reads a thread's state from its shell", () => {
    const shell = {
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      latestRun: null,
      settledAt: null,
      settledOverride: null,
    } as const;
    expect(agendaThreadStateOf(shell)).toBe("idle");
    expect(agendaThreadStateOf({ ...shell, hasPendingUserInput: true })).toBe("waiting_on_you");
    expect(agendaThreadStateOf({ ...shell, latestRun: { status: "running" } })).toBe("running");
  });
});

describe("line states", () => {
  it("gives every line state its own icon", () => {
    const icons = Object.values(LINE_ICON);
    expect(new Set(icons).size).toBe(icons.length);
  });
});
