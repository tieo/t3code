import type {
  ZenOverview,
  ZenOverviewRow,
  ZenRowItem,
} from "@t3tools/client-runtime/state/zen-overview";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  keepSeenResults,
  stabilizeOverview,
  zenOverviewCloseTarget,
  zenOverviewSearchFromUrl,
} from "./zenOverview.logic";

const result = (seenAt: string | undefined): ZenRowItem => ({
  key: "info:e:r",
  type: "result",
  text: "Done",
  at: "2026-12-09T13:00:00.000Z",
  tick: seenAt === undefined ? "delivered" : "seen",
  open: false,
  ...(seenAt === undefined ? {} : { seenAt }),
});
const status: ZenRowItem = {
  key: "info:e:s",
  type: "status",
  text: "Deploying",
  at: "2026-12-09T13:10:00.000Z",
  tick: "delivered",
  open: false,
  eta: "2026-12-09T15:00:00.000Z",
  etaKind: "estimate",
};
const row = (section: ZenOverviewRow["section"], items: ZenRowItem[]): ZenOverviewRow => ({
  key: "e:t",
  thread: { environmentId: EnvironmentId.make("e"), threadId: ThreadId.make("t") },
  title: "Session",
  projectId: null,
  section,
  top: items[0] ?? null,
  marks: items.slice(1).map((item) => item.type),
  items,
  activity: { kind: "idle", since: null },
  snoozed: false,
  turnEnd: null,
});
const overview = (sectionRow: ZenOverviewRow): ZenOverview => ({
  sections: (["need", "res", "owed", "run", "quiet"] as const).map((id) => ({
    id,
    rows: id === sectionRow.section ? [sectionRow] : [],
  })),
  limits: [],
  global: [],
  start: sectionRow.section === "need" || sectionRow.section === "res" ? 1 : 0,
});
const sectionOf = (value: ZenOverview) =>
  value.sections.find((section) => section.rows.length > 0)?.id;

describe("keepSeenResults", () => {
  const openedAt = "2026-12-09T14:00:00.000Z";
  it.each([
    ["seen while open, nothing else", "quiet", [result("2026-12-09T14:01:00.000Z")], "res"],
    [
      "seen while open, a status on top",
      "run",
      [status, result("2026-12-09T14:01:00.000Z")],
      "res",
    ],
    ["seen before the overview opened", "quiet", [result("2026-12-09T13:30:00.000Z")], "quiet"],
  ] as const)("%s", (_, section, items, expected) => {
    const kept = keepSeenResults(overview(row(section, [...items])), openedAt);
    expect(sectionOf(kept)).toBe(expected);
    expect(kept.start).toBe(expected === "res" ? 1 : 0);
    if (expected === "res") expect(kept.sections[1]!.rows[0]!.top?.type).toBe("result");
  });
});

describe("stabilizeOverview", () => {
  it("keeps an unchanged row as the same object and replaces a changed one", () => {
    const first = overview(row("run", [status]));
    const same = stabilizeOverview(first, overview(row("run", [{ ...status }])));
    expect(same).toBe(first);
    const moved = stabilizeOverview(
      first,
      overview(row("run", [{ ...status, eta: "2026-12-09T16:00:00.000Z" }])),
    );
    expect(moved.sections[3]!.rows[0]!.top?.eta).toBe("2026-12-09T16:00:00.000Z");
  });
});

describe("zenOverviewCloseTarget", () => {
  it.each([
    ["opened outside Zen", {}, ["a", "b"], { to: "app" }],
    [
      "opened from a Zen card still waiting",
      { from: "zen", card: "b" },
      ["a", "b"],
      { to: "zen", card: "b" },
    ],
    [
      "opened from a Zen card done since",
      { from: "zen", card: "c" },
      ["a", "b"],
      { to: "zen", card: null },
    ],
    ["opened from Zen with no card", { from: "zen" }, ["a"], { to: "zen", card: null }],
  ] as const)("%s", (_, raw, keys, expected) => {
    expect(zenOverviewCloseTarget(zenOverviewSearchFromUrl(raw), keys)).toEqual(expected);
  });

  it("ignores a search it does not know", () => {
    expect(zenOverviewSearchFromUrl({ from: "elsewhere", card: 3 })).toEqual({});
  });
});
