// oxlint-disable effecttsgo/node-builtin-import -- Snapshot writes share the provider file transaction.
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  handoffCoverage,
  historicalMessage,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import { quoteSlashCommands } from "../orchestration-v2/ContextHandoffDelivery.ts";
import { turnItemsSinceContextBoundary } from "../orchestration-v2/contextBoundary.ts";
import { forEachLine } from "./transcriptEdit.ts";
import {
  activityField,
  pendingEditIds,
  type TranscriptRecordPlan,
  type TranscriptSnapshot,
} from "./TranscriptRecord.ts";
import {
  isOrchestrationV2WorkActive,
  messageFromHistoryTurnItem,
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2TurnItemJson,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { SessionEditorRow, SessionEditorCopy } from "@t3tools/contracts/sessionEditor";

// Individual tool results can be large. Encode one record at a time so a whole
// conversation never has to fit in a single JavaScript string.
const header = Schema.fromJsonString(
  Schema.Struct({
    lineage: Schema.String,
    messages: Schema.Number,
    items: Schema.Number,
  }),
);
const messageJson = Schema.fromJsonString(OrchestrationV2ConversationMessageJson);
const itemJson = Schema.fromJsonString(OrchestrationV2TurnItemJson);
const decodeHeader = Schema.decodeUnknownSync(header);
const decodeMessage = Schema.decodeUnknownSync(messageJson);
const decodeItem = Schema.decodeUnknownSync(itemJson);
const encodeMessage = Schema.encodeSync(messageJson);
const encodeItem = Schema.encodeSync(itemJson);
function* snapshotRecords(value: TranscriptSnapshot) {
  yield (
    JSON.stringify({
      lineage: value.lineage,
      messages: value.messages.length,
      items: value.items.length,
    }) + "\n"
  );
  for (const message of value.messages) yield encodeMessage(message) + "\n";
  for (const item of value.items) yield encodeItem(item) + "\n";
}

// writeFile issues a write for every yielded chunk. Bound the batch independently of transcript size.
function* snapshotChunks(value: TranscriptSnapshot) {
  let chunk = "";
  for (const record of snapshotRecords(value)) {
    chunk += record;
    if (chunk.length >= 64 * 1024) {
      yield chunk;
      chunk = "";
    }
  }
  if (chunk) yield chunk;
}

export async function readSnapshot(file: string): Promise<TranscriptSnapshot> {
  let info: ReturnType<typeof decodeHeader> | undefined;
  const messages: ReturnType<typeof decodeMessage>[] = [];
  const items: ReturnType<typeof decodeItem>[] = [];
  // readLines also splits on U+2028 and U+2029, both valid inside a JSON string.
  const decoder = new TextDecoder("utf-8", { fatal: true });
  await forEachLine(file, (bytes) => {
    const line = decoder.decode(bytes);
    if (!info) info = decodeHeader(line);
    else if (messages.length < info.messages) messages.push(decodeMessage(line));
    else items.push(decodeItem(line));
  });
  if (!info || messages.length !== info.messages || items.length !== info.items)
    throw new Error("The saved conversation is incomplete.");
  return { lineage: info.lineage, messages, items };
}
export const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

export type EditorProjection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "turnItems" | "messages" | "providerThreads"
>;
export function timelineOf(state: EditorProjection) {
  const providers = new Map(state.providerThreads?.map((thread) => [thread.id, thread.driver]));
  const messages = new Map(state.messages.map((message) => [message.id, message]));
  const rows: SessionEditorRow[] = [];
  const texts = new Map<string, string>();
  const runs = new Set(
    state.runs
      .filter((run) => run.status !== "rolled_back" && run.status !== "queued")
      .map((run) => run.id),
  );
  // The projection's ordinal also orders runless activity between turns.
  for (const item of state.turnItems) {
    if (item.runId != null && !runs.has(item.runId)) continue;
    const message =
      item.type === "user_message" || item.type === "assistant_message"
        ? (messages.get(item.messageId) ?? messageFromHistoryTurnItem(item))
        : undefined;
    if (
      isOrchestrationV2WorkActive(item.status) ||
      message?.streaming ||
      message?.role === "system"
    )
      continue;
    const field = message ? undefined : activityField(item);
    const value = message
      ? { kind: message.role, text: message.text, editable: true }
      : field
        ? {
            kind: item.type === "compaction" ? ("compaction" as const) : ("tool_call" as const),
            text: field.text,
            editable: true,
          }
        : item.type === "error"
          ? { kind: "tool_result" as const, text: item.failure.message, editable: false }
          : item.type === "file_change"
            ? { kind: "tool_call" as const, text: item.fileName, editable: false }
            : item.type === "reasoning"
              ? { kind: "reasoning" as const, text: item.text, editable: false }
              : {
                  kind: "tool_call" as const,
                  text:
                    item.title ||
                    (item.type === "dynamic_tool" && item.toolName) ||
                    item.type.replaceAll("_", " "),
                  editable: false,
                };
    texts.set(item.id, value.text);
    rows.push({
      uuid: item.id,
      itemId: item.id,
      itemOrdinal: item.ordinal,
      ...(message?.senderThreadId || message?.linkedSender
        ? {
            delivery: {
              direction: "received" as const,
              at: DateTime.formatIso(message.createdAt),
              ...(message.linkedSender?.title ? { title: message.linkedSender.title } : {}),
            },
          }
        : field?.sent && item.status === "completed"
          ? {
              delivery: {
                direction: "sent" as const,
                at: DateTime.formatIso(item.completedAt ?? item.updatedAt),
              },
            }
          : {}),

      ...(item.type === "file_change" && item.status === "completed" && !item.toolNonExecutionKind
        ? {
            writes: {
              at: DateTime.formatIso(item.completedAt ?? item.updatedAt),
              provider: item.providerThreadId
                ? (providers.get(item.providerThreadId) ?? null)
                : null,
              paths: item.changes?.length
                ? item.changes.map((change) => change.path)
                : [item.fileName],
            },
          }
        : {}),
      ...(message ? { messageId: message.id } : {}),
      kind: value.kind,
      ...(value.text.length > 1500 ? { fingerprint: digest(value.text) } : {}),
      text: value.text.slice(0, 1500),
      textTruncated: value.text.length > 1500,
      toolName:
        item.type === "error"
          ? "Error"
          : item.type === "dynamic_tool"
            ? item.toolName
            : field
              ? item.type.replaceAll("_", " ")
              : null,
      pairUuid: null,
      editable: value.editable,
      portable: true,
    });
  }
  return { rows, texts };
}

export function timelineRevision(texts: ReadonlyMap<string, string>) {
  const hash = NodeCrypto.createHash("sha256");
  for (const [id, text] of texts) hash.update(JSON.stringify([id, text]));
  return hash.digest("hex");
}

// A preview is never a message identity. Only align occurrences when both sides agree on
// the number of copies, their role and the complete text. Other messages use the handoff.
export function bindTimeline(
  native: readonly SessionEditorRow[],
  timeline: ReturnType<typeof timelineOf>,
) {
  const key = (row: SessionEditorRow) =>
    JSON.stringify([row.kind, row.textTruncated ? row.fingerprint : row.text, row.textTruncated]);
  const group = (rows: readonly SessionEditorRow[]) => {
    const groups = new Map<string, SessionEditorRow[]>();
    for (const row of rows) {
      if (!row.messageId && row.portable && row.kind !== "compaction") continue;
      const k = key(row);
      const group = groups.get(k) ?? [];
      group.push(row);
      groups.set(k, group);
    }
    return groups;
  };
  const providers = group(native);
  const local = group(timeline.rows);
  const byNative = new Map<string, SessionEditorRow>();
  const matched = new Set<string>();
  for (const [k, group] of local) {
    const corresponding = providers.get(k);
    if (!corresponding || corresponding.length !== group.length) continue;
    for (const [i, row] of group.entries()) {
      const entry = corresponding[i]!;
      if ((row.textTruncated && !row.fingerprint) || entry.editable === false) continue;
      byNative.set(entry.uuid, row);
      matched.add(row.uuid);
    }
  }
  const rows: SessionEditorRow[] = [];
  let cursor = 0;
  const index = new Map(timeline.rows.map((row, i) => [row.uuid, i]));
  // Provider files can replay older messages. A backwards match would move a
  // conversation item across the rewind boundary or onto a different page.
  let previous = -1;
  for (const entry of native) {
    const row = byNative.get(entry.uuid);
    if (!row) continue;
    const position = index.get(row.uuid)!;
    if (position <= previous) {
      byNative.delete(entry.uuid);
      matched.delete(row.uuid);
    } else previous = position;
  }
  for (const entry of native) {
    const row = byNative.get(entry.uuid);
    if (row) {
      const end = index.get(row.uuid)!;
      for (; cursor < end; cursor++) {
        const skipped = timeline.rows[cursor]!;
        if (!matched.has(skipped.uuid)) rows.push(skipped);
      }
      cursor = Math.max(cursor, end + 1);
    }
    rows.push(
      row
        ? {
            ...entry,
            itemId: row.uuid,
            itemOrdinal: row.itemOrdinal,
            ...(row.delivery ? { delivery: row.delivery } : {}),
            ...(row.messageId ? { messageId: row.messageId } : {}),
          }
        : entry,
    );
  }
  for (const row of timeline.rows.slice(cursor)) if (!matched.has(row.uuid)) rows.push(row);
  return rows;
}

export const snapshotOf = (state: EditorProjection): TranscriptSnapshot => ({
  lineage: digest(
    JSON.stringify(state.runs.map((run) => [run.id, run.status, run.activeAttemptId])),
  ),
  messages: state.messages,
  items: state.turnItems,
});

export async function writeSnapshot(folder: string, id: string, value: TranscriptSnapshot) {
  await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
  const file = NodePath.join(folder, id);
  const temporary = file + "." + NodeCrypto.randomUUID() + ".tmp";
  try {
    await NodeFSP.writeFile(temporary, snapshotChunks(value), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    await NodeFSP.rename(temporary, file);
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
  const info = await NodeFSP.stat(file);
  return {
    id,
    sizeBytes: info.size,
    createdAt: info.mtime.toISOString(),
  } satisfies SessionEditorCopy;
}

export function measureHandoff(
  state: EditorProjection,
  plan: TranscriptRecordPlan,
  providerThread: EditorProjection["providerThreads"][number],
  budget: number,
) {
  const required = pendingEditIds(providerThread, plan);
  if (!required.size) return { missingEdit: false, bytes: 0, budget };
  const items = new Map(state.turnItems.map((item) => [item.id, item]));
  for (const id of plan.deletedTurnItemIds) items.delete(id);
  for (const item of plan.items) items.set(item.id, item);
  const runs = state.runs.filter((run) => run.status !== "rolled_back" && run.status !== "queued");
  const kept = new Map(runs.map((run) => [run.id, run.status]));
  const { boundary, turnItems } = turnItemsSinceContextBoundary({
    runs,
    turnItems: [...items.values()]
      .filter((item) => item.runId === null || kept.has(item.runId))
      .sort((a, b) => a.ordinal - b.ordinal),
  });
  const coverage = handoffCoverage({
    threadId: state.thread.id,
    items: turnItems,
    coveredRunOrdinals: { from: Math.max(1, boundary), to: Math.max(1, runs.at(-1)?.ordinal ?? 1) },
  });
  const messages = turnItems.flatMap((item) => {
    if (!required.has(item.id)) return [];
    const message = historicalMessage(item);
    if (!message) return [];
    return [
      {
        ...message,
        text: quoteSlashCommands(message.text),
        ...(item.runId === null ? {} : { runStatus: kept.get(item.runId) }),
        requiredForEdit: true as const,
      },
    ];
  });
  const selected = selectHistory({
    messages,
    coverage: `Context handoff (full_thread_summary):\n${coverage}`,
    omittedItems: turnItems.length - messages.length,
    omittedItemIds: turnItems.filter((item) => !required.has(item.id)).map((item) => item.id),
    budget,
  });
  return {
    missingEdit: selected.missingEdit,
    bytes: selected.requiredBytes,
    budget,
  };
}
