import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  nextOversizedRecoveryLevel,
  oversizedRecoveryLevelOf,
  oversizedRecoveryPlan,
  oversizedRecoveryPrompt,
} from "./oversizedRecovery.ts";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

const message = (
  ordinal: number,
  type: "user_message" | "assistant_message",
  text: string,
  messageId = `message:${ordinal}`,
) =>
  ({
    id: `item:${ordinal}`,
    ordinal,
    type,
    text,
    messageId,
    threadId: "thread:1",
    runId: `run:${ordinal}`,
    providerThreadId: null,
    status: "completed",
  }) as unknown as OrchestrationV2TurnItem;

const conversation = [
  message(1, "user_message", "first question"),
  message(2, "assistant_message", "first answer"),
  message(3, "user_message", "second question"),
];

it("steps from a digest to the latest request alone, then stops", () => {
  assert.equal(nextOversizedRecoveryLevel("message:1"), 1);
  assert.equal(nextOversizedRecoveryLevel("oversized-recover:1:thread:1:run:3"), 2);
  assert.equal(nextOversizedRecoveryLevel("oversized-recover:2:thread:1:run:4"), null);
  assert.equal(oversizedRecoveryLevelOf("message:oversized-recover:1:"), 0);
});

it("level 1 carries the earlier text and the request, level 2 only the request", () => {
  const digest = oversizedRecoveryPrompt(1, conversation);
  assert.include(digest ?? "", "first question");
  assert.include(digest ?? "", "first answer");
  assert.include(digest ?? "", "Request:\nsecond question");
  const bare = oversizedRecoveryPrompt(2, conversation);
  assert.notInclude(bare ?? "", "first answer");
  assert.include(bare ?? "", "Request:\nsecond question");
});

it("skips its own earlier prompts when it carries the request over", () => {
  const items = [
    ...conversation,
    message(4, "user_message", "recovery prompt", "oversized-recover:1:thread:1:run:3"),
  ];
  assert.include(oversizedRecoveryPrompt(2, items) ?? "", "Request:\nsecond question");
});

it("shortens a request past the cap and answers null without a request", () => {
  const long = oversizedRecoveryPrompt(2, [message(1, "user_message", "x".repeat(40_000))]);
  assert.isBelow(long?.length ?? Infinity, 17_000);
  assert.include(long ?? "", "[request shortened]");
  assert.isNull(oversizedRecoveryPrompt(1, [message(1, "assistant_message", "hi")]));
});

const TOO_LARGE = "Request too large (max 32MB). Accumulated images and attachments.";
const T0 = DateTime.makeUnsafe(Date.parse("2026-12-17T10:00:00.000Z"));

const run = (ordinal: number, status: string, userMessageId: string) =>
  ({
    id: `run:${ordinal}`,
    ordinal,
    status,
    userMessageId,
    rootNodeId: `node:${ordinal}`,
    startedAt: DateTime.add(T0, { minutes: ordinal }),
    completedAt: DateTime.add(T0, { minutes: ordinal, seconds: 30 }),
    ...(userMessageId.startsWith("oversized-recover:") ? { freshContext: true } : {}),
  }) as unknown as OrchestrationV2Run;

const failure = (ordinal: number, message = TOO_LARGE) =>
  ({
    id: `item:error:${ordinal}`,
    ordinal: ordinal + 0.5,
    type: "error",
    status: "failed",
    runId: `run:${ordinal}`,
    nodeId: `node:${ordinal}`,
    updatedAt: DateTime.add(T0, { minutes: ordinal, seconds: 20 }),
    failure: { class: "provider_error", message, code: null, retryable: false },
  }) as unknown as OrchestrationV2TurnItem;

const plan = (input: {
  runs: ReadonlyArray<OrchestrationV2Run>;
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  archived?: boolean;
  stopRequested?: boolean;
}) =>
  oversizedRecoveryPlan({
    thread: {
      id: "thread:1" as never,
      archivedAt: input.archived === true ? T0 : null,
      deletedAt: null,
      settledOverride: null,
      snoozedUntil: null,
    },
    runs: input.runs,
    runtimeRequests: [],
    turnItems: input.turnItems,
    stopRequested: input.stopRequested ?? false,
    now: T0,
  });

it("plans a fresh session with a digest for a thread that failed as too large", () => {
  const result = plan({
    runs: [run(1, "completed", "message:1"), run(3, "failed", "message:3")],
    turnItems: [...conversation, failure(3)],
  });
  assert.equal(result?.type, "dispatch");
  if (result?.type !== "dispatch" || result.command.type !== "message.dispatch") return;
  assert.equal(result.command.freshContext, true);
  assert.equal(result.command.commandId, "oversized-recover:1:thread:1:run:3");
  assert.include(result.command.text, "first answer");
});

it("keeps the original conversation when the recovery run fails too, then gives up", () => {
  const second = plan({
    runs: [run(3, "failed", "message:3"), run(4, "failed", "oversized-recover:1:thread:1:run:3")],
    turnItems: [
      ...conversation,
      message(4, "user_message", "digest", "oversized-recover:1:thread:1:run:3"),
      failure(4),
    ],
  });
  assert.equal(second?.type, "dispatch");
  if (second?.type === "dispatch" && second.command.type === "message.dispatch") {
    assert.equal(second.command.commandId, "oversized-recover:2:thread:1:run:4");
    assert.include(second.command.text, "Request:\nsecond question");
    assert.notInclude(second.command.text, "first answer");
  }
  const last = plan({
    runs: [run(5, "failed", "oversized-recover:2:thread:1:run:4")],
    turnItems: [failure(5)],
  });
  assert.deepEqual(last, { type: "give-up", runId: "run:5" });
});

it("plans nothing after a user Stop, another failure, an archived thread or a Stop that raced", () => {
  const items = [...conversation, failure(3)];
  assert.isNull(plan({ runs: [run(3, "interrupted", "message:3")], turnItems: items }));
  assert.isNull(
    plan({
      runs: [run(3, "failed", "message:3")],
      turnItems: [...conversation, failure(3, "Network down")],
    }),
  );
  assert.isNull(plan({ runs: [run(3, "failed", "message:3")], turnItems: items, archived: true }));
  assert.isNull(
    plan({ runs: [run(3, "failed", "message:3")], turnItems: items, stopRequested: true }),
  );
});
