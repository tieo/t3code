import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { exportTurns } from "./TurnExport.ts";

const exportLines = (input: Parameters<typeof exportTurns>[0]) =>
  Stream.runCollect(exportTurns(input)).pipe(Effect.map((lines) => Array.from(lines)));

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const DRIVERS = ["codex", "claudeAgent", "antigravity", "acp", "opencode", "pi", "fx"] as const;

const plusMs = (iso: string, ms: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.parse(iso) + ms));

const insertRun = (input: {
  readonly driver: string;
  readonly threadId: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly toolMs: number;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { driver, threadId, runId, startedAt, completedAt } = input;
    yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "project:export",
      title: `Thread ${driver}`,
      default_provider: driver,
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: startedAt,
      updated_at: completedAt,
      payload_json: JSON.stringify({ id: threadId, title: `Thread ${driver}` }),
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: runId,
      thread_id: threadId,
      ordinal: 1,
      provider: driver,
      status: "completed",
      requested_at: startedAt,
      completed_at: completedAt,
      provider_instance_id: driver,
      payload_json: JSON.stringify({
        id: runId,
        threadId,
        providerInstanceId: driver,
        modelSelection: { instanceId: driver, model: "model-x" },
        userMessageId: `message:${runId}`,
        status: "completed",
        startedAt,
        completedAt,
      }),
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
      attempt_id: `attempt:${runId}`,
      thread_id: threadId,
      run_id: runId,
      attempt_ordinal: 1,
      root_node_id: `node:${runId}`,
      provider: driver,
      provider_thread_id: `provider-thread:${runId}`,
      status: "completed",
      payload_json: "{}",
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
      provider_turn_id: `provider-turn:${runId}`,
      thread_id: threadId,
      provider_thread_id: `provider-thread:${runId}`,
      node_id: `node:${runId}`,
      run_attempt_id: `attempt:${runId}`,
      ordinal: 1,
      status: "completed",
      started_at: startedAt,
      completed_at: completedAt,
      payload_json: JSON.stringify({
        id: `provider-turn:${runId}`,
        nativeTurnRef: { driver, nativeId: `native-turn:${runId}` },
        startedAt,
        completedAt,
        status: "completed",
        model: "model-x",
      }),
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert({
      turn_item_id: `item:${runId}`,
      thread_id: threadId,
      run_id: runId,
      ordinal: 1,
      type: "command_execution",
      status: "completed",
      updated_at: completedAt,
      payload_json: JSON.stringify({
        id: `item:${runId}`,
        type: "command_execution",
        nativeItemRef: { driver, nativeId: `native-item:${runId}` },
        input: "ls",
        output: "a",
        exitCode: 0,
        status: "completed",
        startedAt,
        completedAt: plusMs(startedAt, input.toolMs),
      }),
    })}`;
  });

const insertSubagentCall = (threadId: string, itemId: string, startedAt: string, ms: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const completedAt = plusMs(startedAt, ms);
    yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "project:export",
      title: "Subagent",
      default_provider: "claudeAgent",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: startedAt,
      updated_at: completedAt,
      payload_json: JSON.stringify({ id: threadId, title: "Subagent" }),
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert({
      turn_item_id: itemId,
      thread_id: threadId,
      run_id: null,
      node_id: `node:${itemId}`,
      ordinal: 1,
      type: "command_execution",
      status: "completed",
      updated_at: completedAt,
      payload_json: JSON.stringify({
        id: itemId,
        type: "command_execution",
        nativeItemRef: { driver: "claudeAgent", nativeId: itemId },
        input: "pnpm test",
        status: "completed",
        startedAt,
        completedAt,
      }),
    })}`;
  });

const kinds = (
  lines: ReadonlyArray<{ readonly kind: string }>,
  kind: string,
): ReadonlyArray<Record<string, unknown>> => lines.filter((line) => line.kind === kind);

it.effect(
  "exports turns and tool calls of every driver from the projection, not the event log",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      // No orchestration_events rows exist: the event log keeps about a day, these runs are older.
      for (const [index, driver] of DRIVERS.entries()) {
        yield* insertRun({
          driver,
          threadId: `thread:${driver}`,
          runId: `run:${driver}`,
          startedAt: `2026-12-0${index + 1}T10:00:00.000Z`,
          completedAt: `2026-12-0${index + 1}T10:00:30.000Z`,
          toolMs: 1500,
        });
      }
      const lines = yield* exportLines({ since: 0 });
      const turns = kinds(lines, "turn");
      const calls = kinds(lines, "tool_call");
      expect(turns.map((turn) => turn.provider)).toEqual([...DRIVERS]);
      expect(turns.map((turn) => turn.durationMs)).toEqual(DRIVERS.map(() => 30_000));
      expect(calls.map((call) => call.driver)).toEqual([...DRIVERS]);
      expect(calls.map((call) => call.durationMs)).toEqual(DRIVERS.map(() => 1500));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("exports tool calls that belong to a subagent thread and no run", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* insertSubagentCall("thread:subagent:a", "item:sub-1", "2026-12-09T09:00:00.000Z", 2500);
    const lines = yield* exportLines({ since: 0 });
    expect(kinds(lines, "tool_call")).toMatchObject([
      {
        threadId: "thread:subagent:a",
        runId: null,
        driver: "claudeAgent",
        tool: "command_execution",
        durationMs: 2500,
      },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the cursor continues after the newest exported work", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* insertRun({
      driver: "codex",
      threadId: "thread:a",
      runId: "run:a",
      startedAt: "2026-12-10T10:00:00.000Z",
      completedAt: "2026-12-10T10:00:10.000Z",
      toolMs: 100,
    });
    const first = yield* exportLines({ since: 0 });
    expect(kinds(first, "turn").map((turn) => turn.runId)).toEqual(["run:a"]);
    const cursor = kinds(first, "cursor")[0]?.next as number;
    expect(kinds(yield* exportLines({ since: cursor }), "turn")).toEqual([]);

    yield* insertRun({
      driver: "pi",
      threadId: "thread:b",
      runId: "run:b",
      startedAt: "2026-12-10T11:59:50.000Z",
      completedAt: "2026-12-10T11:59:59.000Z",
      toolMs: 100,
    });
    const second = yield* exportLines({ since: cursor });
    expect(kinds(second, "turn").map((turn) => turn.runId)).toEqual(["run:b"]);
    expect(
      kinds(yield* exportLines({ since: kinds(second, "cursor")[0]?.next as number }), "turn"),
    ).toEqual([]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an event sequence cursor from an earlier version continues from that event's time", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const sql = yield* SqlClient.SqlClient;
    yield* insertRun({
      driver: "codex",
      threadId: "thread:old",
      runId: "run:old",
      startedAt: "2026-12-10T08:00:00.000Z",
      completedAt: "2026-12-10T08:00:10.000Z",
      toolMs: 100,
    });
    yield* insertRun({
      driver: "claudeAgent",
      threadId: "thread:new",
      runId: "run:new",
      startedAt: "2026-12-10T10:00:00.000Z",
      completedAt: "2026-12-10T10:00:10.000Z",
      toolMs: 100,
    });
    yield* sql`INSERT INTO orchestration_events ${sql.insert({
      event_id: "event:cursor",
      aggregate_kind: "thread",
      stream_id: "thread:old",
      stream_version: 1,
      event_type: "run.updated",
      occurred_at: "2026-12-10T09:00:00.000Z",
      actor_kind: "system",
      payload_json: "{}",
      metadata_json: "{}",
    })}`;
    const [cursor] = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM orchestration_events WHERE event_id = 'event:cursor'`;
    const lines = yield* exportLines({ since: cursor?.sequence ?? 0 });
    expect(kinds(lines, "turn").map((turn) => turn.runId)).toEqual(["run:new"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run committed after an export is read next time, whatever time it completed at", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    yield* insertRun({
      driver: "codex",
      threadId: "thread:first",
      runId: "run:first",
      startedAt: "2026-12-10T11:00:00.000Z",
      completedAt: "2026-12-10T11:00:30.000Z",
      toolMs: 100,
    });
    const cursor = kinds(yield* exportLines({ since: 0 }), "cursor")[0]?.next as number;
    // A stalled writer commits a run that finished before the first export's newest row.
    yield* insertRun({
      driver: "pi",
      threadId: "thread:late",
      runId: "run:late",
      startedAt: "2026-12-10T09:00:00.000Z",
      completedAt: "2026-12-10T09:00:30.000Z",
      toolMs: 100,
    });
    const lines = yield* exportLines({ since: cursor });
    expect(kinds(lines, "turn").map((turn) => turn.runId)).toEqual(["run:late"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("more runs than one page on a single millisecond are all read across pages", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100)
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
      )
      SELECT 'run:tie:' || i, 'thread:tie', i, 'codex', 'completed',
        '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:01.000Z',
        json_object('id', 'run:tie:' || i, 'threadId', 'thread:tie', 'status', 'completed')
      FROM n`;
    const seen = new Set<unknown>();
    let since = 0;
    for (let page = 0; page < 10; page += 1) {
      const lines = yield* exportLines({ since });
      for (const turn of kinds(lines, "turn")) seen.add(turn.runId);
      const cursor = kinds(lines, "cursor")[0];
      since = cursor?.next as number;
      if (cursor?.more !== true) break;
    }
    expect(seen.size).toBe(2100);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "an event sequence cursor inside the pruned log reads everything the projections keep",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun({
        driver: "antigravity",
        threadId: "thread:pruned",
        runId: "run:pruned",
        startedAt: "2026-12-10T10:00:00.000Z",
        completedAt: "2026-12-10T10:00:10.000Z",
        toolMs: 100,
      });
      // A stream head that pruning kept: newer than the run, though the log around it is gone.
      yield* sql`INSERT INTO orchestration_events ${sql.insert({
        sequence: 10,
        event_id: "event:head",
        aggregate_kind: "thread",
        stream_id: "thread:pruned",
        stream_version: 1,
        event_type: "thread.created",
        occurred_at: "2026-12-10T11:00:00.000Z",
        actor_kind: "system",
        payload_json: "{}",
        metadata_json: "{}",
      })}`;
      yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
      VALUES ('event-log-pruned-through', 2, 100, '2026-12-10T02:00:00.000Z')`;
      const lines = yield* exportLines({ since: 50 });
      expect(kinds(lines, "turn").map((turn) => turn.runId)).toEqual(["run:pruned"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a subagent tool call without a native ref takes its thread's driver", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const sql = yield* SqlClient.SqlClient;
    yield* insertSubagentCall("thread:subagent:b", "item:sub-2", "2026-12-09T09:00:00.000Z", 900);
    yield* sql`UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_remove(payload_json, '$.nativeItemRef')
      WHERE turn_item_id = 'item:sub-2'`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads ${sql.insert({
      provider_thread_id: "provider-thread:sub-b",
      thread_id: "thread:subagent:b",
      provider: "codex",
      status: "ready",
      updated_at: "2026-12-09T09:00:00.000Z",
      driver: "codex",
      payload_json: JSON.stringify({ nativeThreadRef: { driver: "codex", nativeId: "n1" } }),
    })}`;
    const lines = yield* exportLines({ since: 0 });
    expect(kinds(lines, "tool_call")).toMatchObject([{ itemId: "item:sub-2", driver: "codex" }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a thread created or deleted after the cursor is named by the next call", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const sql = yield* SqlClient.SqlClient;
    yield* insertSubagentCall("thread:subagent:c", "item:sub-3", "2026-12-09T09:00:00.000Z", 10);
    const cursor = kinds(yield* exportLines({ since: 0 }), "cursor")[0]?.next as number;
    yield* insertSubagentCall("thread:subagent:d", "item:sub-4", "2026-12-09T10:00:00.000Z", 10);
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET deleted_at = '2026-12-10T11:00:00.000Z' WHERE thread_id = 'thread:subagent:c'`;
    const lines = yield* exportLines({ since: cursor });
    expect(
      kinds(lines, "thread").map((thread) => [thread.threadId, thread.deleted ?? false]),
    ).toEqual(
      expect.arrayContaining([
        ["thread:subagent:d", false],
        ["thread:subagent:c", true],
      ]),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a database the server has not migrated yet is read from the event log, and the cursor stays an event sequence",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* insertRun({
        driver: "codex",
        threadId: "thread:behind",
        runId: "run:behind",
        startedAt: "2026-12-10T10:00:00.000Z",
        completedAt: "2026-12-10T10:00:10.000Z",
        toolMs: 100,
      });
      yield* sql`INSERT INTO orchestration_events ${sql.insert({
        sequence: 7,
        event_id: "event:completed",
        aggregate_kind: "thread",
        stream_id: "thread:behind",
        stream_version: 1,
        event_type: "run.updated",
        occurred_at: "2026-12-10T10:00:10.000Z",
        actor_kind: "system",
        payload_json: JSON.stringify({
          id: "run:behind",
          threadId: "thread:behind",
          status: "completed",
        }),
        metadata_json: "{}",
      })}`;
      const lines = yield* exportLines({ since: 0 });
      expect(kinds(lines, "turn").map((turn) => turn.runId)).toEqual(["run:behind"]);
      expect(kinds(lines, "cursor")).toEqual([{ kind: "cursor", next: 7, more: false }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("links a wake, a subagent call and a background command to what they waited on", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const sql = yield* SqlClient.SqlClient;
    yield* insertRun({
      driver: "claudeAgent",
      threadId: "thread:links",
      runId: "run:links",
      startedAt: "2026-12-10T10:00:00.000Z",
      completedAt: "2026-12-10T10:05:00.000Z",
      toolMs: 100,
    });
    const item = (id: string, ordinal: number, type: string, payload: Record<string, unknown>) =>
      sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert({
        turn_item_id: id,
        thread_id: "thread:links",
        run_id: "run:links",
        ordinal,
        type,
        status: "completed",
        updated_at: String(payload.updatedAt),
        payload_json: JSON.stringify({
          id,
          threadId: "thread:links",
          type,
          status: "completed",
          ...payload,
        }),
      })}`;
    // A shell command left running in the background: its own completion is the launch.
    yield* item("item:bg", 2, "command_execution", {
      input: "sleep 60; echo done",
      output: "Command running in background with ID: btest123. Output is being written to: /tmp/o",
      startedAt: "2026-12-10T10:00:01.000Z",
      completedAt: "2026-12-10T10:00:01.300Z",
      updatedAt: "2026-12-10T10:00:01.300Z",
    });
    yield* item("item:sub", 3, "subagent", {
      subagentId: "node:sub",
      childThreadId: "thread:subagent:child",
      prompt: "look around",
      startedAt: "2026-12-10T10:00:02.000Z",
      completedAt: "2026-12-10T10:03:00.000Z",
      updatedAt: "2026-12-10T10:03:00.000Z",
    });
    // The wake that told the agent the command finished, a minute after it started.
    yield* item("item:wake", 4, "notification", {
      source: { kind: "background_command" },
      outcome: "completed",
      summary: 'Command "sleep 60; echo done" finished',
      detail: "sleep 60; echo done",
      startedAt: "2026-12-10T10:01:02.000Z",
      completedAt: "2026-12-10T10:01:02.000Z",
      updatedAt: "2026-12-10T10:01:02.000Z",
    });
    const lines = yield* exportLines({ since: 0 });
    expect(kinds(lines, "tool_call")).toMatchObject([
      { itemId: "item:run:links" },
      {
        itemId: "item:bg",
        background: true,
        backgroundTaskId: "btest123",
        backgroundWakeItemId: "item:wake",
        backgroundFinishedAt: "2026-12-10T10:01:02.000Z",
        backgroundOutcome: "completed",
        backgroundDurationMs: 61_000,
      },
      { itemId: "item:sub", childThreadId: "thread:subagent:child", subagentId: "node:sub" },
    ]);
    expect(kinds(lines, "wake")).toMatchObject([
      {
        threadId: "thread:links",
        runId: "run:links",
        source: "background_command",
        outcome: "completed",
        detail: "sleep 60; echo done",
        commandItemId: "item:bg",
        backgroundTaskId: "btest123",
      },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("exports a model request with its first-token latency and output speed", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const sql = yield* SqlClient.SqlClient;
    yield* insertRun({
      driver: "claudeAgent",
      threadId: "thread:requests",
      runId: "run:requests",
      startedAt: "2026-12-10T10:00:00.000Z",
      completedAt: "2026-12-10T10:00:20.000Z",
      toolMs: 100,
    });
    const at = (iso: string) => Date.parse(iso);
    yield* sql`INSERT INTO orchestration_v2_model_requests ${sql.insert({
      request_id: "msg_1",
      provider_turn_id: "provider-turn:run:requests",
      driver: "claudeAgent",
      provider_instance_id: "seat-a",
      model: "claude-opus-5-5",
      requested_at: at("2026-12-10T10:00:00.000Z"),
      started_at: at("2026-12-10T10:00:01.000Z"),
      first_token_at: at("2026-12-10T10:00:03.000Z"),
      completed_at: at("2026-12-10T10:00:13.000Z"),
      status: "completed",
      input_tokens: 1210,
      cached_input_tokens: 1000,
      cache_write_tokens: 200,
      output_tokens: 500,
      retry: 0,
    })}`;
    const lines = yield* exportLines({ since: 0 });
    expect(kinds(lines, "model_request")).toMatchObject([
      {
        requestId: "msg_1",
        threadId: "thread:requests",
        runId: "run:requests",
        driver: "claudeAgent",
        provider: "seat-a",
        model: "claude-opus-5-5",
        startedAt: "2026-12-10T10:00:01.000Z",
        completedAt: "2026-12-10T10:00:13.000Z",
        inputTokens: 1210,
        cachedInputTokens: 1000,
        cacheWriteTokens: 200,
        outputTokens: 500,
        retry: false,
        durationMs: 12_000,
        firstTokenMs: 3000,
        generationMs: 10_000,
        outputTokensPerSecond: 50,
      },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
