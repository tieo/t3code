import type { ZenItem } from "@t3tools/client-runtime/state/zen-queue";
import { describe, expect, it } from "vite-plus/test";

import { sameZenQueueInput, type ZenQueueSnapshot } from "./zenQueueSync";

const item = (over: Partial<ZenItem> = {}): ZenItem =>
  ({
    key: "reply:e:t:1",
    kind: "reply",
    requestId: null,
    since: 1,
    repliedWithoutAnswer: false,
    openItems: [],
    revision: "r",
    rank: 3,
    digest: null,
    ...over,
  }) as unknown as ZenItem;
const snapshot = (...items: ZenItem[]): ZenQueueSnapshot => ({ items, threads: new Map() });
const ready = (runId: string, createdAt = "2026-12-10T10:00:00Z") =>
  ({ runId, status: "ready", createdAt }) as unknown as ZenItem["digest"];

describe("sameZenQueueInput", () => {
  it("hears of a digest that arrives after the thread, and of one that was there first", () => {
    expect(sameZenQueueInput(snapshot(item()), snapshot(item({ digest: ready("run-1") })))).toBe(
      false,
    );
    expect(sameZenQueueInput(snapshot(item({ digest: ready("run-1") })), snapshot(item()))).toBe(
      false,
    );
  });

  it("hears of a digest that finishes or is replaced, and of a new rank", () => {
    const pending = {
      runId: "run-1",
      status: "pending",
      createdAt: "x",
    } as unknown as ZenItem["digest"];
    expect(
      sameZenQueueInput(
        snapshot(item({ digest: pending })),
        snapshot(item({ digest: ready("run-1") })),
      ),
    ).toBe(false);
    expect(sameZenQueueInput(snapshot(item()), snapshot(item({ rank: 1 })))).toBe(false);
  });

  it("is the same when nothing the card shows changed", () => {
    expect(
      sameZenQueueInput(
        snapshot(item({ digest: ready("run-1") })),
        snapshot(item({ digest: ready("run-1") })),
      ),
    ).toBe(true);
  });
});
