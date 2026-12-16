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
  const userMessageId = overrides.id ?? MessageId.make(`message:${name}`);
  const run = {
    id,
    threadId,
    userMessageId,
    status: "queued",
    startedAt: null,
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

it("offers an owned T3 job receipt once without crowding out user corrections", () => {
  const intake = makeQueuedMessageIntake();
  const receipt = (
    id: string,
    overrides: Partial<OrchestrationV2ConversationMessage> = {},
  ) =>
    queued(id, {
      id: MessageId.make(`message:t3-job:${id}`),
      creationSource: "server",
      senderThreadId: undefined,
      text: "Job ended",
      attachments: [],
      notification: {
        source: { kind: "command" },
        outcome: "completed",
        summary: "Job ended",
        detail: "Job ended",
      },
      ...overrides,
    });
  const corrections = ["one", "two", "three"].map((id) => queued(id));
  const older = receipt("t3job-111111111111");
  const latest = receipt("t3job-222222222222");
  const invalid = [
    receipt("t3job-333333333333", { createdBy: "user" }),
    receipt("t3job-444444444444", { senderThreadId }),
    receipt("t3job-555555555555", { text: "Unrelated notification text" }),
  ];
  for (const entry of [...corrections, older, latest, ...invalid]) intake.observe(entry.events);
  assert.deepEqual(intake.take(threadId), [...corrections.map(({ id }) => id), latest.id]);
  assert.deepEqual(intake.take(threadId), []);
});
