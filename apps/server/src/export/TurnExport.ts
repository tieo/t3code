// `t3 export turns` reads the local database read-only, so a monitor follows every provider's
// turns without each provider's transcript format. It reads the projections, never the event log,
// which keeps about a day; its cursor is a completion time, the same for every driver.
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { turnCheckOf } from "../orchestration-v2/TurnEndCheckReactor.ts";

type Json = Record<string, unknown>;
type ExportLine = Json & { readonly kind: string };

const BATCH_RUNS = 2000;
const BATCH_ITEMS = 5000;
const INPUT_LIMIT = 20_000;
const RESULT_HEAD = 2000;
/** A row written this recently may belong to a transaction still committing, so the cursor stays behind it. */
const SETTLE_MS = 5000;
/** Cursors below this are event sequences of the version that read the event log; times are above it. */
const EVENT_SEQUENCE_CURSOR_BELOW = 100_000_000_000;

const parse = (text: string | null | undefined): Json => {
  if (!text) return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Json) : {};
  } catch {
    return {};
  }
};
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const obj = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const asText = (value: unknown): string | undefined =>
  value === undefined || value === null
    ? undefined
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

/** A long text cut to `limit` characters, with its true length kept beside it. */
const clip = (text: string | undefined, limit: number) =>
  text === undefined
    ? {}
    : text.length <= limit
      ? { text, length: text.length }
      : { text: text.slice(0, limit), length: text.length, cut: true };

const durationMs = (startedAt: unknown, completedAt: unknown): number | undefined => {
  const start = Date.parse(str(startedAt) ?? "");
  const end = Date.parse(str(completedAt) ?? "");
  return Number.isFinite(start) && Number.isFinite(end) ? end - start : undefined;
};

/** A tool call line from a turn item, or null for items that are no tool call. */
function toolCallLine(
  threadId: string,
  runId: string | null,
  item: Json,
  runDriver?: string,
): ExportLine | null {
  const type = str(item.type);
  const input =
    type === "command_execution" || type === "dynamic_tool"
      ? asText(item.input)
      : type === "file_change"
        ? str(item.fileName)
        : type === "file_search"
          ? asText(item.pattern)
          : type === "web_search"
            ? asText(item.query ?? item.title ?? item.patterns)
            : type === "subagent"
              ? asText(item.prompt)
              : undefined;
  if (input === undefined) return null;
  const result = asText(item.output ?? item.result ?? item.diffStr ?? item.results);
  return {
    kind: "tool_call",
    threadId,
    runId,
    itemId: str(item.id),
    providerTurnId: str(item.providerTurnId),
    driver: str(obj(item.nativeItemRef).driver) ?? runDriver,
    at: str(item.startedAt),
    tool: str(item.toolName) ?? type,
    input: clip(input, INPUT_LIMIT),
    status: str(item.status),
    exitCode: item.exitCode,
    durationMs: durationMs(item.startedAt, item.completedAt),
    ...(result === undefined
      ? {}
      : { resultBytes: Buffer.byteLength(result), resultHead: result.slice(0, RESULT_HEAD) }),
  };
}

const effortOf = (modelSelection: Json): unknown => {
  const options = Array.isArray(modelSelection.options) ? modelSelection.options : [];
  return options.map(obj).find((option) => /effort|reasoning/i.test(str(option.id) ?? ""))?.value;
};

const isoOf = (epochMs: number): string => DateTime.formatIso(DateTime.makeUnsafe(epochMs));
const epochOf = (iso: string): number => Date.parse(iso);

/**
 * Cuts a batch that filled (`limit + 1` rows came back) at an instant boundary, so a later call
 * reading after `upTo` never skips a row that shares its time with one already read.
 */
function trimToInstant<Row>(
  rows: ReadonlyArray<Row>,
  limit: number,
  instantOf: (row: Row) => string,
): { readonly kept: ReadonlyArray<Row>; readonly upTo: string | null } {
  if (rows.length <= limit) return { kept: rows, upTo: null };
  const firstUnread = instantOf(rows[limit] as Row);
  const kept = rows.slice(0, limit).filter((row) => instantOf(row) < firstUnread);
  // A batch inside one instant cannot be split, so it is read whole.
  if (kept.length === 0) return { kept: rows.slice(0, limit), upTo: instantOf(rows[0] as Row) };
  return { kept, upTo: instantOf(kept.at(-1) as Row) };
}

/**
 * Every run that completed after the `since` cursor (and by `until`, when given) and every
 * finished tool call of a thread without runs, as JSON lines in completion order, then a cursor
 * line naming the time the next call continues after. A cursor from the event-sequence version
 * continues from that event's time.
 */
export const exportTurns = Effect.fn("TurnExport.exportTurns")(function* (input: {
  readonly since: number;
  readonly until?: string | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const lines: Array<ExportLine> = [];
  const now = yield* Clock.currentTimeMillis;

  // An earlier version's cursor was an event sequence: continue from the time of that event.
  const cursorTime = Effect.fnUntraced(function* (cursor: number) {
    if (cursor <= 0 || cursor >= EVENT_SEQUENCE_CURSOR_BELOW) return Math.max(cursor, 0);
    const [event] = yield* sql<{ readonly at: string }>`
      SELECT occurred_at AS at FROM orchestration_events
      WHERE sequence <= ${cursor} ORDER BY sequence DESC LIMIT 1`;
    return event === undefined ? 0 : epochOf(event.at);
  });
  const sinceMs = yield* cursorTime(input.since);
  const sinceIso = sinceMs === 0 ? "" : isoOf(sinceMs);
  const settledIso = isoOf(now - SETTLE_MS);
  const untilMs = input.until === undefined ? Number.NaN : epochOf(input.until);
  const boundIso = untilMs < now - SETTLE_MS ? isoOf(untilMs) : settledIso;

  const runRows = yield* sql<{
    readonly runId: string;
    readonly completedAt: string;
    readonly payload: string;
  }>`
    SELECT run_id AS "runId", completed_at AS "completedAt", payload_json AS payload
    FROM orchestration_v2_projection_runs
    WHERE status = 'completed' AND completed_at > ${sinceIso} AND completed_at <= ${boundIso}
    ORDER BY completed_at, run_id LIMIT ${BATCH_RUNS + 1}`;
  const runBatch = trimToInstant(runRows, BATCH_RUNS, (row) => row.completedAt);

  // Items of a thread without runs (a subagent's) name no run, so they are read by their own time.
  const itemRows = yield* sql<{
    readonly threadId: string;
    readonly updatedAt: string;
    readonly payload: string;
  }>`
    SELECT thread_id AS "threadId", updated_at AS "updatedAt", payload_json AS payload
    FROM orchestration_v2_projection_turn_items
    WHERE run_id IS NULL AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND type IN ('command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent')
      AND updated_at > ${sinceIso} AND updated_at <= ${runBatch.upTo ?? boundIso}
    ORDER BY updated_at, turn_item_id LIMIT ${BATCH_ITEMS + 1}`;
  const itemBatch = trimToInstant(itemRows, BATCH_ITEMS, (row) => row.updatedAt);

  const upToIso = itemBatch.upTo ?? runBatch.upTo ?? boundIso;
  const runs = runBatch.kept.filter((row) => row.completedAt <= upToIso);
  const orphans = itemBatch.kept.filter((row) => row.updatedAt <= upToIso);
  const more = runBatch.upTo !== null || itemBatch.upTo !== null;

  const seenThreads = new Set<string>();
  const threadLine = Effect.fnUntraced(function* (threadId: string) {
    seenThreads.add(threadId);
    const [thread] = yield* sql<{
      readonly payload: string;
      readonly folder: string | null;
      readonly deletedAt: string | null;
    }>`
      SELECT t.payload_json AS payload, p.workspace_root AS folder, t.deleted_at AS "deletedAt"
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.thread_id = ${threadId}`;
    const natives = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_provider_threads
      WHERE thread_id = ${threadId}`;
    const shell = parse(thread?.payload);
    const lineage = obj(shell.lineage);
    return {
      kind: "thread",
      threadId,
      projectId: str(shell.projectId),
      title: str(shell.title),
      projectFolder: str(shell.worktreePath) ?? thread?.folder ?? undefined,
      parentThreadId: str(lineage.parentThreadId),
      relationshipToParent: str(lineage.relationshipToParent),
      ...(thread?.deletedAt ? { deleted: true } : {}),
      nativeThreadIds: natives
        .map((row) => obj(parse(row.payload).nativeThreadRef))
        .map((ref) => ({ driver: str(ref.driver), nativeId: str(ref.nativeId) }))
        .filter((ref) => ref.nativeId !== undefined),
    } satisfies ExportLine;
  });

  // The first call names every thread, later calls the threads created or deleted since the
  // cursor, so a monitor can map every session to its thread without a turn in this window.
  const changedThreads = yield* sql<{ readonly threadId: string }>`
    SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads
    WHERE (created_at > ${sinceIso} AND created_at <= ${upToIso})
      OR (deleted_at > ${sinceIso} AND deleted_at <= ${upToIso})
    ORDER BY created_at`;
  for (const { threadId } of changedThreads) lines.push(yield* threadLine(threadId));

  for (const row of runs) {
    const run = parse(row.payload);
    const runId = row.runId;
    const threadId = str(run.threadId);
    if (threadId === undefined) continue;

    if (!seenThreads.has(threadId)) lines.push(yield* threadLine(threadId));

    const [starter] = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_messages
      WHERE message_id = ${str(run.userMessageId) ?? ""}`;
    const message = parse(starter?.payload);
    const providerTurns = yield* sql<{ readonly payload: string }>`
      SELECT pt.payload_json AS payload FROM orchestration_v2_projection_provider_turns pt
      JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = pt.run_attempt_id
      WHERE a.run_id = ${runId} ORDER BY pt.ordinal`;
    const nativeTurns = providerTurns.map((turn) => parse(turn.payload));
    const modelSelection = obj(run.modelSelection);
    const turnCheck = turnCheckOf(str(run.userMessageId));
    const driver = nativeTurns.map((turn) => str(obj(turn.nativeTurnRef).driver)).find(Boolean);
    lines.push({
      kind: "turn",
      threadId,
      runId,
      provider: str(modelSelection.instanceId) ?? str(run.provider),
      providerInstanceId: str(run.providerInstanceId),
      driver,
      model: str(modelSelection.model),
      effort: effortOf(modelSelection),
      startedAt: str(run.startedAt),
      completedAt: str(run.completedAt),
      durationMs: durationMs(run.startedAt, run.completedAt),
      status: "completed",
      startedBy: {
        messageId: str(run.userMessageId),
        createdBy: str(message.createdBy),
        creationSource: str(message.creationSource),
        senderThreadId: str(message.senderThreadId),
        scheduledTaskId: str(message.scheduledTaskId),
        // The user's own words come as a human_message line; any other starter's text names
        // what woke the turn (a turn check, another session, a scheduled task).
        ...(str(message.createdBy) === "user" ? {} : { text: str(message.text)?.slice(0, 2000) }),
        ...(turnCheck === null ? {} : { turnCheck }),
      },
      providerTurns: nativeTurns.map((turn) => ({
        providerTurnId: str(turn.id),
        model: str(turn.model),
        startedAt: str(turn.startedAt),
        completedAt: str(turn.completedAt),
        durationMs: durationMs(turn.startedAt, turn.completedAt),
        status: str(turn.status),
        tokenUsage: turn.tokenUsage,
        turnTokenUsage: turn.turnTokenUsage,
      })),
    });
    if (str(message.createdBy) === "user") {
      lines.push({
        kind: "human_message",
        threadId,
        runId,
        at: str(message.createdAt),
        text: str(message.text),
      });
    }

    const items = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal`;
    for (const item of items) {
      const line = toolCallLine(threadId, runId, parse(item.payload), driver);
      if (line !== null) lines.push(line);
    }

    const [final] = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND run_id = ${runId} AND role = 'assistant' AND streaming = 0
      ORDER BY created_at DESC, message_id DESC LIMIT 1`;
    if (final !== undefined) {
      lines.push({ kind: "final_message", threadId, runId, text: str(parse(final.payload).text) });
    }
  }

  for (const row of orphans) {
    if (!seenThreads.has(row.threadId)) lines.push(yield* threadLine(row.threadId));
    const line = toolCallLine(row.threadId, null, parse(row.payload));
    if (line !== null) lines.push(line);
  }

  lines.push({ kind: "cursor", next: Math.max(sinceMs, epochOf(upToIso)), more });
  return lines;
});
