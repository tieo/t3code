import { describe, expect, it } from "vite-plus/test";

import {
  agendaAnsweredEntryView,
  agendaScanProgress,
  appendAgendaAnsweredPage,
  emptyAgendaAnsweredList,
} from "./agendaAnswered.ts";
import type { AgendaAnsweredDecision } from "@t3tools/contracts/infoItems";

const entry = (id: string): AgendaAnsweredDecision =>
  ({
    id,
    kind: "decide",
    threadId: "t-1",
    projectId: null,
    title: "Session",
    askedAt: "2026-01-01T00:00:00.000Z",
    at: "2026-01-02T00:00:00.000Z",
    questions: [
      {
        id: "q1",
        text: "Intro. Which port?",
        state: "answered",
        options: [{ id: "p80", label: "80" }],
        answer: { optionId: "p80", quote: null, at: "2026-01-02T00:00:00.000Z" },
      },
      { id: "q2", text: "Which host?", state: "ended", options: [], answer: null },
    ],
  }) as unknown as AgendaAnsweredDecision;

describe("answered list", () => {
  it("appends pages and drops entries a later page repeats", () => {
    const first = appendAgendaAnsweredPage(emptyAgendaAnsweredList, {
      items: [entry("a"), entry("b")],
      next: { at: "2026-01-02T00:00:00.000Z", id: "b" } as never,
    });
    const second = appendAgendaAnsweredPage(first, { items: [entry("b"), entry("c")], next: null });
    expect(second.items.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(second.next).toBeNull();
    expect(second.loaded).toBe(true);
  });

  it("names the picked option per question", () => {
    expect(agendaAnsweredEntryView(entry("a")).questions).toEqual([
      { id: "q1", number: 1, subject: "Which port?", picked: "80", answered: true },
      { id: "q2", number: 2, subject: "Which host?", picked: null, answered: false },
    ]);
  });
});

describe("scan progress", () => {
  const scan = (patch: object) =>
    ({
      state: "running",
      startedAt: "",
      endedAt: null,
      passes: 10,
      read: 3,
      failed: 1,
      changed: 2,
      reason: null,
      ...patch,
    }) as never;
  it("measures read and failed passes against the queued ones", () => {
    expect(agendaScanProgress(scan({})).fraction).toBe(0.4);
    expect(agendaScanProgress(scan({ passes: 0 })).fraction).toBeNull();
    expect(agendaScanProgress(scan({ state: "done" })).fraction).toBe(1);
  });
});
