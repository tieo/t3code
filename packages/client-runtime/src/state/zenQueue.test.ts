import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveZenQueue,
  readZenOpenItems,
  type ZenOpenItem,
  type ZenQueueThread,
} from "./zenQueue.ts";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OpenItemId } from "@t3tools/contracts/orchestratorMcp";

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-12-07T12:00:00.000Z";

function thread(id: string, patch: Partial<ZenQueueThread> = {}): ZenQueueThread {
  return {
    environmentId,
    id: ThreadId.make(id),
    lineage: { relationshipToParent: null } as ZenQueueThread["lineage"],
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
    lastVisitedAt: "2026-12-07T08:00:00.000Z",
    latestRun: null,
    runtime: null,
    updatedAt: "2026-12-07T09:00:00.000Z",
    ...patch,
  };
}

const asking = (at: string, patch: Partial<ZenQueueThread> = {}) => ({
  hasPendingUserInput: true,
  pendingUserInputAt: at,
  source: {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`request-${at}`),
      kind: "user_input" as const,
      createdAt: DateTime.makeUnsafe(at),
    },
  },
  ...patch,
});

const replied = (at: string) => ({
  latestRun: {
    runId: "run" as never,
    status: "completed" as const,
    requestedAt: null,
    startedAt: null,
    completedAt: at,
    assistantMessageId: null,
  },
});

const openItem = (itemId: string, owner: string, createdAt: string): ZenOpenItem => ({
  environmentId,
  itemId: OpenItemId.make(itemId),
  text: `request ${itemId}`,
  askerThreadId: ThreadId.make("asker"),
  blockedOnThreadId: ThreadId.make(owner),
  createdAt,
  lastProgressAt: null,
  lastNote: null,
  waitUntil: null,
  waitingFor: null,
});

describe("deriveZenQueue", () => {
  it("keeps one key while a thread asks, so a new request never reads as the shown one going", () => {
    const keyOf = (patch: Partial<ZenQueueThread>) =>
      deriveZenQueue({ threads: [thread("t", patch)], openItems: [], now: NOW })[0];
    const question = keyOf(asking("2026-12-07T10:00:00.000Z"));
    const approvalToo = keyOf({
      ...asking("2026-12-07T10:00:00.000Z"),
      hasPendingApprovals: true,
      source: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("approval-a"),
          kind: "command" as const,
          createdAt: DateTime.makeUnsafe("2026-12-07T11:00:00.000Z"),
        },
      },
    });
    expect(approvalToo?.key).toBe(question?.key);
    expect(approvalToo?.requestId).toBe("approval-a");
  });

  it("names a reply by its completion and a request by the one the shell shows", () => {
    const itemOf = (patch: Partial<ZenQueueThread>) =>
      deriveZenQueue({ threads: [thread("t", patch)], openItems: [], now: NOW })[0];
    const first = itemOf(asking("2026-12-07T10:00:00.000Z"));
    const second = itemOf(asking("2026-12-07T11:00:00.000Z"));
    expect(first?.requestId).toBeDefined();
    expect(second?.requestId).not.toBe(first?.requestId);
    expect(itemOf(replied("2026-12-07T10:00:00.000Z"))?.key).not.toBe(
      itemOf(replied("2026-12-07T11:00:00.000Z"))?.key,
    );
  });

  it("orders requests oldest first, then open requests, replies, and questions talked past", () => {
    const queue = deriveZenQueue({
      now: NOW,
      threads: [
        thread("reply", replied("2026-12-07T10:00:00.000Z")),
        thread("late-question", asking("2026-12-07T11:00:00.000Z")),
        thread(
          "talked-past",
          asking("2026-12-07T09:00:00.000Z", {
            latestUserAuthoredMessageAt: "2026-12-07T09:30:00.000Z",
          }),
        ),
        thread("early-question", asking("2026-12-07T10:30:00.000Z")),
        thread("quiet"),
      ],
      openItems: [openItem("owed", "owner-without-item", "2026-12-07T07:00:00.000Z")],
    });
    expect(queue.map((item) => [item.kind, item.thread.threadId])).toEqual([
      ["question", "early-question"],
      ["question", "late-question"],
      ["openItem", "owner-without-item"],
      ["reply", "reply"],
      ["question", "talked-past"],
    ]);
  });

  it("leaves out snoozed, archived, settled and subagent replies, and attaches open requests to their owner", () => {
    const queue = deriveZenQueue({
      now: NOW,
      threads: [
        thread("snoozed", {
          ...replied("2026-12-07T10:00:00.000Z"),
          snoozedUntil: "2026-12-08T00:00:00.000Z",
          snoozedAt: "2026-12-07T09:00:00.000Z",
        }),
        thread("archived", { ...replied("2026-12-07T10:00:00.000Z"), archivedAt: NOW }),
        thread("settled", { ...replied("2026-12-07T10:00:00.000Z"), settledOverride: "settled" }),
        thread("child", {
          ...replied("2026-12-07T10:00:00.000Z"),
          lineage: { relationshipToParent: "subagent" } as ZenQueueThread["lineage"],
        }),
        thread("child-asking", {
          ...asking("2026-12-07T10:00:00.000Z"),
          lineage: { relationshipToParent: "subagent" } as ZenQueueThread["lineage"],
        }),
        // Snoozed before the question came: the question wakes it.
        thread(
          "woken",
          asking("2026-12-07T11:00:00.000Z", {
            snoozedUntil: "2026-12-08T00:00:00.000Z",
            snoozedAt: "2026-12-07T10:00:00.000Z",
          }),
        ),
        thread("owner", replied("2026-12-07T11:30:00.000Z")),
      ],
      openItems: [
        openItem("on-owner", "owner", "2026-12-07T06:00:00.000Z"),
        openItem("on-snoozed", "snoozed", "2026-12-07T06:00:00.000Z"),
      ],
    });
    expect(queue.map((item) => [item.kind, item.thread.threadId])).toEqual([
      ["question", "child-asking"],
      ["question", "woken"],
      ["reply", "owner"],
    ]);
    expect(queue[2]!.openItems.map((item) => item.itemId)).toEqual(["on-owner"]);
  });
});

describe("readZenOpenItems", () => {
  const other = EnvironmentId.make("environment-2");
  const request = (environment: EnvironmentId, id: string): ZenOpenItem => ({
    environmentId: environment,
    itemId: OpenItemId.make(id),
    text: "Check the build",
    askerThreadId: ThreadId.make("asker"),
    blockedOnThreadId: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    lastProgressAt: null,
    lastNote: null,
    waitUntil: null,
    waitingFor: null,
  });

  it("keeps a machine's last known requests while it reconnects and never reads a failure as none", () => {
    const first = readZenOpenItems({
      machines: [
        {
          environmentId,
          connected: true,
          result: { _tag: "loaded", items: [request(environmentId, "a")], complete: true },
        },
        { environmentId: other, connected: true, result: { _tag: "failed" } },
      ],
      lastKnown: new Map(),
    });
    expect(first.items.map((item) => item.itemId)).toEqual(["a"]);
    expect(first.unknown).toEqual([other]);

    const reconnecting = readZenOpenItems({
      machines: [{ environmentId, connected: false, result: { _tag: "waiting" } }],
      lastKnown: first.lastKnown,
    });
    expect(reconnecting.items.map((item) => item.itemId)).toEqual(["a"]);
    expect(reconnecting.unknown).toEqual([]);

    const failedAfterLoad = readZenOpenItems({
      machines: [{ environmentId, connected: true, result: { _tag: "failed" } }],
      lastKnown: first.lastKnown,
    });
    expect(failedAfterLoad.items.map((item) => item.itemId)).toEqual(["a"]);
    expect(failedAfterLoad.unknown).toEqual([environmentId]);
  });
});
