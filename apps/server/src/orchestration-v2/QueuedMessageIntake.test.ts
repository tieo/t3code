import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { makeQueuedMessageIntake } from "./QueuedMessageIntake.ts";

const threadId = ThreadId.make("active-owner");
const senderThreadId = ThreadId.make("relay-sender");
const occurredAt = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

function queued(
  name: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
  held = false,
) {
  const id = RunId.make(name);
  const userMessageId = MessageId.make(`message:${name}`);
  const run = {
    id,
    threadId,
    userMessageId,
    status: "queued",
    ...(held ? { queueHeld: true, queueHoldReason: "restart" } : {}),
  } as OrchestrationV2Run;
  const message = {
    id: userMessageId,
    threadId,
    runId: id,
    role: "user",
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId,
    ...overrides,
  } as OrchestrationV2ConversationMessage;
  return {
    id,
    run,
    events: [
      { id: EventId.make(`run:${name}`), threadId, occurredAt, type: "run.created", payload: run },
      {
        id: EventId.make(`message:${name}`),
        threadId,
        occurredAt,
        type: "message.updated",
        payload: message,
      },
    ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>,
  };
}

it("offers the current correction and parallel work once and ignores holds and automatic receipts", () => {
  const intake = makeQueuedMessageIntake();
  const correction = queued("correction");
  const parallel = queued("independent-work");
  const held = queued("held", {}, true);
  const old = queued("automatic-receipt", {
    notification: { source: { kind: "command" }, outcome: "completed", summary: "Old job result" },
  });
  const own = queued("self-relay", { senderThreadId: threadId });
  intake.observe([
    ...correction.events,
    ...old.events,
    ...held.events,
    ...parallel.events,
    ...own.events,
  ]);
  assert.deepEqual(intake.take(ThreadId.make("other-thread")), []);
  assert.deepEqual(intake.take(threadId), [correction.id, parallel.id]);
  assert.deepEqual(intake.take(threadId), []);
});

it("limits checkpoint intake and drops a queued message when it is held", () => {
  const intake = makeQueuedMessageIntake();
  const entries = ["first", "second", "third", "fourth"].map((id) => queued(id));
  for (const entry of entries) intake.observe(entry.events);
  intake.observe([
    {
      id: EventId.make("hold:third"),
      threadId,
      occurredAt,
      type: "run.updated",
      payload: { ...entries[2]!.run, queueHeld: true, queueHoldReason: "restart" },
    },
  ]);
  assert.deepEqual(intake.take(threadId), [entries[1]!.id, entries[3]!.id]);
});

it("only consumes queue entries confirmed by a partial queue read", () => {
  const intake = makeQueuedMessageIntake();
  const first = queued("partial-first");
  const second = queued("partial-second");
  intake.observe([...first.events, ...second.events]);
  assert.deepEqual(intake.take(threadId, [first.id]), [first.id]);
  assert.deepEqual(intake.take(threadId), [second.id]);
});
