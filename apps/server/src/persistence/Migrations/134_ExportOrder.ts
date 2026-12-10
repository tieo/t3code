import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * `t3 export turns` pages by the order rows were committed, never by a time inside them: a row
 * committed late (a stalled writer, a replay) has an old time and would fall behind a time cursor.
 * Triggers stamp each completed run, finished subagent tool call and thread here, and SQLite's
 * single writer makes the stamps follow commit order. Stamps start above any event sequence, so
 * a cursor from before this table tells the two apart.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE orchestration_v2_export_order (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      at TEXT NOT NULL,
      UNIQUE (kind, id)
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_export_order (seq, kind, id, at)
    VALUES (1000000000000, 'seed', '', '')
  `;
  yield* sql`DELETE FROM orchestration_v2_export_order WHERE kind = 'seed'`;

  // Existing rows are stamped in the order of their own times, the best order there is for them.
  yield* sql`
    INSERT INTO orchestration_v2_export_order (kind, id, at)
    SELECT kind, id, at FROM (
      SELECT 'thread' AS kind, thread_id AS id, created_at AS at
      FROM orchestration_v2_projection_threads
      UNION ALL
      SELECT 'run', run_id, COALESCE(completed_at, requested_at)
      FROM orchestration_v2_projection_runs WHERE status = 'completed'
      UNION ALL
      SELECT 'item', turn_item_id, updated_at
      FROM orchestration_v2_projection_turn_items
      WHERE run_id IS NULL
        AND type IN ('command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent')
        AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
    ) ORDER BY at, id
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_thread_insert
    AFTER INSERT ON orchestration_v2_projection_threads
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_export_order (kind, id, at)
      VALUES ('thread', new.thread_id, new.created_at);
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_thread_deleted
    AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads
    WHEN new.deleted_at IS NOT NULL AND old.deleted_at IS NULL
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_export_order (kind, id, at)
      VALUES ('thread', new.thread_id, new.deleted_at);
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_thread_delete
    AFTER DELETE ON orchestration_v2_projection_threads
    BEGIN
      DELETE FROM orchestration_v2_export_order WHERE kind = 'thread' AND id = old.thread_id;
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_run_insert
    AFTER INSERT ON orchestration_v2_projection_runs
    WHEN new.status = 'completed'
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_export_order (kind, id, at)
      VALUES ('run', new.run_id, COALESCE(new.completed_at, new.requested_at));
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_run_update
    AFTER UPDATE OF status, completed_at ON orchestration_v2_projection_runs
    WHEN new.status = 'completed'
      AND (old.status IS NOT 'completed' OR old.completed_at IS NOT new.completed_at)
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_export_order (kind, id, at)
      VALUES ('run', new.run_id, COALESCE(new.completed_at, new.requested_at));
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_run_delete
    AFTER DELETE ON orchestration_v2_projection_runs
    BEGIN
      DELETE FROM orchestration_v2_export_order WHERE kind = 'run' AND id = old.run_id;
    END
  `;

  // Only items without a run: those of a run are read with it.
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_item_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    WHEN new.run_id IS NULL
      AND new.type IN ('command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent')
      AND new.status IN ('completed', 'failed', 'cancelled', 'interrupted')
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_export_order (kind, id, at)
      VALUES ('item', new.turn_item_id, new.updated_at);
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_item_update
    AFTER UPDATE OF status ON orchestration_v2_projection_turn_items
    WHEN new.run_id IS NULL
      AND new.type IN ('command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent')
      AND new.status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND old.status IS NOT new.status
    BEGIN
      INSERT OR REPLACE INTO orchestration_v2_export_order (kind, id, at)
      VALUES ('item', new.turn_item_id, new.updated_at);
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_item_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    WHEN old.run_id IS NULL
      AND old.type IN ('command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent')
    BEGIN
      DELETE FROM orchestration_v2_export_order WHERE kind = 'item' AND id = old.turn_item_id;
    END
  `;
});
