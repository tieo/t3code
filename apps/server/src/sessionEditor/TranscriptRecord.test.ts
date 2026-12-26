import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { timelineOf } from "./TimelineHistory.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  activityField,
  describePlan,
  SessionEditorRecord,
  layer,
  planTranscriptRecord,
  restorePlan,
} from "./TranscriptRecord.ts";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";

const at = DateTime.makeUnsafe("2026-12-10T10:00:00Z");

const message = (id: string, role: "user" | "assistant", text: string) =>
  ({
    id,
    threadId: "thread_1",
    runId: "run_1",
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
    createdBy: { kind: "user" },
    creationSource: { kind: "app" },
  }) as unknown as OrchestrationV2ConversationMessage;

const item = (
  id: string,
  messageId: string,
  type: "user_message" | "assistant_message",
  text: string,
  ordinal: number,
) =>
  ({
    id,
    messageId,
    type,
    text,
    ordinal,
    threadId: "thread_1",
    runId: "run_1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  }) as unknown as OrchestrationV2TurnItem;

const messages = [
  message("m1", "user", "my secret word is PINEAPPLE"),
  message("m2", "assistant", "Noted: PINEAPPLE."),
  message("m3", "user", "unrelated"),
];
const items = [
  item("i1", "m1", "user_message", "my secret word is PINEAPPLE", 1),
  item("i2", "m2", "assistant_message", "Noted: PINEAPPLE.", 2),
  item("i3", "m3", "user_message", "unrelated", 3),
];
const originals = new Map([
  ["u-1", "my secret word is PINEAPPLE"],
  ["a-1", "Noted: PINEAPPLE."],
  ["u-2", "unrelated"],
  ["tool-1", "not a message in T3"],
]);

const plan = (operations: Parameters<typeof planTranscriptRecord>[0]["operations"]) =>
  planTranscriptRecord({
    messages,
    items,
    operations,
    originals,
    now: "2026-12-10T11:00:00.000Z",
    newMessageId: (ordinal) => `m-new-${ordinal}` as OrchestrationV2ConversationMessage["id"],
  });

it("retains settled lifecycle identities in the editor and excludes live work", () => {
  const kinds = ["dynamic_tool", "subagent", "run_interrupt_result", "handoff"] as const;
  const activity = [...kinds, "subagent"].map((type, i) => ({
    ...items[0],
    id: "activity-" + i,
    message: "Stopped",
    prompt: "Task",
    summary: "History",
    result: "Done",
    output: "OK",
    toolName: "read",
    type,
    ordinal: i + 2,
    status: i === kinds.length ? "waiting" : "completed",
  })) as unknown as OrchestrationV2TurnItem[];
  const { rows, texts } = timelineOf({
    runs: [{ id: "run_1", status: "completed", ordinal: 1 }],
    messages,
    turnItems: [items[0], ...activity],
  } as unknown as Parameters<typeof timelineOf>[0]);
  assert.deepEqual(
    rows.slice(1).map((row) => row.itemId),
    activity.slice(0, -1).map((entry) => entry.id),
  );
  assert.isTrue(rows.slice(1).every((row) => row.editable === true));
  const edits = planTranscriptRecord({
    messages,
    items: activity,
    operations: rows.slice(1).map(({ uuid }) => ({ _tag: "edit", uuid, text: "revised" })),
    originals: texts,
    now: "2026-12-10T11:00:00.000Z",
    newMessageId: () => messages[0]!.id,
  });
  assert.deepEqual(
    edits.items.map((row) => activityField(row)?.text),
    kinds.map(() => "revised"),
  );
  assert.deepEqual(
    edits.items.map((row) => row.id),
    activity.slice(0, -1).map((row) => row.id),
  );
  const result = planTranscriptRecord({
    messages,
    items: [items[0]!, ...activity],
    operations: rows.slice(1).map(({ uuid }) => ({ _tag: "delete", uuid })),
    originals: texts,
    now: "2026-12-10T11:00:00.000Z",
    newMessageId: () => messages[0]!.id,
  });
  assert.deepEqual(
    result.deletedTurnItemIds,
    activity.slice(0, -1).map((entry) => entry.id),
  );
  assert.deepEqual(result.deletedMessageIds, []);
  const before = { lineage: "original", messages, items: activity.slice(0, -1) };
  const after = { ...before, items: [] };
  assert.equal(restorePlan(after, before).inserted, kinds.length);
  assert.equal(restorePlan(before, after).deleted, kinds.length);
});

it("edits a thread send in the sender's history without rewriting the delivery receipt", () => {
  const input = { threadId: "other", message: "recorded", mode: "queue" };
  const receipt = { threadId: input.threadId, messageId: "delivery" };
  for (const output of [receipt, JSON.stringify(receipt)]) {
    const sent = {
      ...items[0],
      type: "dynamic_tool",
      toolName: "t3_thread_send",
      input,
      output,
    } as unknown as Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
    const field = activityField(sent);
    assert.equal(field?.text, input.message);
    assert.isTrue(field?.sent);
    assert.deepEqual(field?.set("changed"), {
      ...sent,
      editedMessage: "changed",
      input: { ...input, message: "changed" },
    });
    assert.isFalse(activityField({ ...sent, status: "failed" })?.sent ?? false);
  }
});

it.effect("keeps the active provider selected when an edit marks returning providers stale", () => {
  const threadId = ThreadId.make("thread_1");
  const active = ProviderThreadId.make("current");
  const other = ProviderThreadId.make("returning");
  const updates: OrchestrationV2ProviderThread[] = [];
  const state = {
    thread: { activeProviderThreadId: active },
    providerThreads: [active, other].map((id) => ({
      id,
      appThreadId: threadId,
      ownerNodeId: null,
    })),
  };
  return Effect.gen(function* () {
    const editor = yield* SessionEditorRecord;
    yield* editor.record({ threadId, plan: plan([]), copies: [], rewrittenProviderId: active });
    assert.equal(updates.at(-1)?.id, active);
    assert.isTrue(updates.find((thread) => thread.id === other)?.pendingTranscriptEdit);
    assert.isNotTrue(updates.find((thread) => thread.id === active)?.pendingTranscriptEdit);
  }).pipe(
    Effect.provide(
      layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
            Layer.mock(ProjectionStoreV2)({
              getThreadRecords: () => Effect.succeed(state as never),
            }),
            Layer.mock(EventSinkV2)({
              write: ({ events }) =>
                Effect.sync(() => {
                  for (const event of events)
                    if (event.type === "provider-thread.updated") updates.push(event.payload);
                  return [];
                }),
            }),
          ),
        ),
      ),
    ),
  );
});

describe("planTranscriptRecord", () => {
  it("gives an edited message its new text and an edited mark, on the message and its timeline item", () => {
    const result = plan([{ _tag: "edit", uuid: "u-1", text: "my secret word is MANGO" }]);
    assert.strictEqual(result.edited, 1);
    assert.strictEqual(result.messages[0]!.text, "my secret word is MANGO");
    assert.strictEqual(result.messages[0]!.editedAt, "2026-12-10T11:00:00.000Z");
    const edited = result.items[0] as { text: string; editedAt?: string; messageId: string };
    assert.strictEqual(edited.text, "my secret word is MANGO");
    assert.strictEqual(edited.editedAt, "2026-12-10T11:00:00.000Z");
    assert.strictEqual(edited.messageId, "m1");
  });

  it("keeps the time of an edited message and its turn, and marks the edit apart", () => {
    const result = plan([{ _tag: "edit", uuid: "a-1", text: "Noted: MANGO." }]);
    const message = result.messages[0]!;
    const edited = result.items[0]!;
    assert.deepStrictEqual([message.createdAt, message.updatedAt], [at, at]);
    assert.deepStrictEqual([edited.startedAt, edited.completedAt, edited.updatedAt], [at, at, at]);
    assert.strictEqual(message.editedAt, "2026-12-10T11:00:00.000Z");
  });

  it("dates an inserted message at its anchor, so the turn keeps its duration", () => {
    const result = plan([{ _tag: "insert", afterUuid: "a-1", role: "assistant", text: "added" }]);
    const message = result.messages[0]!;
    assert.deepStrictEqual([message.createdAt, message.updatedAt], [at, at]);
    assert.strictEqual(result.items[0]!.updatedAt, at);
    assert.strictEqual(message.editedAt, "2026-12-10T11:00:00.000Z");
  });

  it("removes a deleted message and its timeline item", () => {
    const result = plan([{ _tag: "delete", uuid: "a-1" }]);
    assert.deepStrictEqual(result.deletedMessageIds as ReadonlyArray<string>, ["m2"]);
    assert.deepStrictEqual(result.deletedTurnItemIds as ReadonlyArray<string>, ["i2"]);
    assert.strictEqual(result.deleted, 1);
  });

  it("adds an inserted message in the anchor's run", () => {
    const result = plan([{ _tag: "insert", afterUuid: "u-1", role: "assistant", text: "added" }]);
    assert.strictEqual(result.inserted, 1);
    assert.strictEqual(result.messages[0]!.role, "assistant");
    assert.strictEqual(result.messages[0]!.runId, "run_1");
    assert.strictEqual((result.items[0] as { type: string }).type, "assistant_message");
  });

  it("finds a message whose provider text leads with a note T3 added, and keeps the note on edit", () => {
    const note = "[T3 Code: sent through tools.]\n\n";
    const result = planTranscriptRecord({
      messages,
      items,
      operations: [{ _tag: "edit", uuid: "u-n", text: `${note}my secret word is MANGO` }],
      originals: new Map([["u-n", `${note}my secret word is PINEAPPLE`]]),
      now: "2026-12-10T11:00:00.000Z",
      newMessageId: () => "n" as OrchestrationV2ConversationMessage["id"],
    });
    assert.strictEqual(result.edited, 1);
    assert.strictEqual(result.messages[0]!.text, "my secret word is MANGO");
  });

  it("counts a change T3 holds no message for as unmatched and touches nothing", () => {
    const result = plan([{ _tag: "delete", uuid: "tool-1" }]);
    assert.strictEqual(result.unmatched, 1);
    assert.strictEqual(result.deleted, 0);
    assert.deepStrictEqual(result.deletedTurnItemIds, []);
  });

  it("resolves two entries with the same text in timeline order", () => {
    const twin = planTranscriptRecord({
      messages: [message("a", "user", "same"), message("b", "user", "same")],
      items: [
        item("ia", "a", "user_message", "same", 1),
        item("ib", "b", "user_message", "same", 2),
      ],
      operations: [
        { _tag: "delete", uuid: "x" },
        { _tag: "delete", uuid: "y" },
      ],
      originals: new Map([
        ["x", "same"],
        ["y", "same"],
      ]),
      now: "2026-12-10T11:00:00.000Z",
      newMessageId: () => "n" as OrchestrationV2ConversationMessage["id"],
    });
    assert.deepStrictEqual(twin.deletedMessageIds as ReadonlyArray<string>, ["a", "b"]);
  });
});

it("targets the actual duplicate by ID, keeps inserts next to a changed anchor and clears sender metadata", () => {
  const result = planTranscriptRecord({
    messages: [
      message("a", "user", "same"),
      {
        ...message("b", "user", "same"),
        senderThreadId: "other" as OrchestrationV2ConversationMessage["threadId"],
      },
      message("c", "assistant", "answer"),
    ],
    items: [
      item("ia", "a", "user_message", "same", 1),
      item("ib", "b", "user_message", "same", 2),
      item("ic", "c", "assistant_message", "answer", 3),
    ],
    operations: [
      { _tag: "edit", uuid: "ib", text: "changed" },
      { _tag: "insert", afterUuid: "ib", role: "assistant", text: "added" },
    ],
    originals: new Map([["ib", "same"]]),
    now: "2026-12-10T11:00:00.000Z",
    newMessageId: () => "n" as OrchestrationV2ConversationMessage["id"],
  });
  assert.equal(result.messages[0]?.id, "b");
  assert.equal(result.messages[1]?.senderThreadId, undefined);
  assert.equal(result.inserted, 1);
  assert.equal(result.items.find((i) => "messageId" in i && i.messageId === "n")?.ordinal, 3);
  assert.equal(result.items.find((i) => i.id === "ic")?.ordinal, 4);
});

it("restoring one edit only republishes changed records", () => {
  const saved = { lineage: "same", messages, items };
  const current = {
    lineage: "same",
    messages: messages.map((m, i) => ({ ...m, text: i === 1 ? "changed" : m.text })),
    items: items.map((item, i) => ({ ...item, ordinal: i === 1 ? 12 : item.ordinal })),
  };
  const result = restorePlan(current, saved);
  assert.deepEqual(result.messages, [messages[1]!]);
  assert.deepEqual(result.items, [items[1]!]);
  assert.equal(result.edited, 1);
});

describe("describePlan", () => {
  it("names each change by its place in the conversation before it", () => {
    const changes = describePlan(
      { messages, items },
      plan([
        { _tag: "edit", uuid: "a-1", text: "Noted: MANGO." },
        { _tag: "delete", uuid: "u-2" },
        { _tag: "insert", afterUuid: "u-1", role: "assistant", text: "added" },
      ]),
    );
    assert.deepStrictEqual(changes, [
      {
        _tag: "inserted",
        role: "assistant",
        anchor: { role: "user", number: 1 },
        after: "added",
      },
      {
        _tag: "edited",
        place: { role: "assistant", number: 1 },
        before: "Noted: PINEAPPLE.",
        after: "Noted: MANGO.",
      },
      { _tag: "deleted", place: { role: "user", number: 2 }, before: "unrelated" },
    ]);
  });
});
