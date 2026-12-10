import {
  CommandId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TranscriptEdit,
  type SessionEditorOperation,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

type MessageItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" | "assistant_message" }
>;

export interface TranscriptRecordPlan {
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly items: ReadonlyArray<MessageItem>;
  readonly deletedMessageIds: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>;
  readonly deletedTurnItemIds: ReadonlyArray<OrchestrationV2TurnItem["id"]>;
  readonly edited: number;
  readonly inserted: number;
  readonly deleted: number;
  readonly unmatched: number;
}

const isMessageItem = (item: OrchestrationV2TurnItem): item is MessageItem =>
  item.type === "user_message" || item.type === "assistant_message";

/**
 * T3's messages carry no provider uuid, so each changed provider entry is found by the text it had
 * before the write. Two entries with identical text resolve in timeline order; an entry T3 holds no
 * message for (a tool call, a pre-import message) counts as unmatched.
 */
export function planTranscriptRecord(input: {
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly operations: ReadonlyArray<SessionEditorOperation>;
  /** The text each referenced provider entry had before the write. */
  readonly originals: ReadonlyMap<string, string>;
  readonly now: string;
  readonly newMessageId: (ordinal: number) => OrchestrationV2ConversationMessage["id"];
}): TranscriptRecordPlan {
  const claimed = new Set<string>();
  const itemByMessage = new Map<string, MessageItem>();
  for (const item of input.items) {
    if (isMessageItem(item)) itemByMessage.set(item.messageId, item);
  }
  const candidates = input.messages
    .filter((message) => message.role !== "system" && itemByMessage.has(message.id))
    .toSorted((a, b) => itemByMessage.get(a.id)!.ordinal - itemByMessage.get(b.id)!.ordinal);
  // The provider file holds what the agent was sent, which can lead the message T3 shows with a
  // note T3 added (a message that came through T3's tools); that lead stays on an edit.
  const find = (uuid: string, claim: boolean) => {
    const original = input.originals.get(uuid);
    if (original === undefined) return undefined;
    const open = candidates.filter((candidate) => !claimed.has(candidate.id));
    const message =
      open.find((candidate) => candidate.text === original) ??
      open.find((candidate) => candidate.text !== "" && original.endsWith(candidate.text));
    if (message !== undefined && claim) claimed.add(message.id);
    return message === undefined
      ? undefined
      : { message, lead: original.slice(0, original.length - message.text.length) };
  };

  const changedMessages = new Map<string, OrchestrationV2ConversationMessage>();
  const changedItems = new Map<string, MessageItem>();
  const deletedMessageIds: Array<OrchestrationV2ConversationMessage["id"]> = [];
  const deletedTurnItemIds: Array<OrchestrationV2TurnItem["id"]> = [];
  let edited = 0;
  let inserted = 0;
  let deleted = 0;
  let unmatched = 0;
  let ordinal = input.messages.length;

  for (const operation of input.operations) {
    switch (operation._tag) {
      case "edit": {
        const found = find(operation.uuid, true);
        if (found === undefined) {
          unmatched += 1;
          break;
        }
        const { message, lead } = found;
        const text = operation.text.startsWith(lead)
          ? operation.text.slice(lead.length)
          : operation.text;
        const item = itemByMessage.get(message.id)!;
        changedMessages.set(message.id, {
          ...message,
          text,
          editedAt: input.now,
          updatedAt: DateTime.makeUnsafe(input.now),
        });
        const { textOmitted: _omitted, ...rest } = item;
        changedItems.set(item.id, {
          ...rest,
          text,
          editedAt: input.now,
          updatedAt: DateTime.makeUnsafe(input.now),
        } as MessageItem);
        edited += 1;
        break;
      }
      case "delete": {
        const message = find(operation.uuid, true)?.message;
        if (message === undefined) {
          unmatched += 1;
          break;
        }
        deletedMessageIds.push(message.id);
        deletedTurnItemIds.push(itemByMessage.get(message.id)!.id);
        deleted += 1;
        break;
      }
      case "insert": {
        const anchor = find(operation.afterUuid, false)?.message;
        const anchorItem = anchor === undefined ? undefined : itemByMessage.get(anchor.id);
        if (anchor === undefined || anchorItem === undefined) {
          unmatched += 1;
          break;
        }
        ordinal += 1;
        const id = input.newMessageId(ordinal);
        const at = DateTime.makeUnsafe(input.now);
        changedMessages.set(id, {
          ...anchor,
          id,
          role: operation.role,
          text: operation.text,
          editedAt: input.now,
          createdAt: at,
          updatedAt: at,
          streaming: false,
          attachments: [],
        });
        const base = {
          id: `${anchorItem.id}:inserted:${id}` as OrchestrationV2TurnItem["id"],
          threadId: anchorItem.threadId,
          runId: anchorItem.runId,
          nodeId: anchorItem.nodeId,
          providerThreadId: anchorItem.providerThreadId,
          providerTurnId: anchorItem.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed" as const,
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
          messageId: id,
          text: operation.text,
          editedAt: input.now,
          createdBy: anchor.createdBy,
          creationSource: anchor.creationSource,
        };
        changedItems.set(
          base.id,
          operation.role === "user"
            ? ({
                ...base,
                type: "user_message",
                attachments: [],
                inputIntent: "turn_start",
              } as unknown as MessageItem)
            : ({
                ...base,
                type: "assistant_message",
                streaming: false,
              } as unknown as MessageItem),
        );
        inserted += 1;
        break;
      }
    }
  }
  return {
    messages: [...changedMessages.values()],
    items: [...changedItems.values()],
    deletedMessageIds,
    deletedTurnItemIds,
    edited,
    inserted,
    deleted,
    unmatched,
  };
}

export class SessionEditorRecord extends Context.Service<
  SessionEditorRecord,
  {
    /** Writes the changes of one applied edit into the thread's own record. */
    readonly record: (input: {
      readonly threadId: ThreadId;
      readonly operations: ReadonlyArray<SessionEditorOperation>;
      readonly originals: ReadonlyMap<string, string>;
      readonly copies: ReadonlyArray<{ readonly id: string; readonly sizeBytes: number }>;
    }) => Effect.Effect<OrchestrationV2TranscriptEdit | null>;
  }
>()("t3/sessionEditor/TranscriptRecord/SessionEditorRecord") {}

const make = Effect.gen(function* () {
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const record = Effect.fn("SessionEditorRecord.record")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly operations: ReadonlyArray<SessionEditorOperation>;
      readonly originals: ReadonlyMap<string, string>;
      readonly copies: ReadonlyArray<{ readonly id: string; readonly sizeBytes: number }>;
    }) {
      const state = yield* projection.getThreadProjection(input.threadId);
      const nowDate = yield* DateTime.now;
      const now = DateTime.formatIso(nowDate);
      const messageIdSeed = yield* ids.allocate.message({
        threadId: input.threadId,
        ordinal: state.messages.length,
      });
      const plan = planTranscriptRecord({
        messages: state.messages,
        items: state.turnItems,
        operations: input.operations,
        originals: input.originals,
        now,
        newMessageId: (ordinal) => `${messageIdSeed}:edit-${ordinal}` as typeof messageIdSeed,
      });
      const commandId = CommandId.make(`server:session-editor-record:${input.threadId}:${now}`);
      const base = { threadId: input.threadId, occurredAt: nowDate } as const;
      const events: Array<OrchestrationV2DomainEvent> = [];
      const newEvent = () => ids.allocate.event({ threadId: input.threadId, commandId });
      for (const payload of plan.messages) {
        events.push({ ...base, id: yield* newEvent(), type: "message.updated", payload });
      }
      for (const payload of plan.items) {
        events.push({ ...base, id: yield* newEvent(), type: "turn-item.updated", payload });
      }
      const payload: OrchestrationV2TranscriptEdit = {
        id: commandId,
        threadId: input.threadId,
        editedAt: now as OrchestrationV2TranscriptEdit["editedAt"],
        edited: plan.edited,
        inserted: plan.inserted,
        deleted: plan.deleted,
        unmatched: plan.unmatched,
        copies: input.copies.map((copy) => ({
          id: copy.id as OrchestrationV2TranscriptEdit["copies"][number]["id"],
          sizeBytes: copy.sizeBytes as OrchestrationV2TranscriptEdit["copies"][number]["sizeBytes"],
        })),
        deletedTurnItemIds: plan.deletedTurnItemIds,
        deletedMessageIds: plan.deletedMessageIds,
      };
      events.push({ ...base, id: yield* newEvent(), type: "transcript.edited", payload });
      yield* sink.write({ commandId, events });
      return payload;
    },
    // The provider file is already written; a failed record must not fail the apply, but it is logged.
    (effect, input) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logError("session-editor.record-failed", { threadId: input.threadId, cause }).pipe(
            Effect.as(null),
          ),
        ),
      ),
  );

  return SessionEditorRecord.of({ record });
});

export const layer = Layer.effect(SessionEditorRecord, make);
