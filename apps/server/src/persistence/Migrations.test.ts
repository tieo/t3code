import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  // state:svc.data=legacy-shape,current
  it.effect("indexes global run completion windows on upgrade from 204", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 204 });
      const rangePlan = sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT provider, json_extract(payload_json, '$.modelSelection.model'), requested_at,
               json_extract(payload_json, '$.startedAt'), completed_at
        FROM orchestration_v2_projection_runs
        WHERE completed_at >= '2026-01-01T00:00:00.000Z'
          AND completed_at < '2026-01-01T01:00:00.000Z'
      `;
      assert.match((yield* rangePlan)[0]?.detail ?? "", /^SCAN /);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 205 }), [
        [205, "RunCompletionRangeIndex"],
      ]);
      assert.match(
        (yield* rangePlan)[0]?.detail ?? "",
        /SEARCH .* USING INDEX orchestration_v2_projection_runs_completed_at_idx/,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("retires Agenda writers on upgrade while preserving history and other triggers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 193 });
      yield* sql`CREATE TABLE agenda_history (id INTEGER)`;
      yield* sql`CREATE TABLE incoming (id INTEGER)`;
      yield* sql`CREATE TRIGGER agenda_job_started AFTER INSERT ON incoming
        BEGIN INSERT INTO agenda_history VALUES (NEW.id); END`;
      yield* sql`CREATE TRIGGER keep_writer AFTER INSERT ON incoming
        BEGIN INSERT INTO agenda_history VALUES (-NEW.id); END`;
      yield* sql`INSERT INTO incoming VALUES (1)`;
      yield* runMigrations();
      yield* sql`INSERT INTO incoming VALUES (2)`;
      const rows = yield* sql<{ readonly id: number }>`SELECT id FROM agenda_history ORDER BY id`;
      assert.deepStrictEqual(
        rows.map((row) => row.id),
        [-2, -1, 1],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 173 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the authored and resuming message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 196 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;

      yield* runMigrations({ toMigrationInclusive: 199 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_authored_idx",
          "orchestration_v2_projection_messages_resuming_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refreshes the search text of settled messages with multiline or quoted code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 200 });
      const code = "Find `before\nold\\_東京\nafter`.";
      const stale = "Find `before\nold_東京\nafter`.";
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        text: "東京",
        start: 0,
        end: 2,
        prefix: "",
        suffix: "",
      });
      const insert = (
        id: string,
        streaming: number,
        text: string,
        searchText: string | null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insert("code", 0, code, stale);
      yield* insert("quote", 0, `See \`${quote}\`.`, null);
      yield* insert("streaming", 1, code, stale);

      yield* runMigrations({ toMigrationInclusive: 201 });

      const rows = yield* sql`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "code", search_text: null, cjk_bigrams: "東京" },
        { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
        { message_id: "streaming", search_text: stale, cjk_bigrams: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  // state:shell-read=targeted,global
  it.effect(
    "seeks recent shell background commands in the sparse index, past malformed output",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 205 });
        yield* sql`DROP INDEX orchestration_v2_projection_turn_items_background_command_idx`;
        yield* sql`
          CREATE INDEX orchestration_v2_projection_turn_items_background_command_idx
          ON orchestration_v2_projection_turn_items(updated_at, thread_id)
          WHERE type = 'command_execution' AND status = 'completed'
            AND CASE WHEN json_valid(json_extract(payload_json, '$.output'))
              THEN json_extract(json_extract(payload_json, '$.output'), '$.execution_state')
            END = 'background_running'
        `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          ('bg-object', 'thread-a', 1, 'command_execution', 'completed',
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            '{"output":{"execution_state":"background_running"}}'),
          ('bg-string', 'thread-a', 2, 'command_execution', 'completed',
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            '{"output":"{\\"execution_state\\":\\"background_running\\"}"}'),
          ('bg-other-thread', 'thread-b', 3, 'command_execution', 'completed',
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            '{"output":{"execution_state":"background_running"}}'),
          ('bg-old', 'thread-a', 4, 'command_execution', 'completed',
            '2020-01-01T00:00:00.000Z', '{"output":{"execution_state":"background_running"}}'),
          ('bg-malformed', 'thread-a', 5, 'command_execution', 'completed',
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '{"output":"{not json"}'),
          ('bg-terminal', 'thread-a', 6, 'command_execution', 'completed',
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '{"output":{"execution_state":"completed"}}')
      `;
        assert.deepStrictEqual(yield* runMigrations(), [
          [206, "GuardBackgroundCommandIndexPayload"],
        ]);
        yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_json = 'invalid JSON' WHERE turn_item_id = 'bg-malformed'
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_json = ${'{"deep":' + "[".repeat(1001) + "]".repeat(1001) + "}"}
          WHERE turn_item_id = 'bg-terminal'
        `;
        // Spelled as in ProjectionStore's completed-command branch so the partial index serves it.
        const backgroundRunning = `
        CASE WHEN json_valid(payload_json) THEN
          CASE WHEN json_valid(json_extract(payload_json, '$.output'))
            THEN json_extract(json_extract(payload_json, '$.output'), '$.execution_state')
          END
        END = 'background_running'`;
        // The 2026-12-28T22:12:00Z cutoff is a real-data sample: no sampled poll fell inside it,
        // while the early cutoff returns the 2020 poll, so historical wakes are preserved.
        const fiveHoursAgo = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-5 hours')";
        for (const [label, threadFilter, cutoff, expected] of [
          ["targeted", "AND i.thread_id IN ('thread-a')", fiveHoursAgo, ["bg-object", "bg-string"]],
          ["full", "", fiveHoursAgo, ["bg-object", "bg-other-thread", "bg-string"]],
          [
            "sample cutoff",
            "AND i.thread_id IN ('thread-a')",
            "'2026-12-28T22:12:00.000Z'",
            ["bg-object", "bg-string"],
          ],
          [
            "early cutoff",
            "AND i.thread_id IN ('thread-a')",
            "'2019-01-01T00:00:00.000Z'",
            ["bg-object", "bg-old", "bg-string"],
          ],
        ] as const) {
          const predicate = backgroundRunning.replaceAll("payload_json", "i.payload_json");
          const select = `
          SELECT i.turn_item_id FROM orchestration_v2_projection_turn_items i
            INDEXED BY orchestration_v2_projection_turn_items_background_command_idx
          WHERE i.type = 'command_execution' AND i.status = 'completed'
            AND i.updated_at >= ${cutoff}
            AND ${predicate}
            ${threadFilter}`;
          const rows = yield* sql.unsafe<{ readonly turn_item_id: string }>(
            `SELECT turn_item_id FROM (${select}) ORDER BY turn_item_id`,
          );
          assert.deepStrictEqual(
            rows.map((row) => row.turn_item_id),
            [...expected],
            label,
          );
          const plan = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${select}`,
          );
          const details = plan.map((row) => row.detail).join("\n");
          assert.include(
            details,
            "orchestration_v2_projection_turn_items_background_command_idx (updated_at>?)",
            label,
          );
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("indexes provider turns by thread and start or completion time", () =>
    Effect.gen(function* () {
      // state:svc.scale=one,typical
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 202 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id,
          ordinal, status, started_at, completed_at, payload_json
        )
        VALUES
          ('pt-old', 'thread-a', 'pth-a', 'node-1', NULL, 1, 'completed',
            '2026-12-29T00:00:00.000Z', '2026-12-29T00:01:00.000Z', '{}'),
          ('pt-win-2', 'thread-a', 'pth-a', 'node-1', NULL, 3, 'completed',
            '2026-12-29T10:00:00.000Z', '2026-12-29T10:02:00.000Z', '{}'),
          ('pt-win-1', 'thread-a', 'pth-a', 'node-1', NULL, 2, 'completed',
            '2026-12-29T10:00:00.000Z', '2026-12-29T10:01:00.000Z', '{}'),
          ('pt-incomplete', 'thread-a', 'pth-a', 'node-1', NULL, 4, 'running',
            '2026-12-29T11:00:00.000Z', NULL, '{}'),
          ('pt-other', 'thread-b', 'pth-b', 'node-2', NULL, 1, 'completed',
            '2026-12-29T10:00:00.000Z', '2026-12-29T10:01:00.000Z', '{}')
      `;

      yield* runMigrations({ toMigrationInclusive: 203 });

      const startedRange = `
        SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = 'thread-a' AND started_at >= '2026-12-29T06:00:00.000Z'
        ORDER BY started_at, ordinal`;
      const startedRows = yield* sql.unsafe<{ readonly provider_turn_id: string }>(startedRange);
      assert.deepStrictEqual(
        startedRows.map((row) => row.provider_turn_id),
        ["pt-win-1", "pt-win-2", "pt-incomplete"],
      );
      const startedPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${startedRange}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(
        startedPlan,
        "orchestration_v2_projection_provider_turns_thread_started_idx (thread_id=? AND started_at>?)",
      );
      assert.notInclude(startedPlan, "USE TEMP B-TREE");

      const startedPrev = `
        SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = 'thread-a' AND started_at < '2026-12-29T06:00:00.000Z'
        ORDER BY started_at DESC, ordinal DESC LIMIT 1`;
      const prevRows = yield* sql.unsafe<{ readonly provider_turn_id: string }>(startedPrev);
      assert.deepStrictEqual(
        prevRows.map((row) => row.provider_turn_id),
        ["pt-old"],
      );
      const prevPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${startedPrev}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(
        prevPlan,
        "orchestration_v2_projection_provider_turns_thread_started_idx (thread_id=? AND started_at<?)",
      );
      assert.notInclude(prevPlan, "USE TEMP B-TREE");

      const completedRange = `
        SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = 'thread-a'
          AND completed_at >= '2026-12-29T06:00:00.000Z'
          AND completed_at < '2026-12-29T12:00:00.000Z'`;
      const completedRows = yield* sql.unsafe<{ readonly provider_turn_id: string }>(
        completedRange,
      );
      assert.deepStrictEqual(completedRows.map((row) => row.provider_turn_id).toSorted(), [
        "pt-win-1",
        "pt-win-2",
      ]);
      const completedPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${completedRange}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(
        completedPlan,
        "orchestration_v2_projection_provider_turns_thread_completed_idx (thread_id=? AND completed_at>? AND completed_at<?)",
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
