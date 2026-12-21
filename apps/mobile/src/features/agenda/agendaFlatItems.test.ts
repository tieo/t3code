import { agendaListV3, type AgendaRowV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { describe, expect, it } from "vite-plus/test";
import { agendaFlatItems } from "./agendaFlatItems";

const row = (index: number, over: Record<string, unknown> = {}) =>
  ({
    key: `k${index}`,
    id: `id${index}`,
    kind: "request",
    environmentId: "env",
    host: "h",
    available: true,
    at: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    threadId: `t${index}`,
    projectId: "p",
    title: `thread ${index}`,
    text: `Request ${index}`,
    options: null,
    url: null,
    step: null,
    visuals: [],
    state: "in_progress",
    section: "in_the_works",
    priority: index,
    ...over,
  }) as unknown as AgendaRowV3;

const list = (rows: AgendaRowV3[], scope: "all" | "project" | "chat" = "all") =>
  agendaListV3({ rows, scope, current: null, shells: [], now: 1_700_001_000_000 });

describe("agenda list sections", () => {
  it("files the four sections by the server's section and hides empty ones", () => {
    const result = list([
      row(1),
      row(2, {
        kind: "decide",
        section: "needs_you",
        state: "needs_user",
        text: "Which?",
        options: ["a", "b"],
      }),
      row(3, { state: "blocked", section: "blocked" }),
      row(4, { kind: "answer", section: "answers", state: undefined, answer: undefined }),
    ]);
    expect(result.sections.map((s) => [s.id, s.total])).toEqual([
      ["needs", 1],
      ["answers", 1],
      ["follow", 0],
      ["works", 1],
      ["blocked", 1],
    ]);
    expect(agendaFlatItems(result.sections).map((i) => i.type)).toEqual([
      "head",
      "row",
      "head",
      "row",
      "head",
      "row",
      "head",
      "row",
    ]);
  });

  it("stands Undo where the dismissed answer row was, keeping the answers head when none remain", () => {
    const answer = (index: number) =>
      row(index, { kind: "answer", section: "answers", state: undefined, answer: undefined });
    const both = list([answer(1), answer(2)]);
    const answers = both.sections.find((s) => s.id === "answers")!;
    expect(
      agendaFlatItems(both.sections, { after: answers.rows[0]!.key }).map((i) => i.key),
    ).toEqual(["head:answers", answers.rows[0]!.key, "undo:answers", answers.rows[1]!.key]);
    expect(agendaFlatItems(list([]).sections, { after: null }).map((i) => i.key)).toEqual([
      "head:answers",
      "undo:answers",
    ]);
  });

  it("disables This chat without an open chat and falls back to All projects", () => {
    const result = list([row(1)], "chat");
    expect(result.segments).toEqual([
      { scope: "chat", disabled: true },
      { scope: "project", disabled: true },
      { scope: "all", disabled: false },
    ]);
    expect(result.scope).toBe("all");
  });

  it("pages a 300 row section with an n more entry while review reaches the last card", () => {
    const rows = Array.from({ length: 300 }, (_, index) => row(index));
    const first = agendaListV3({
      rows,
      scope: "all",
      current: null,
      shells: [],
      now: 0,
      reviewAll: { later: [], opened: "k299" },
    });
    const items = agendaFlatItems(first.sections);
    expect(items.filter((i) => i.type === "row")).toHaveLength(50);
    expect(items.at(-1)).toMatchObject({ type: "more", more: 250, loaded: 50 });
    expect(first.sections.find((s) => s.id === "works")?.total).toBe(300);
    const all = agendaListV3({
      rows,
      scope: "all",
      current: null,
      shells: [],
      now: 0,
      loaded: { works: 300 },
    });
    expect(agendaFlatItems(all.sections).at(-1)?.type).toBe("row");
    expect(first.review.keys).toHaveLength(300);
    expect(first.review.opened?.key).toBe("k299");
  });

  it("keeps eta, blocked and thread state from the row, never computing a time", () => {
    const result = list([
      row(1, {
        state: "blocked",
        section: "blocked",
        blockedOn: { kind: "job", ref: "j1", label: "Build", quote: null },
        etaState: { at: null, status: "overdue", since: "2026-12-17T10:00:00.000Z", quote: null },
      }),
    ]);
    const item = result.sections.find((s) => s.id === "follow")?.rows[0];
    expect(item).toMatchObject({
      kind: "request",
      blockedOn: { label: "Build" },
      thread: { state: "unknown" },
    });
  });
});
