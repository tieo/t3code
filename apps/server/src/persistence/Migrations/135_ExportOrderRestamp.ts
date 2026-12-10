import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const TOOL_TYPES = `'command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent'`;
const FINISHED = `'completed', 'failed', 'cancelled', 'interrupted'`;

/**
 * Re-stamping a row deletes its stamp and inserts a new one. Migration 134 used INSERT OR REPLACE,
 * but a statement that fires a trigger overrides the trigger's conflict policy with its own, so a
 * projection upsert (INSERT ... ON CONFLICT DO UPDATE) turned the replace into a UNIQUE failure
 * on the second stamp of a row.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const restamp = (kind: string, id: string, at: string) =>
    `DELETE FROM orchestration_v2_export_order WHERE kind = '${kind}' AND id = ${id};
     INSERT INTO orchestration_v2_export_order (kind, id, at) VALUES ('${kind}', ${id}, ${at});`;

  for (const name of [
    "thread_insert",
    "thread_deleted",
    "run_insert",
    "run_update",
    "item_insert",
    "item_update",
  ]) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS orchestration_v2_export_order_${name}`);
  }

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_export_order_thread_insert
    AFTER INSERT ON orchestration_v2_projection_threads
    BEGIN
      ${restamp("thread", "new.thread_id", "new.created_at")}
    END`);
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_export_order_thread_deleted
    AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads
    WHEN new.deleted_at IS NOT NULL AND old.deleted_at IS NOT new.deleted_at
    BEGIN
      ${restamp("thread", "new.thread_id", "new.deleted_at")}
    END`);
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_export_order_run_insert
    AFTER INSERT ON orchestration_v2_projection_runs
    WHEN new.status = 'completed'
    BEGIN
      ${restamp("run", "new.run_id", "COALESCE(new.completed_at, new.requested_at)")}
    END`);
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_export_order_run_update
    AFTER UPDATE OF status, completed_at ON orchestration_v2_projection_runs
    WHEN new.status = 'completed'
      AND (old.status IS NOT 'completed' OR old.completed_at IS NOT new.completed_at)
    BEGIN
      ${restamp("run", "new.run_id", "COALESCE(new.completed_at, new.requested_at)")}
    END`);
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_export_order_item_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    WHEN new.run_id IS NULL AND new.type IN (${TOOL_TYPES}) AND new.status IN (${FINISHED})
    BEGIN
      ${restamp("item", "new.turn_item_id", "new.updated_at")}
    END`);
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_export_order_item_update
    AFTER UPDATE OF status ON orchestration_v2_projection_turn_items
    WHEN new.run_id IS NULL AND new.type IN (${TOOL_TYPES}) AND new.status IN (${FINISHED})
      AND old.status IS NOT new.status
    BEGIN
      ${restamp("item", "new.turn_item_id", "new.updated_at")}
    END`);
});
