// `t3 export turns` reads the local database read-only, so a monitor follows every provider's
// turns without each provider's transcript format. It reads the projections, never the event log,
// which keeps about a day, and pages by commit order (see migration 134), not by any time.
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { turnCheckOf } from "../orchestration-v2/TurnEndCheckReactor.ts";

type Json = Record<string, unknown>;
type ExportLine = Json & { readonly kind: string };

/** Export stamps one call reads at most. */
const PAGE_ENTRIES = 3000;
/** Rows whose payloads one batch of queries reads. */
const CHUNK = 200;
const INPUT_LIMIT = 20_000;
const RESULT_HEAD = 2000;
/** Stamps start above this; a cursor below it is an event sequence of the version before them. */
const EXPORT_SEQ_FLOOR = 1_000_000_000_000;
const TOOL_TYPES = [
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
];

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

type BackgroundFinish = {
  readonly at: string;
  readonly outcome: string | undefined;
  readonly wakeId: string | undefined;
};

const BACKGROUND_ACK = /^Command running in background with ID: (\S+?)\.?(?:\s|$)/;

/** The id of the background task a shell command started: its output is the launch's receipt. */
const backgroundTaskIdOf = (item: Json): string | undefined =>
  str(item.type) === "command_execution"
    ? BACKGROUND_ACK.exec(str(item.output) ?? "")?.[1]
    : undefined;

/** The wake that ends each background command: the first one with its text after it launched. */
function matchBackgroundFinishes(
  commands: ReadonlyArray<Json>,
  wakes: ReadonlyArray<Json>,
): ReadonlyMap<string, BackgroundFinish> {
  const finishes = new Map<string, BackgroundFinish>();
  const used = new Set<Json>();
  const byEnd = [...commands].sort((a, b) =>
    (str(a.completedAt) ?? "").localeCompare(str(b.completedAt) ?? ""),
  );
  for (const command of byEnd) {
    const id = str(command.id);
    const wake = wakes.find(
      (candidate) =>
        !used.has(candidate) &&
        candidate.threadId === command.threadId &&
        candidate.detail === command.input &&
        (str(candidate.updatedAt) ?? "") >= (str(command.completedAt) ?? ""),
    );
    if (id === undefined || wake === undefined) continue;
    used.add(wake);
    finishes.set(id, {
      at: str(wake.updatedAt) ?? "",
      outcome: str(wake.outcome),
      wakeId: str(wake.id),
    });
  }
  return finishes;
}

/** A wake line from a notification item: what woke the run, with the links the item holds. */
function wakeLine(
  threadId: string,
  runId: string,
  item: Json,
  launched: { readonly commandItemId: string; readonly taskId: string | undefined } | undefined,
): ExportLine {
  const source = obj(item.source);
  return {
    kind: "wake",
    threadId,
    runId,
    itemId: str(item.id),
    at: str(item.startedAt),
    source: str(source.kind),
    childThreadId: str(source.childThreadId),
    taskIds: source.taskIds,
    outcome: str(item.outcome),
    summary: str(item.summary),
    detail: str(item.detail)?.slice(0, INPUT_LIMIT),
    commandItemId: launched?.commandItemId,
    backgroundTaskId: launched?.taskId,
  };
}

/** A tool call line from a turn item, or null for items that are no tool call. */
function toolCallLine(
  threadId: string,
  runId: string | null,
  item: Json,
  runDriver?: string,
  finished?: BackgroundFinish,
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
    ...(type === "subagent"
      ? { childThreadId: str(item.childThreadId), subagentId: str(item.subagentId) }
      : {}),
    completionWake: str(item.completionWake),
    ...(backgroundTaskIdOf(item) === undefined
      ? {}
      : {
          background: true,
          backgroundTaskId: backgroundTaskIdOf(item),
          backgroundWakeItemId: finished?.wakeId,
          backgroundFinishedAt: finished?.at,
          backgroundOutcome: finished?.outcome,
          backgroundDurationMs: finished && durationMs(item.startedAt, finished.at),
        }),
    ...(result === undefined
      ? {}
      : { resultBytes: Buffer.byteLength(result), resultHead: result.slice(0, RESULT_HEAD) }),
  };
}

type ModelRequestRow = {
  readonly request_pk: number;
  readonly request_id: string;
  readonly provider_turn_id: string;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly driver: string;
  readonly provider_instance_id: string;
  readonly model: string | null;
  readonly requested_at: number | null;
  readonly started_at: number;
  readonly first_token_at: number | null;
  readonly completed_at: number;
  readonly status: string;
  readonly input_tokens: number | null;
  readonly cached_input_tokens: number | null;
  readonly cache_write_tokens: number | null;
  readonly output_tokens: number | null;
  readonly reasoning_tokens: number | null;
  readonly retry: number;
};

const isoMillis = (ms: number | null): string | undefined =>
  ms === null ? undefined : DateTime.formatIso(DateTime.makeUnsafe(ms));

/** One model request with the latencies read off its times: first token and generation. */
function modelRequestLine(row: ModelRequestRow): ExportLine {
  const firstTokenMs =
    row.first_token_at === null
      ? undefined
      : row.first_token_at - (row.requested_at ?? row.started_at);
  const generationMs =
    row.first_token_at === null ? undefined : row.completed_at - row.first_token_at;
  return {
    kind: "model_request",
    threadId: row.thread_id ?? undefined,
    runId: row.run_id,
    providerTurnId: row.provider_turn_id,
    requestId: row.request_id,
    driver: row.driver,
    provider: row.provider_instance_id,
    model: row.model ?? undefined,
    requestedAt: isoMillis(row.requested_at),
    startedAt: isoMillis(row.started_at),
    firstTokenAt: isoMillis(row.first_token_at),
    completedAt: isoMillis(row.completed_at),
    status: row.status,
    inputTokens: row.input_tokens ?? undefined,
    cachedInputTokens: row.cached_input_tokens ?? undefined,
    cacheWriteTokens: row.cache_write_tokens ?? undefined,
    outputTokens: row.output_tokens ?? undefined,
    reasoningTokens: row.reasoning_tokens ?? undefined,
    retry: row.retry === 1,
    durationMs: row.completed_at - row.started_at,
    firstTokenMs,
    generationMs,
    outputTokensPerSecond:
      row.output_tokens !== null && generationMs !== undefined && generationMs > 0
        ? Math.round((row.output_tokens / generationMs) * 10_000) / 10
        : undefined,
  };
}

const effortOf = (modelSelection: Json): unknown => {
  const options = Array.isArray(modelSelection.options) ? modelSelection.options : [];
  return options.map(obj).find((option) => /effort|reasoning/i.test(str(option.id) ?? ""))?.value;
};

const isoOf = (iso: string | undefined): string | undefined => {
  const ms = Date.parse(iso ?? "");
  return Number.isFinite(ms) ? DateTime.formatIso(DateTime.makeUnsafe(ms)) : undefined;
};

const chunksOf = <A>(items: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );

type Entry = {
  readonly seq: number;
  readonly kind: string;
  readonly id: string;
  readonly at: string;
};
type Row = { readonly key: string; readonly payload: string };

const groupBy = <R extends { readonly key: string }>(rows: ReadonlyArray<R>) => {
  const groups = new Map<string, Array<R>>();
  for (const row of rows) groups.set(row.key, [...(groups.get(row.key) ?? []), row]);
  return groups;
};

/** The completed runs of `run.updated` events, one entry per run. */
const completedRunEntries = (
  events: ReadonlyArray<{ readonly seq: number; readonly at: string; readonly payload: string }>,
): ReadonlyArray<Entry> => {
  const seen = new Set<string>();
  const entries: Array<Entry> = [];
  for (const event of events) {
    const run = parse(event.payload);
    const id = str(run.id);
    if (run.status !== "completed" || id === undefined || seen.has(id)) continue;
    seen.add(id);
    entries.push({ seq: event.seq, kind: "run", id, at: event.at });
  }
  return entries;
};

/**
 * Every completed run, finished tool call of a thread without runs, and thread stamped after the
 * `since` cursor, as JSON lines in commit order, then a cursor line naming the stamp the next call
 * continues after. A cursor from the event-sequence version continues from that event's time.
 */
export const exportTurns = (input: {
  readonly since: number;
  readonly until?: string | undefined;
}) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const until = isoOf(input.until);
      // Ends a page at the first row past `until`: both orders follow commit order.
      const page = <R extends { readonly at: string }>(rows: ReadonlyArray<R>) => {
        const cut = until === undefined ? -1 : rows.findIndex((row) => row.at > until);
        return { kept: cut === -1 ? rows : rows.slice(0, cut), cut: cut !== -1 };
      };

      // An earlier cursor was an event sequence. Inside the pruned log its time is unknown, so
      // everything the projections keep is read again; later, the event's time says where to resume.
      const resolveSince = Effect.fnUntraced(function* (cursor: number) {
        if (cursor <= 0 || cursor >= EXPORT_SEQ_FLOOR) return Math.max(cursor, 0);
        const [pruned] = yield* sql<{ readonly through: number }>`
          SELECT last_sequence AS through FROM orchestration_v2_projection_metadata
          WHERE projection_name = 'event-log-pruned-through'`;
        const [event] = yield* sql<{ readonly at: string }>`
          SELECT occurred_at AS at FROM orchestration_events
          WHERE sequence <= ${cursor} ORDER BY sequence DESC LIMIT 1`;
        if (event === undefined || cursor <= (pruned?.through ?? 0)) {
          yield* Console.error(
            `The cursor ${cursor} points into the pruned event log, so every turn this machine still keeps is exported again.`,
          );
          return 0;
        }
        const [resume] = yield* sql<{ readonly seq: number | null }>`
          SELECT COALESCE(
            (SELECT MIN(seq) - 1 FROM orchestration_v2_export_order WHERE at >= ${event.at}),
            (SELECT MAX(seq) FROM orchestration_v2_export_order),
            0
          ) AS seq`;
        return resume?.seq ?? 0;
      });

      // A database the server has not migrated yet has no stamps: its completed runs come from the
      // event log, whose sequence is a cursor the migrated export resumes from by time.
      const readEventPage = Effect.fnUntraced(function* (cursor: number) {
        yield* Console.error(
          "The database is not migrated yet, so turns are read from the event log until the server has started once.",
        );
        const after = cursor >= EXPORT_SEQ_FLOOR ? 0 : Math.max(cursor, 0);
        const [head] = yield* sql<{ readonly head: number | null }>`
          SELECT MAX(sequence) AS head FROM orchestration_events`;
        const upTo = Math.max(head?.head ?? 0, after);
        const events = yield* sql<{
          readonly seq: number;
          readonly at: string;
          readonly payload: string;
        }>`
          SELECT sequence AS seq, occurred_at AS at, payload_json AS payload
          FROM orchestration_events
          WHERE event_type = 'run.updated' AND sequence > ${after} AND sequence <= ${upTo}
          ORDER BY sequence LIMIT ${PAGE_ENTRIES}`;
        const { kept, cut } = page(events);
        const full = !cut && events.length === PAGE_ENTRIES;
        return {
          entries: completedRunEntries(kept),
          more: full,
          next: full || cut ? (kept.at(-1)?.seq ?? after) : upTo,
        };
      });

      const readStampPage = Effect.fnUntraced(function* (cursor: number) {
        const since = yield* resolveSince(cursor);
        const rows = yield* sql<Entry>`
          SELECT seq, kind, id, at FROM orchestration_v2_export_order
          WHERE seq > ${since} ORDER BY seq LIMIT ${PAGE_ENTRIES}`;
        const { kept, cut } = page(rows);
        return {
          entries: kept,
          more: !cut && rows.length === PAGE_ENTRIES,
          next: kept.at(-1)?.seq ?? since,
        };
      });

      const [ready] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_export_order'`;
      const { entries, more, next } =
        ready === undefined ? yield* readEventPage(input.since) : yield* readStampPage(input.since);

      const seenThreads = new Set<string>();
      const readChunk = Effect.fnUntraced(function* (chunk: ReadonlyArray<Entry>) {
        const ids = (kind: string) =>
          chunk.filter((entry) => entry.kind === kind).map((entry) => entry.id);
        const runIds = ids("run");

        const runRows =
          runIds.length === 0
            ? []
            : yield* sql<Row>`
                SELECT run_id AS key, payload_json AS payload
                FROM orchestration_v2_projection_runs WHERE run_id IN ${sql.in(runIds)}`;
        const runs = new Map(runRows.map((row) => [row.key, parse(row.payload)]));
        const starterIds = [...runs.values()].flatMap((run) => str(run.userMessageId) ?? []);
        const starters =
          starterIds.length === 0
            ? new Map<string, Json>()
            : new Map(
                (yield* sql<Row>`
                  SELECT message_id AS key, payload_json AS payload
                  FROM orchestration_v2_projection_messages
                  WHERE message_id IN ${sql.in(starterIds)}`).map((row) => [
                  row.key,
                  parse(row.payload),
                ]),
              );
        const nativeTurns =
          runIds.length === 0
            ? new Map<string, Array<Row>>()
            : groupBy(
                yield* sql<Row>`
                  SELECT a.run_id AS key, pt.payload_json AS payload
                  FROM orchestration_v2_projection_provider_turns pt
                  JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = pt.run_attempt_id
                  WHERE a.run_id IN ${sql.in(runIds)} ORDER BY a.run_id, pt.ordinal`,
              );
        const runItems =
          runIds.length === 0
            ? new Map<string, Array<Row>>()
            : groupBy(
                yield* sql<Row>`
                  SELECT run_id AS key, payload_json AS payload
                  FROM orchestration_v2_projection_turn_items
                  WHERE run_id IN ${sql.in(runIds)}
                    AND type IN ${sql.in([...TOOL_TYPES, "notification"])}
                  ORDER BY run_id, ordinal`,
              );
        const finalIds =
          runIds.length === 0
            ? []
            : yield* sql<{ readonly id: string }>`
                SELECT message_id AS id FROM (
                  SELECT message_id, ROW_NUMBER() OVER (
                    PARTITION BY run_id ORDER BY created_at DESC, message_id DESC
                  ) AS rank
                  FROM orchestration_v2_projection_messages
                  WHERE run_id IN ${sql.in(runIds)} AND role = 'assistant' AND streaming = 0
                ) WHERE rank = 1`;
        const finals =
          finalIds.length === 0
            ? []
            : yield* sql<{ readonly runId: string; readonly payload: string }>`
                SELECT run_id AS "runId", payload_json AS payload
                FROM orchestration_v2_projection_messages
                WHERE message_id IN ${sql.in(finalIds.map((row) => row.id))}`;
        const finalOf = new Map(finals.map((row) => [row.runId, parse(row.payload)]));

        const requestIds = ids("request").map(Number);
        const requestRows =
          requestIds.length === 0
            ? []
            : yield* sql<ModelRequestRow>`
                SELECT r.*, pt.thread_id AS thread_id, a.run_id AS run_id
                FROM orchestration_v2_model_requests r
                LEFT JOIN orchestration_v2_projection_provider_turns pt
                  ON pt.provider_turn_id = r.provider_turn_id
                LEFT JOIN orchestration_v2_projection_run_attempts a
                  ON a.attempt_id = pt.run_attempt_id
                WHERE r.request_pk IN ${sql.in(requestIds)}`;
        const requests = new Map(requestRows.map((row) => [String(row.request_pk), row]));

        const orphanIds = ids("item");
        const orphans =
          orphanIds.length === 0
            ? new Map<string, { readonly threadId: string; readonly payload: string }>()
            : new Map(
                (yield* sql<{
                  readonly id: string;
                  readonly threadId: string;
                  readonly payload: string;
                }>`
                  SELECT turn_item_id AS id, thread_id AS "threadId", payload_json AS payload
                  FROM orchestration_v2_projection_turn_items
                  WHERE turn_item_id IN ${sql.in(orphanIds)}`).map((row) => [row.id, row]),
              );

        // A background command ends with a wake in a later run of its thread, so those are read
        // thread-wide and matched by the command's text.
        const parsedRunItems = new Map(
          [...runItems].map(([runId, rows]) => [runId, rows.map((row) => parse(row.payload))]),
        );
        const parsedOrphans = new Map(
          [...orphans].map(([itemId, orphan]) => [itemId, parse(orphan.payload)]),
        );
        const backgroundCommands = [...parsedRunItems.values(), [...parsedOrphans.values()]]
          .flat()
          .filter((item) => backgroundTaskIdOf(item) !== undefined);
        const wakeRows =
          backgroundCommands.length === 0
            ? []
            : yield* sql<{ readonly payload: string }>`
                SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
                WHERE thread_id IN ${sql.in([
                  ...new Set(backgroundCommands.flatMap((command) => str(command.threadId) ?? [])),
                ])}
                  AND type = 'notification'
                  AND json_extract(payload_json, '$.source.kind') = 'background_command'
                  AND updated_at >= ${backgroundCommands.reduce(
                    (earliest, command) =>
                      (str(command.completedAt) ?? earliest) < earliest
                        ? (str(command.completedAt) ?? earliest)
                        : earliest,
                    "9999",
                  )}
                ORDER BY updated_at`;
        const finishes = matchBackgroundFinishes(
          backgroundCommands,
          wakeRows.map((row) => parse(row.payload)),
        );

        const launchedBy = new Map(
          backgroundCommands.flatMap((command) => {
            const wakeId = finishes.get(str(command.id) ?? "")?.wakeId;
            return wakeId === undefined
              ? []
              : [
                  [
                    wakeId,
                    { commandItemId: str(command.id) ?? "", taskId: backgroundTaskIdOf(command) },
                  ] as const,
                ];
          }),
        );

        const wantedThreads = new Set<string>(ids("thread"));
        for (const run of runs.values()) {
          const threadId = str(run.threadId);
          if (threadId !== undefined) wantedThreads.add(threadId);
        }
        for (const orphan of orphans.values()) wantedThreads.add(orphan.threadId);
        const threadRows =
          wantedThreads.size === 0
            ? []
            : yield* sql<{
                readonly threadId: string;
                readonly payload: string;
                readonly folder: string | null;
                readonly deletedAt: string | null;
              }>`
                SELECT t.thread_id AS "threadId", t.payload_json AS payload,
                  p.workspace_root AS folder, t.deleted_at AS "deletedAt"
                FROM orchestration_v2_projection_threads t
                LEFT JOIN projection_projects p ON p.project_id = t.project_id
                WHERE t.thread_id IN ${sql.in([...wantedThreads])}`;
        const threads = new Map(threadRows.map((row) => [row.threadId, row]));
        // A subagent call without a native ref takes its thread's driver, else its parent's.
        const driverThreads = new Set(wantedThreads);
        for (const row of threadRows) {
          const parent = str(obj(parse(row.payload).lineage).parentThreadId);
          if (parent !== undefined) driverThreads.add(parent);
        }
        const nativeRows =
          driverThreads.size === 0
            ? []
            : yield* sql<{ readonly threadId: string; readonly payload: string }>`
                SELECT thread_id AS "threadId", payload_json AS payload
                FROM orchestration_v2_projection_provider_threads
                WHERE thread_id IN ${sql.in([...driverThreads])}`;
        const natives = groupBy(
          nativeRows.map((row) => ({ key: row.threadId, payload: row.payload })),
        );
        const nativeThreadIds = (threadId: string) =>
          (natives.get(threadId) ?? [])
            .map((row) => obj(parse(row.payload).nativeThreadRef))
            .map((ref) => ({ driver: str(ref.driver), nativeId: str(ref.nativeId) }))
            .filter((ref) => ref.nativeId !== undefined);
        const threadDriver = (threadId: string): string | undefined => {
          const own = nativeThreadIds(threadId).find((ref) => ref.driver !== undefined)?.driver;
          if (own !== undefined) return own;
          const parent = str(obj(parse(threads.get(threadId)?.payload).lineage).parentThreadId);
          return parent === undefined
            ? undefined
            : nativeThreadIds(parent).find((ref) => ref.driver !== undefined)?.driver;
        };

        const out: Array<ExportLine> = [];
        const threadLine = (threadId: string) => {
          if (seenThreads.has(threadId)) return;
          const thread = threads.get(threadId);
          if (thread === undefined) return;
          seenThreads.add(threadId);
          const shell = parse(thread.payload);
          const lineage = obj(shell.lineage);
          out.push({
            kind: "thread",
            threadId,
            projectId: str(shell.projectId),
            title: str(shell.title),
            projectFolder: str(shell.worktreePath) ?? thread.folder ?? undefined,
            parentThreadId: str(lineage.parentThreadId),
            relationshipToParent: str(lineage.relationshipToParent),
            ...(thread.deletedAt ? { deleted: true } : {}),
            nativeThreadIds: nativeThreadIds(threadId),
          });
        };

        for (const entry of chunk) {
          if (entry.kind === "thread") {
            threadLine(entry.id);
          } else if (entry.kind === "run") {
            const run = runs.get(entry.id);
            const threadId = str(run?.threadId);
            if (run === undefined || threadId === undefined) continue;
            threadLine(threadId);
            const runId = entry.id;
            const message = starters.get(str(run.userMessageId) ?? "") ?? {};
            const turns = (nativeTurns.get(runId) ?? []).map((row) => parse(row.payload));
            const modelSelection = obj(run.modelSelection);
            const turnCheck = turnCheckOf(str(run.userMessageId));
            const driver = turns.map((turn) => str(obj(turn.nativeTurnRef).driver)).find(Boolean);
            out.push({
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
                // The user's own words come as a human_message line; any other starter's text
                // names what woke the turn (a turn check, another session, a scheduled task).
                ...(str(message.createdBy) === "user"
                  ? {}
                  : { text: str(message.text)?.slice(0, 2000) }),
                ...(turnCheck === null ? {} : { turnCheck }),
              },
              providerTurns: turns.map((turn) => ({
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
              out.push({
                kind: "human_message",
                threadId,
                runId,
                at: str(message.createdAt),
                text: str(message.text),
              });
            }
            for (const item of parsedRunItems.get(runId) ?? []) {
              if (str(item.type) === "notification") {
                out.push(wakeLine(threadId, runId, item, launchedBy.get(str(item.id) ?? "")));
                continue;
              }
              const line = toolCallLine(
                threadId,
                runId,
                item,
                driver,
                finishes.get(str(item.id) ?? ""),
              );
              if (line !== null) out.push(line);
            }
            const final = finalOf.get(runId);
            if (final !== undefined) {
              out.push({ kind: "final_message", threadId, runId, text: str(final.text) });
            }
          } else if (entry.kind === "request") {
            const request = requests.get(entry.id);
            if (request !== undefined) out.push(modelRequestLine(request));
          } else if (entry.kind === "item") {
            const orphan = orphans.get(entry.id);
            if (orphan === undefined) continue;
            threadLine(orphan.threadId);
            const item = parsedOrphans.get(entry.id) ?? {};
            const line = toolCallLine(
              orphan.threadId,
              null,
              item,
              threadDriver(orphan.threadId),
              finishes.get(str(item.id) ?? ""),
            );
            if (line !== null) out.push(line);
          }
        }
        return out;
      });

      return Stream.fromIterable(chunksOf(entries, CHUNK)).pipe(
        Stream.mapEffect(readChunk),
        Stream.flattenIterable,
        Stream.concat(Stream.succeed<ExportLine>({ kind: "cursor", next, more })),
      );
    }),
  );
