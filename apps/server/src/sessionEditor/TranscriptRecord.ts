import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Equal from "effect/Equal";

import type { EditorProjection } from "./TimelineHistory.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  messageFromHistoryTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TranscriptEdit,
} from "@t3tools/contracts/orchestrationV2";
import {
  SessionEditorError,
  type SessionEditorChangePlace,
  type SessionEditorCopyChange,
  type SessionEditorOperation,
} from "@t3tools/contracts/sessionEditor";

type MessageItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" | "assistant_message" }
>;

export interface TranscriptRecordPlan {
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly deletedMessageIds: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>;
  readonly deletedTurnItemIds: ReadonlyArray<OrchestrationV2TurnItem["id"]>;
  readonly edited: number;
  readonly inserted: number;
  readonly deleted: number;
  readonly unmatched: number;
}

const isMessageItem = (item: OrchestrationV2TurnItem): item is MessageItem =>
  item.type === "user_message" || item.type === "assistant_message";

// Only the historical payload changes. Delivery receipts, child identities,
// execution status and filesystem evidence remain authoritative.
export function activityField(item: OrchestrationV2TurnItem) {
  function field(text: string, set: (value: string) => OrchestrationV2TurnItem) {
    return { text, set, sent: false };
  }
  switch (item.type) {
    case "compaction":
    case "handoff":
      return field(item.summary ?? "", (summary) => ({ ...item, summary }));
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return field(item.message, (message) => ({ ...item, message }));
    case "command_execution":
      return field(item.input, (input) => ({ ...item, input }));
    case "proposed_plan":
      return field(item.markdown, (markdown) => ({ ...item, markdown }));
    case "subagent":
      return item.result != null
        ? field(item.result, (result) => ({ ...item, result }))
        : field(item.prompt, (prompt) => ({ ...item, prompt }));
    case "notification":
      return field(item.detail ?? "", (detail) => ({ ...item, detail }));
    case "dynamic_tool": {
      const tool = resolveT3McpToolId(item.toolName);
      if (tool === "t3_thread_send" || tool === "t3_thread_send_attachments") {
        const { input } = item;
        if (
          !input ||
          typeof input !== "object" ||
          !("message" in input) ||
          typeof input.message !== "string" ||
          !("threadId" in input)
        )
          return undefined;
        const receipt = compactDynamicToolOutput(item.output);
        return {
          ...field(input.message, (message) => ({
            ...item,
            input: { ...input, message },
            editedMessage: message,
          })),
          sent:
            item.status === "completed" &&
            !item.toolNonExecutionKind &&
            !!receipt?.messageId &&
            !receipt.isError &&
            receipt.threadId === input.threadId,
        };
      }
      const sent = sentMessageFromToolItem(item);
      if (sent !== undefined)
        return { ...field(sent, (editedMessage) => ({ ...item, editedMessage })), sent: true };
      if (typeof item.output === "string")
        return field(item.output, (output) => ({ ...item, output }));
      return undefined;
    }
    default:
      return undefined;
  }
}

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
  const byId = new Map(input.items.map((item) => [String(item.id), item]));
  const insertedAfter = new Map<string, MessageItem[]>();
  const itemByMessage = new Map<string, MessageItem>();
  for (const item of input.items) {
    if (isMessageItem(item)) itemByMessage.set(item.messageId, item);
  }
  const known = new Map(input.messages.map((message) => [message.id, message]));
  for (const item of itemByMessage.values()) {
    if (known.has(item.messageId)) continue;
    const message = messageFromHistoryTurnItem(item);
    if (message) known.set(message.id, message);
  }
  const orderedCandidates = () =>
    [...known.values()]
      .filter((message) => message.role !== "system" && itemByMessage.has(message.id))
      .toSorted((a, b) => itemByMessage.get(a.id)!.ordinal - itemByMessage.get(b.id)!.ordinal);
  let candidates: ReturnType<typeof orderedCandidates> | undefined;
  // The provider file holds what the agent was sent, which can lead the message T3 shows with a
  // note T3 added (a message that came through T3's tools); that lead stays on an edit.
  const find = (uuid: string, claim: boolean) => {
    const original = input.originals.get(uuid);
    if (original === undefined) return undefined;
    const target = byId.get(uuid);
    let message: OrchestrationV2ConversationMessage | undefined;
    if (target && isMessageItem(target)) {
      message = known.get(target.messageId);
      if (
        !message ||
        message.role === "system" ||
        !original.endsWith(message.text) ||
        (message.text === "" && original !== "")
      )
        return undefined;
    } else {
      candidates ??= orderedCandidates();
      message =
        candidates.find((candidate) => !claimed.has(candidate.id) && candidate.text === original) ??
        candidates.find(
          (candidate) =>
            !claimed.has(candidate.id) &&
            candidate.text !== "" &&
            original.endsWith(candidate.text),
        );
    }
    if (message !== undefined && claim) claimed.add(message.id);
    return message === undefined
      ? undefined
      : { message, lead: original.slice(0, original.length - message.text.length) };
  };

  const changedMessages = new Map<string, OrchestrationV2ConversationMessage>();
  const changedItems = new Map<string, OrchestrationV2TurnItem>();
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
        const source = byId.get(operation.uuid);
        const field = source && activityField(source);
        if (source && field) {
          changedItems.set(source.id, { ...field.set(operation.text), editedAt: input.now });
          edited++;
          break;
        }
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
        // An edit keeps the message's own times: clients show updatedAt as the message time and
        // measure the turn with it. editedAt alone records the edit.
        changedMessages.set(message.id, { ...message, text, editedAt: input.now });
        const { textOmitted: _omitted, ...rest } = item;
        changedItems.set(item.id, { ...rest, text, editedAt: input.now } as MessageItem);
        edited += 1;
        break;
      }
      case "delete": {
        const source = byId.get(operation.uuid);
        if (source && !isMessageItem(source)) {
          deletedTurnItemIds.push(source.id);
          deleted++;
          break;
        }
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
        // An inserted message takes its anchor's time, so the turn keeps its duration.
        const at = anchor.updatedAt;
        changedMessages.set(id, {
          threadId: anchor.threadId,
          runId: anchor.runId,
          nodeId: anchor.nodeId,
          createdBy: operation.role === "user" ? "user" : "agent",
          creationSource: "server",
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
          ordinal: anchorItem.ordinal + 1,
          status: "completed" as const,
          title: null,
          startedAt: anchorItem.startedAt ?? at,
          completedAt: anchorItem.completedAt ?? at,
          updatedAt: at,
          messageId: id,
          text: operation.text,
          editedAt: input.now,
        };
        const added: MessageItem =
          operation.role === "user"
            ? {
                ...base,
                type: "user_message",
                createdBy: "user",
                creationSource: "server",
                attachments: [],
                inputIntent: "turn_start",
              }
            : { ...base, type: "assistant_message", streaming: false };
        insertedAfter.set(anchorItem.id, [...(insertedAfter.get(anchorItem.id) ?? []), added]);
        inserted += 1;
        break;
      }
    }
  }
  if (insertedAfter.size) {
    // Preserve the gaps reserved at run boundaries. Move only collisions within the run.
    const removed = new Set(deletedTurnItemIds);
    const next = new Map<string | null, number>();
    for (const item of input.items.toSorted((a, b) => a.ordinal - b.ordinal)) {
      if (removed.has(item.id)) continue;
      let position = Math.max(item.ordinal, next.get(item.runId) ?? 0);
      if (position !== item.ordinal)
        changedItems.set(item.id, { ...(changedItems.get(item.id) ?? item), ordinal: position });
      for (const added of insertedAfter.get(item.id) ?? []) {
        changedItems.set(added.id, { ...added, ordinal: ++position });
      }
      next.set(item.runId, position + 1);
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

const CHANGE_TEXT_CAP = 600;
const cut = (text: string) =>
  text.length > CHANGE_TEXT_CAP ? `${text.slice(0, CHANGE_TEXT_CAP)}…` : text;

/** Names what a plan changes, by place in the conversation as it was before the change. */
export function describePlan(
  before: {
    readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  },
  plan: TranscriptRecordPlan,
): SessionEditorCopyChange[] {
  const messages = new Map(before.messages.map((message) => [message.id, message]));
  const ordered = before.items.toSorted((a, b) => a.ordinal - b.ordinal);
  const places = new Map<string, SessionEditorChangePlace>();
  const counts = { user: 0, assistant: 0, activity: 0 };
  for (const item of ordered) {
    const role =
      item.type === "user_message"
        ? "user"
        : item.type === "assistant_message"
          ? "assistant"
          : "activity";
    places.set(item.id, { role, number: ++counts[role] });
  }
  const planned = new Map(plan.messages.map((message) => [message.id, message]));
  const textIn =
    (source: ReadonlyMap<string, OrchestrationV2ConversationMessage>) =>
    (item: OrchestrationV2TurnItem) =>
      isMessageItem(item)
        ? (source.get(item.messageId)?.text ?? item.text)
        : (activityField(item)?.text ?? "");
  const textOf = textIn(messages);
  const newTextOf = textIn(planned);
  const byId = new Map(ordered.map((item) => [String(item.id), item]));
  const changes: Array<{ readonly at: number; readonly change: SessionEditorCopyChange }> = [];
  for (const item of plan.items) {
    const old = byId.get(item.id);
    if (old) {
      const was = textOf(old);
      const now = newTextOf(item);
      if (was !== now)
        changes.push({
          at: old.ordinal,
          change: { _tag: "edited", place: places.get(old.id)!, before: cut(was), after: cut(now) },
        });
    } else if (isMessageItem(item)) {
      const anchor = byId.get(String(item.id).split(":inserted:")[0] ?? "");
      changes.push({
        at: (anchor?.ordinal ?? item.ordinal) + 0.5,
        change: {
          _tag: "inserted",
          role: item.type === "user_message" ? "user" : "assistant",
          anchor: anchor ? places.get(anchor.id)! : null,
          after: cut(newTextOf(item)),
        },
      });
    }
  }
  for (const id of plan.deletedTurnItemIds) {
    const old = byId.get(id);
    if (old)
      changes.push({
        at: old.ordinal,
        change: { _tag: "deleted", place: places.get(old.id)!, before: cut(textOf(old)) },
      });
  }
  return changes.toSorted((a, b) => a.at - b.at).map(({ change }) => change);
}

export interface TranscriptSnapshot {
  readonly lineage: string;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
}

export function restorePlan(
  current: TranscriptSnapshot,
  saved: TranscriptSnapshot,
): TranscriptRecordPlan {
  const previousItems = new Map(current.items.map((item) => [item.id, item]));
  const previousMessages = new Map(current.messages.map((message) => [message.id, message]));
  const items = saved.items.filter((item) => !Equal.equals(previousItems.get(item.id), item));
  const messages = saved.messages.filter(
    (message) => !Equal.equals(previousMessages.get(message.id), message),
  );
  const inserted = items.filter((item) => !previousItems.has(item.id)).length;
  const savedIds = new Set(saved.items.map((item) => item.id));
  const savedMessages = new Set(saved.messages.map((message) => message.id));
  const deletedMessageIds = current.messages
    .filter((m) => !savedMessages.has(m.id))
    .map((m) => m.id);
  const deletedTurnItemIds = current.items
    .filter((item) => !savedIds.has(item.id))
    .map((item) => item.id);
  return {
    messages,
    items,
    deletedMessageIds,
    deletedTurnItemIds,
    edited: items.length - inserted,
    deleted: deletedTurnItemIds.length,
    inserted,
    unmatched: 0,
  };
}

export function pendingEditIds(thread: OrchestrationV2ProviderThread, plan: TranscriptRecordPlan) {
  const ids = new Set(thread.pendingTranscriptEdit ? thread.pendingTranscriptEditItemIds : []);
  for (const item of plan.items) {
    if ("editedAt" in item && item.editedAt) ids.add(item.id);
    else ids.delete(item.id);
  }
  for (const id of plan.deletedTurnItemIds) ids.delete(id);
  return ids;
}

interface RecordInput {
  readonly commandId?: CommandId;
  readonly threadId: ThreadId;
  readonly plan: TranscriptRecordPlan;
  readonly copies: ReadonlyArray<{ readonly id: string; readonly sizeBytes: number }>;
  readonly rewrittenProviderId?: OrchestrationV2ProviderThread["id"];
}
export class SessionEditorRecord extends Context.Service<
  SessionEditorRecord,
  {
    readonly prepare: (
      state: EditorProjection,
      operations: readonly SessionEditorOperation[],
      originals: ReadonlyMap<string, string>,
    ) => Effect.Effect<TranscriptRecordPlan, SessionEditorError>;
    /** Writes the changes of one applied edit into the thread's own record. */
    readonly record: (input: RecordInput) => Effect.Effect<OrchestrationV2TranscriptEdit | null>;
  }
>()("t3/sessionEditor/TranscriptRecord/SessionEditorRecord") {}

const make = Effect.gen(function* () {
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const prepare = Effect.fn("SessionEditorRecord.prepare")(function* (
    state: EditorProjection,
    operations: readonly SessionEditorOperation[],
    originals: ReadonlyMap<string, string>,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const seed = yield* ids.allocate
      .message({ threadId: state.thread.id, ordinal: state.messages.length })
      .pipe(
        Effect.mapError(
          (cause) =>
            new SessionEditorError({
              reason: "failed",
              detail: "Could not allocate a message ID.",
              cause,
            }),
        ),
      );
    return planTranscriptRecord({
      messages: state.messages,
      items: state.turnItems,
      operations,
      originals,
      now,
      newMessageId: (ordinal) => `${seed}:edit-${ordinal}` as typeof seed,
    });
  });

  const record = Effect.fn("SessionEditorRecord.record")(
    function* (input: RecordInput) {
      const state = yield* projection.getThreadRecords(input.threadId, ["providerThreads"]);
      const nowDate = yield* DateTime.now;
      const now = DateTime.formatIso(nowDate);
      const plan = input.plan;
      const commandId =
        input.commandId ?? CommandId.make(`server:session-editor-record:${input.threadId}:${now}`);
      const base = { threadId: input.threadId, occurredAt: nowDate } as const;
      const events: Array<OrchestrationV2DomainEvent> = [];
      const newEvent = () => ids.allocate.event({ threadId: input.threadId, commandId });
      // Each provider-thread.updated selects its provider in both projections. Publish the
      // active one last so marking returning providers stale keeps History on the edited file.
      const active = state.providerThreads.find(
        (thread) => thread.id === state.thread.activeProviderThreadId,
      );
      const updates = state.providerThreads.filter(
        (thread) =>
          thread !== active &&
          thread.id !== input.rewrittenProviderId &&
          thread.ownerNodeId === null &&
          thread.appThreadId === input.threadId,
      );
      if (
        active &&
        active.appThreadId === input.threadId &&
        active.ownerNodeId === null &&
        (updates.length || active.id !== input.rewrittenProviderId)
      )
        updates.push(active);
      for (const thread of updates) {
        events.push({
          ...base,
          id: yield* newEvent(),
          type: "provider-thread.updated",
          driver: thread.driver,
          providerInstanceId: thread.providerInstanceId,
          payload: {
            ...thread,
            ...(thread.id === input.rewrittenProviderId
              ? {}
              : {
                  pendingTranscriptEdit: true,
                  pendingTranscriptEditItemIds: [...pendingEditIds(thread, plan)],
                }),
            updatedAt: nowDate,
          },
        });
      }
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
    // The writer surfaces the failed transaction with its recovery copy and reports it once.
    (effect) => effect.pipe(Effect.orElseSucceed(() => null)),
  );

  return SessionEditorRecord.of({ prepare, record });
});

export const layer = Layer.effect(SessionEditorRecord, make);
