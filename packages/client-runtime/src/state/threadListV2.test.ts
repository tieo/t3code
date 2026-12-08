import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  resolveThreadSwipeButtons,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });

  it("elevates threads with held outbox messages into a top Outbox shelf and clears it when empty", () => {
    const heldThread = {
      ...settledOther!,
      settledOverride: "settled" as const,
      heldQueue: {
        count: 2,
        earliestHeldAt: "2026-06-01T10:00:00.000Z",
        reason: "restart" as const,
        firstPreview: "Continue the migration after restart",
        usageLimitResetAt: null,
      },
    };
    const withOutbox = buildThreadListV2Items({
      threads: [heldThread, active!, { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" }],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      settledShelfExpanded: true,
    });
    expect(withOutbox).toMatchObject({
      outboxCount: 1,
      outboxShelfHeaderIndex: 0,
      outboxTone: "warning",
      settledCount: 0,
    });
    expect(withOutbox.items.map((item) => [item.thread.id, item.variant])).toEqual([
      [heldThread.id, "outbox"],
      [pinned!.id, "card"],
      [active!.id, "card"],
    ]);
    const rows = buildThreadListV2ListItems({
      ...withOutbox,
      pendingTasks: [],
      outboxShelfExpanded: true,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      "v2-outbox-shelf",
      heldThread.id,
      pinned!.id,
      active!.id,
    ]);

    const cleared = buildThreadListV2Items({
      threads: [{ ...heldThread, heldQueue: null }, active!],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      settledShelfExpanded: true,
    });
    expect(cleared.outboxCount).toBe(0);
    expect(cleared.outboxShelfHeaderIndex).toBeNull();

    const search = buildThreadListV2Items({
      threads: [heldThread, active!],
      environmentId: null,
      searchQuery: heldThread.title.slice(0, 6),
      now: NOW,
      settledShelfExpanded: true,
    });
    const matchedHeld = search.items.find((item) => item.thread.id === heldThread.id);
    expect(matchedHeld?.variant).toBe("outbox");
  });
});
