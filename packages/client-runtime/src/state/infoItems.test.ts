import {
  applyInfoItemsEvent,
  type EnvironmentId,
  type InfoItemId,
  type OpenItemId,
  type ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type ClientInfoItem,
  formatEta,
  readInfoItems,
  requestInfo,
  seenDwellMs,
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

  it("hands a client the old flag, and a withdrawn card leaves with the next delta", () => {
    const stale = item({ kind: "decide", options: ["Yes", "No"], old: true });
    const loaded = { _tag: "loaded", result: { items: [stale], turnEnds: [] } } as const;
    const read = readInfoItems({
      machines: [{ environmentId: env, result: loaded }],
      lastKnown: new Map(),
    });
    expect(read.items[0]?.old).toBe(true);
    const after = applyInfoItemsEvent(loaded.result, {
      kind: "delta",
      upserted: [],
      removed: [stale.itemId],
    });
    expect(after.items).toEqual([]);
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
