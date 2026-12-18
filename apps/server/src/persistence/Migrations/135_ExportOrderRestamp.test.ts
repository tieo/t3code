import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../Sqlite.ts";

const stamp = (kind: string, id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly seq: number; readonly at: string }>`
      SELECT seq, at FROM orchestration_v2_export_order WHERE kind = ${kind} AND id = ${id}`;
    return rows;
  });

// The projection writes rows with INSERT ... ON CONFLICT DO UPDATE, so a stamp trigger that
// replaces an existing stamp runs under the outer statement's conflict policy.
const upsertThread = (deletedAt: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        'thread:upsert', 'project', 't', 'codex', 'full-access', 'default',
        '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z', NULL, ${deletedAt}, '{}'
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        updated_at = excluded.updated_at, deleted_at = excluded.deleted_at,
        payload_json = excluded.payload_json`;
  });

const upsertRun = (completedAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
      ) VALUES (
        'run:upsert', 'thread:upsert', 1, 'codex', 'completed',
        '2026-12-10T10:00:00.000Z', ${completedAt}, '{}'
      )
      ON CONFLICT (run_id) DO UPDATE SET
        status = excluded.status, completed_at = excluded.completed_at,
        payload_json = excluded.payload_json`;
  });

const upsertItem = (status: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        'item:upsert', 'thread:upsert', NULL, 1, 'command_execution', ${status},
        '2026-12-10T10:00:00.000Z', '{}'
      )
      ON CONFLICT (turn_item_id) DO UPDATE SET
        status = excluded.status, updated_at = excluded.updated_at,
        payload_json = excluded.payload_json`;
  });

it.effect("a thread created, deleted twice, restored and deleted again keeps one stamp", () =>
  Effect.gen(function* () {
    yield* upsertThread(null);
    const [created] = yield* stamp("thread", "thread:upsert");
    yield* upsertThread("2026-12-10T11:00:00.000Z");
    yield* upsertThread("2026-12-10T11:00:00.000Z");
    const [deleted] = yield* stamp("thread", "thread:upsert");
    assert.isAbove(deleted?.seq ?? 0, created?.seq ?? 0);
    yield* upsertThread(null);
    yield* upsertThread("2026-12-10T12:00:00.000Z");
    const rows = yield* stamp("thread", "thread:upsert");
    assert.lengthOf(rows, 1);
    assert.isAbove(rows[0]?.seq ?? 0, deleted?.seq ?? 0);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'thread:upsert'`;
    assert.lengthOf(yield* stamp("thread", "thread:upsert"), 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run completed again by a replay keeps one stamp, newer than the first", () =>
  Effect.gen(function* () {
    yield* upsertRun("2026-12-10T10:05:00.000Z");
    const [first] = yield* stamp("run", "run:upsert");
    yield* upsertRun("2026-12-10T10:06:00.000Z");
    yield* upsertRun("2026-12-10T10:06:00.000Z");
    const rows = yield* stamp("run", "run:upsert");
    assert.lengthOf(rows, 1);
    assert.isAbove(rows[0]?.seq ?? 0, first?.seq ?? 0);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run:upsert'`;
    assert.lengthOf(yield* stamp("run", "run:upsert"), 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run-less tool call that finishes, then fails on replay, keeps one stamp", () =>
  Effect.gen(function* () {
    yield* upsertItem("running");
    assert.lengthOf(yield* stamp("item", "item:upsert"), 0);
    yield* upsertItem("completed");
    const [first] = yield* stamp("item", "item:upsert");
    yield* upsertItem("failed");
    yield* upsertItem("completed");
    const rows = yield* stamp("item", "item:upsert");
    assert.lengthOf(rows, 1);
    assert.isAbove(rows[0]?.seq ?? 0, first?.seq ?? 0);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item:upsert'`;
    assert.lengthOf(yield* stamp("item", "item:upsert"), 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
