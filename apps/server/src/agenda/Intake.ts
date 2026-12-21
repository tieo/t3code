import { CARD_ANSWER_PREFIX } from "./cardAnswer.ts";
import { extractAgenda, extractionLimit, extractionVersion } from "./Extraction.ts";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import { compactDynamicToolOutput, htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { threadHtmlRenderAttachmentIds } from "../attachmentStore.ts";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// Only delegated speech is request input. Ordinary provider history remains context.
function directInput(message: OrchestrationV2ConversationMessage) {
  return (
    message.creationSource === "web" ||
    message.creationSource === "mobile" ||
    (message.creationSource === "server" && message.id.startsWith("voice:")) ||
    (message.creationSource === "provider" &&
      (message.voiceHandoff === true || message.id.startsWith("voice-completed:")))
  );
}

const encodeManifest = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      spans: Schema.Array(
        Schema.Struct({
          kind: Schema.Literals(["request", "instruction", "promise"]),
          start: Schema.Number,
          end: Schema.Number,
        }),
      ),
      truncated: Schema.Boolean,
    }),
  ),
);

export const captureAgendaSource = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { event, sequence }: OrchestrationV2StoredEvent,
) {
  if (event.type === "turn-item.updated") {
    const call = event.payload;
    if (call.type !== "dynamic_tool" || call.status !== "completed" || !call.runId) return;
    const page = htmlRenderFromToolItem(call);
    const decision =
      resolveT3McpToolId(call.toolName) === "tell_user" &&
      typeof call.input === "object" &&
      call.input !== null &&
      "kind" in call.input &&
      call.input.kind === "decide"
        ? compactDynamicToolOutput(call.output, call.toolName)?.itemId
        : undefined;
    if (!decision && !page) return;
    if (page && !threadHtmlRenderAttachmentIds(event.threadId, [call]).includes(page.attachmentId))
      return;
    yield* sql`INSERT INTO agenda_visual_events(turn_item_id,thread_id,run_id,ordinal,sequence,decision,attachment_id,title,height)
       VALUES(${call.id},${event.threadId},${call.runId},${call.ordinal},${sequence},${decision ?? null},${page?.attachmentId ?? null},${page?.title ?? null},${page?.height ?? null})
       ON CONFLICT(turn_item_id) DO UPDATE SET sequence=excluded.sequence,decision=excluded.decision,
       attachment_id=excluded.attachment_id,title=excluded.title,height=excluded.height
       WHERE agenda_visual_events.sequence<excluded.sequence`;
    return;
  }
  if (event.type === "transcript.edited") {
    for (const id of event.payload.deletedTurnItemIds) {
      yield* sql`DELETE FROM agenda_visual_events WHERE turn_item_id=${id} AND thread_id=${event.threadId} AND attachment_id IS NOT NULL`;
      yield* sql`UPDATE agenda_visual_events SET decision=NULL,sequence=${sequence} WHERE turn_item_id=${id} AND thread_id=${event.threadId} AND sequence<${sequence}`;
    }
    if (!event.payload.deletedMessageIds.length) return;
    if (!(yield* advance(sql, event.threadId, sequence, null))) return;
    for (const id of event.payload.deletedMessageIds)
      yield* sql`DELETE FROM agenda_intake WHERE thread_id=${event.threadId} AND message_id=${id} AND sequence<${sequence}`;
    return;
  }
  if (event.type !== "message.updated" || event.payload.streaming) return;
  const message = event.payload;
  const eligible =
    message.threadId === event.threadId &&
    !message.idleCompaction &&
    !message.senderThreadId &&
    !message.linkedSender &&
    !message.scheduledTaskId &&
    !message.workflowScript &&
    !message.notification &&
    !message.delegatedCompletion;
  const human =
    eligible && message.role === "user" && message.createdBy === "user" && directInput(message);
  const assistant = eligible && message.role === "assistant" && message.createdBy === "agent";
  if (
    !(yield* advance(
      sql,
      event.threadId,
      sequence,
      human || assistant ? message.text.length : null,
    ))
  )
    return;
  if (!human && !assistant) {
    yield* sql`DELETE FROM agenda_intake WHERE thread_id=${event.threadId} AND message_id=${message.id} AND sequence<${sequence}`;
    return;
  }
  const manifest = yield* encodeManifest(extractAgenda(human ? "user" : "assistant", message.text));
  yield* sql`INSERT INTO agenda_intake (thread_id,message_id,sequence,role,revision,created_at,run_id,extractor_version,extraction_json)
  VALUES(${event.threadId},${message.id},${sequence},${message.role},${DateTime.formatIso(message.updatedAt)},${DateTime.formatIso(message.createdAt)},${message.runId},${extractionVersion},${manifest})
  ON CONFLICT(thread_id,message_id) DO UPDATE SET sequence=excluded.sequence, role=excluded.role,revision=excluded.revision,run_id=excluded.run_id,extractor_version=excluded.extractor_version,extraction_json=excluded.extraction_json
  WHERE agenda_intake.sequence<excluded.sequence`;
});

// The event sink supplies ordered committed positions. The cursor and span replacement
// participate in the same transaction, including deletion of the last source in a thread.
const advance = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  sequence: number,
  length: number | null,
) {
  const updated =
    yield* sql`INSERT INTO agenda_extraction_progress(thread_id,last_sequence,processed,scanned_units)
 SELECT ${threadId},${sequence},${length === null ? 0 : 1},${Math.min(length ?? 0, extractionLimit)}
 WHERE ${sequence}>=(SELECT first_sequence FROM agenda_checkpoint WHERE source='extraction')
 ON CONFLICT(thread_id) DO UPDATE SET last_sequence=excluded.last_sequence,
 processed=processed+excluded.processed,scanned_units=scanned_units+excluded.scanned_units
 WHERE last_sequence<excluded.last_sequence RETURNING last_sequence`;
  return updated.length > 0;
});

const SETTLED = new Set(["completed", "interrupted", "failed", "cancelled"]);

/**
 * Queues the Agenda assistant's passes in the commit that makes them due: an ask pass when the
 * user's own words commit (typed, delegated by voice, or a card answer), a turn pass when a run
 * settles. Nothing is queued while the assistant is off (no 'assistant' checkpoint).
 */
export const queueAssistantPass = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  { event, sequence }: OrchestrationV2StoredEvent,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  if (event.type === "run.updated") {
    const run = event.payload;
    if (!SETTLED.has(run.status)) return;
    const at = run.completedAt === null ? now : DateTime.formatIso(run.completedAt);
    yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
      SELECT ${event.threadId},'turn',${run.id},${sequence},${at},'waiting',${now},${now}
      WHERE ${sequence}>=(SELECT first_sequence FROM agenda_checkpoint WHERE source='assistant')
      ON CONFLICT(thread_id,pass,key) DO NOTHING`;
    return;
  }
  if (event.type !== "message.updated" || event.payload.streaming) return;
  const message = event.payload;
  const own =
    message.threadId === event.threadId &&
    message.role === "user" &&
    message.createdBy === "user" &&
    (directInput(message) || message.id.startsWith(CARD_ANSWER_PREFIX));
  if (!own) return;
  // An edited message supersedes its earlier pass.
  yield* sql`INSERT INTO agenda_assistant_queue(thread_id,pass,key,upto_sequence,upto_at,state,created_at,updated_at)
    SELECT ${event.threadId},'ask',${message.id},${sequence},${DateTime.formatIso(message.createdAt)},'waiting',${now},${now}
    WHERE ${sequence}>=(SELECT first_sequence FROM agenda_checkpoint WHERE source='assistant')
    ON CONFLICT(thread_id,pass,key) DO UPDATE SET upto_sequence=excluded.upto_sequence,
      state='waiting',attempts=0,next_at=NULL,error=NULL,updated_at=excluded.updated_at
    WHERE agenda_assistant_queue.upto_sequence<excluded.upto_sequence`;
});
