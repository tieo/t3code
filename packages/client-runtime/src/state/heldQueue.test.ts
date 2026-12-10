import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  deriveHeldQueueSummaryFromRuns,
  formatHeldWaitAge,
  resolveHeldQueuePresentation,
  resolveOutboxShelfTone,
  splitQueuedRuns,
} from "./heldQueue.ts";

function makeRun(
  id: string,
  ordinal: number,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(id),
    threadId: ThreadId.make("thread:1"),
    ordinal,
    providerInstanceId: ProviderInstanceId.make("antigravity-default"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("antigravity-default"),
      model: "gemini-4-neon",
    },
    providerThreadId: null,
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "queued",
    queuePosition: ordinal,
    requestedAt: DateTime.makeUnsafe("2026-12-08T01:40:32.000Z"),
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

const format24 = (iso: string) => {
  const match = iso.match(/T(\d{2}):(\d{2})/);
  return match ? `${match[1]}:${match[2]}` : "";
};

describe("heldQueue selectors", () => {
  const nowMs = Date.parse("2026-12-08T16:40:00.000Z");

  it("splits held and non-held queued runs without dropping either", () => {
    const held = {
      run: makeRun("r1", 1, { queueHeld: true, queueHoldReason: "restart" }),
      text: "held msg",
    };
    const normal = {
      run: makeRun("r2", 2, { queueHeld: false }),
      text: "normal msg",
    };
    const legacyUnheld = {
      run: makeRun("r3", 3),
      text: "normal msg 2",
    };
    const result = splitQueuedRuns([held, normal, legacyUnheld]);
    expect(result.heldRuns).toEqual([held]);
    expect(result.unheldQueuedRuns).toEqual([normal, legacyUnheld]);
  });

  it("names when a provider failure hold is sent again on its own", () => {
    const summary = deriveHeldQueueSummaryFromRuns({
      heldRuns: [
        {
          run: makeRun("r1", 1, {
            queueHeld: true,
            queueHoldReason: "failure",
            queueRetryAt: DateTime.makeUnsafe("2026-12-08T02:01:00.000Z"),
          }),
          text: "waiting",
        },
      ],
    });
    expect(summary?.retryAt).toBe("2026-12-08T02:01:00.000Z");
    // A message that waits on something else keeps the whole queue from going out on its own.
    const mixed = deriveHeldQueueSummaryFromRuns({
      heldRuns: [
        {
          run: makeRun("r1", 1, {
            queueHeld: true,
            queueHoldReason: "failure",
            queueRetryAt: DateTime.makeUnsafe("2026-12-08T02:01:00.000Z"),
          }),
          text: "waiting",
        },
        {
          run: makeRun("r2", 2, { queueHeld: true, queueHoldReason: "usageLimit" }),
          text: "limited",
        },
      ],
    });
    expect(mixed?.retryAt).toBeNull();
  });

  it("derives summary with earliest queueHeldAt, first preview, and legacy unknown reason", () => {
    const legacy = deriveHeldQueueSummaryFromRuns({
      heldRuns: [
        {
          run: makeRun("r1", 1, {
            queueHeld: true,
            requestedAt: DateTime.makeUnsafe("2026-12-08T02:00:00.000Z"),
          }),
          text: "  first\nline   message  ",
        },
        {
          run: makeRun("r2", 2, {
            queueHeld: true,
            requestedAt: DateTime.makeUnsafe("2026-12-08T03:00:00.000Z"),
          }),
          text: "second message",
        },
      ],
    });
    expect(legacy).toEqual({
      count: 2,
      earliestHeldAt: "2026-12-08T02:00:00.000Z",
      reason: null,
      firstPreview: "first line message",
      usageLimitResetAt: null,
      retryAt: null,
    });

    const presentation = resolveHeldQueuePresentation({
      summary: legacy!,
      nowMs,
      formatClock: format24,
    });
    expect(presentation.tone).toBe("warning");
    expect(presentation.icon).toBe("inbox");
    expect(presentation.reasonLabel).toBe("Held");
    expect(presentation.sidebarBadge).toBe("2 held");
    expect(presentation.sidebarMeta).toBe("Held · 14h");
    expect(presentation.primaryLabel).toBe("Send all");
    expect(presentation.primaryKind).toBe("send");
  });

  it("formats restart, stop, failure, usageLimit, single, and sending states", () => {
    const restart = resolveHeldQueuePresentation({
      summary: {
        count: 2,
        earliestHeldAt: "2026-12-08T02:07:04.000Z",
        reason: "restart",
        firstPreview: "first queued follow-up message",
        usageLimitResetAt: null,
      },
      nowMs,
      formatClock: format24,
    });
    expect(restart.tone).toBe("warning");
    expect(restart.reasonLabel).toBe("Restarted 02:07");
    expect(restart.sidebarBadge).toBe("2 held");
    expect(restart.sidebarMeta).toBe("Restarted · 14h");
    expect(restart.phoneBadge).toBe("Restarted 02:07 · 14h");
    expect(restart.primaryLabel).toBe("Send all");
    expect(restart.unsentCountLabel).toBe("2 unsent");

    const singleStop = resolveHeldQueuePresentation({
      summary: {
        count: 1,
        earliestHeldAt: "2026-12-08T02:07:04.000Z",
        reason: "stop",
        firstPreview: "one message",
        usageLimitResetAt: null,
      },
      nowMs,
      formatClock: format24,
    });
    expect(singleStop.isMulti).toBe(false);
    expect(singleStop.primaryLabel).toBe("Send");
    expect(singleStop.reasonLabel).toBe("Stopped");
    expect(singleStop.sidebarBadge).toBe("1 held");

    const failure = resolveHeldQueuePresentation({
      summary: {
        count: 2,
        earliestHeldAt: "2026-12-08T02:07:04.000Z",
        reason: "failure",
        firstPreview: "msg",
        usageLimitResetAt: null,
      },
      nowMs,
      formatClock: format24,
    });
    expect(failure.tone).toBe("error");
    expect(failure.icon).toBe("triangle-alert");
    expect(failure.reasonLabel).toBe("Provider failed");
    expect(failure.reasonShort).toBe("Failed");
    expect(failure.sidebarBadge).toBe("Failed · 2");

    const limit = resolveHeldQueuePresentation({
      summary: {
        count: 2,
        earliestHeldAt: "2026-12-08T02:07:04.000Z",
        reason: "usageLimit",
        firstPreview: "msg",
        usageLimitResetAt: "2026-12-08T19:00:00.000Z",
      },
      nowMs,
      formatClock: format24,
    });
    expect(limit.tone).toBe("quiet");
    expect(limit.icon).toBe("clock");
    expect(limit.reasonLabel).toBe("Limit · 19:00");
    expect(limit.reasonShort).toBe("Limit 19:00");
    expect(limit.primaryKind).toBe("switchModel");
    expect(limit.primaryLabel).toBe("Switch model");
    expect(limit.showSecondarySend).toBe(true);
    expect(limit.sidebarBadge).toBe("Limit · 2");
    expect(limit.sidebarMeta).toBe("19:00");

    const sending = resolveHeldQueuePresentation({
      summary: {
        count: 2,
        earliestHeldAt: "2026-12-08T02:07:04.000Z",
        reason: "failure",
        firstPreview: "msg",
        usageLimitResetAt: null,
      },
      isSending: true,
      nowMs,
      formatClock: format24,
    });
    expect(sending.tone).toBe("quiet");
    expect(sending.icon).toBe("loader");
    expect(sending.primaryKind).toBe("sending");
    expect(sending.primaryLabel).toBe("Sending…");
    expect(sending.waitAge).toBeNull();
    expect(sending.sidebarBadge).toBe("Sending");
    expect(sending.sidebarMeta).toBe("2 outgoing");
  });

  it("formats compact wait age and picks highest-severity outbox shelf tone", () => {
    expect(formatHeldWaitAge("2026-12-08T16:39:30.000Z", nowMs)).toBe("<1m");
    expect(formatHeldWaitAge("2026-12-08T16:15:00.000Z", nowMs)).toBe("25m");
    expect(formatHeldWaitAge("2026-12-08T02:40:00.000Z", nowMs)).toBe("14h");
    expect(formatHeldWaitAge("2026-12-06T16:40:00.000Z", nowMs)).toBe("2d");

    expect(
      resolveOutboxShelfTone([
        {
          heldQueue: {
            count: 1,
            earliestHeldAt: null,
            reason: "restart",
            firstPreview: null,
            usageLimitResetAt: null,
          },
        },
        {
          heldQueue: {
            count: 1,
            earliestHeldAt: null,
            reason: "failure",
            firstPreview: null,
            usageLimitResetAt: null,
          },
        },
      ]),
    ).toBe("error");
  });

  it("keeps the outbox shelf quiet while every hold resolves by itself", () => {
    const limited = {
      heldQueue: {
        count: 1,
        earliestHeldAt: null,
        reason: "usageLimit" as const,
        firstPreview: null,
        usageLimitResetAt: null,
      },
    };
    expect(resolveOutboxShelfTone([limited])).toBe("quiet");
    expect(
      resolveOutboxShelfTone([limited, { heldQueue: { ...limited.heldQueue, reason: "stop" } }]),
    ).toBe("warning");
  });
});
