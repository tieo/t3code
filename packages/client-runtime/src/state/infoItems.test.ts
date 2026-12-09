import type { EnvironmentId, InfoItemId, OpenItemId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type ClientInfoItem,
  deriveStatusChips,
  formatEta,
  loneItems,
  readInfoItems,
  requestInfo,
  requestsView,
  seenDwellMs,
  statusChipTitle,
} from "./infoItems.ts";

const env = "env-1" as EnvironmentId;
const request = "open-item:1" as OpenItemId;
const owner = "thread-owner" as ThreadId;

let nextId = 0;
const item = (overrides: Partial<ClientInfoItem>): ClientInfoItem => ({
  environmentId: env,
  itemId: `info:${(nextId += 1)}` as InfoItemId,
  kind: "result",
  text: "Done.",
  source: "agent",
  threadId: owner,
  state: "stored",
  createdAt: "2026-12-09T12:00:00.000Z",
  ...overrides,
});

describe("seenDwellMs", () => {
  it.each([
    ["Short.", 1_000],
    [Array.from({ length: 59 }, () => "w").join(" "), 1_000],
    [Array.from({ length: 60 }, () => "w").join(" "), 2_000],
    [Array.from({ length: 1_000 }, () => "w").join(" "), 5_000],
  ])("dwells %#", (text, ms) => {
    expect(seenDwellMs(text)).toBe(ms);
  });
});

describe("deriveStatusChips", () => {
  const now = Date.parse("2026-12-09T14:00:00.000Z");
  it("puts overdue first, then failures, then the soonest end, and leaves out decisions", () => {
    const chips = deriveStatusChips(
      [
        item({ key: "crawl", eta: "2026-12-09T20:00:00.000Z", etaKind: "estimate" }),
        item({ key: "deploy", eta: "2026-12-09T13:00:00.000Z", etaKind: "estimate" }),
        item({ key: "limit:codex", kind: "failure", eta: "2026-12-12T08:00:00.000Z" }),
        item({ key: "seat", eta: "2026-12-09T17:00:00.000Z", etaKind: "known" }),
        item({ key: "monitor" }),
        item({ key: "ask", kind: "decide", options: ["a", "b"] }),
        item({}),
      ],
      now,
    );
    expect(chips.map((chip) => [chip.key, chip.overdue])).toEqual([
      ["deploy", true],
      ["limit:codex", false],
      ["seat", false],
      ["crawl", false],
      ["monitor", false],
    ]);
  });
});

describe("requestInfo", () => {
  const base = {
    environmentId: env,
    itemId: request,
    ownerThreadId: owner,
    lastActivityAt: "2026-12-09T11:00:00.000Z",
  };

  it("lands the newest result on its request, an agent's own before an inferred one", () => {
    const told = item({ about: request, createdAt: "2026-12-09T12:00:00.000Z" });
    const inferred = item({
      about: request,
      source: "inferred",
      createdAt: "2026-12-09T12:30:00.000Z",
    });
    const info = requestInfo({ ...base, items: [inferred, told], turnEnds: [] });
    expect(info.result).toBe(told);
    expect(requestInfo({ ...base, items: [inferred], turnEnds: [] }).result).toBe(inferred);
  });

  it("shows a turn that ended telling nothing only when it is newer than the card", () => {
    const end = {
      environmentId: env,
      threadId: owner,
      endedAt: "2026-12-09T12:17:00.000Z",
      lastMessage: "Fixed on main.",
    };
    expect(requestInfo({ ...base, items: [], turnEnds: [end] }).turnEnded).toBe(end);
    const told = item({ about: request, createdAt: "2026-12-09T12:20:00.000Z" });
    expect(requestInfo({ ...base, items: [told], turnEnds: [end] }).turnEnded).toBeNull();
    const elsewhere = { ...end, environmentId: "env-2" as EnvironmentId };
    expect(requestInfo({ ...base, items: [], turnEnds: [elsewhere] }).turnEnded).toBeNull();
  });

  it("keeps decisions until done", () => {
    const open = item({ about: request, kind: "decide", options: ["a", "b"] });
    const done = item({ about: request, kind: "act", url: "https://x.test", state: "done" });
    expect(requestInfo({ ...base, items: [open, done], turnEnds: [] }).needs).toEqual([open]);
  });
});

describe("loneItems", () => {
  it("splits items about nothing into needs and results", () => {
    const result = item({});
    const act = item({ kind: "act", url: "https://x.test" });
    const keyed = item({ key: "deploy" });
    const about = item({ about: request });
    expect(loneItems([result, act, keyed, about])).toEqual({ needs: [act], results: [result] });
  });
});

describe("readInfoItems", () => {
  it("keeps a reconnecting machine's items and counts it unknown", () => {
    const known = { items: [item({})], turnEnds: [] };
    const read = readInfoItems({
      machines: [{ environmentId: env, result: { _tag: "waiting" } }],
      lastKnown: new Map([[env, known]]),
    });
    expect(read.items).toHaveLength(1);
    expect(read.unknown).toEqual([env]);
  });
});

describe("formatEta", () => {
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  it("marks an estimate and shows the day when it is not today", () => {
    const zone = { locale: "en-GB", timeZone: "UTC", now };
    expect(formatEta({ ...zone, eta: "2026-12-09T19:00:00.000Z", etaKind: "known" })).toBe("19:00");
    expect(formatEta({ ...zone, eta: "2026-12-09T19:00:00.000Z", etaKind: "estimate" })).toBe(
      "~19:00",
    );
    expect(formatEta({ ...zone, eta: "2026-12-12T08:00:00.000Z", etaKind: "known" })).toBe(
      "12 Dec 08:00",
    );
  });
});

describe("statusChipTitle", () => {
  it("titles a T3 limit by its provider and any other key as words", () => {
    expect(
      statusChipTitle({ key: "limit:codex", item: item({ source: "t3", text: "Codex" }) }),
    ).toEqual({ kind: "limit", provider: "Codex" });
    expect(statusChipTitle({ key: "deploy:staging", item: item({}) })).toEqual({
      kind: "key",
      text: "deploy staging",
    });
  });
});

describe("requestsView", () => {
  const openItem = (itemId: string, createdAt: string) => ({
    environmentId: env,
    itemId: itemId as OpenItemId,
    askerThreadId: owner,
    blockedOnThreadId: null,
    createdAt,
    lastProgressAt: null,
  });

  it("puts requests needing the user first and keeps items about a closed request", () => {
    const older = openItem("open-item:old", "2026-12-09T08:00:00.000Z");
    const newer = openItem("open-item:new", "2026-12-09T09:00:00.000Z");
    const asking = openItem("open-item:ask", "2026-12-09T07:00:00.000Z");
    const view = requestsView({
      openItems: [newer, older, asking],
      items: [
        item({ about: older.itemId, createdAt: "2026-12-09T10:00:00.000Z" }),
        item({ about: asking.itemId, kind: "decide", options: ["a", "b"] }),
        item({ about: "open-item:closed" as OpenItemId, text: "Closed one.", state: "seen" }),
        item({ key: "deploy" }),
      ],
      turnEnds: [],
    });
    expect(view.needs.map((entry) => entry.key)).toEqual([`request:${env}:open-item:ask`]);
    expect(view.open.map((entry) => entry.key)).toEqual([
      `request:${env}:open-item:old`,
      `request:${env}:open-item:new`,
    ]);
    expect(view.results.map((entry) => (entry.kind === "item" ? entry.item.text : null))).toEqual([
      "Closed one.",
    ]);
    expect(view.newResults).toBe(1);
  });
});
