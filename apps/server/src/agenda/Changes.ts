import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// A sliding wake can cover several commits. Keep only the newest sequence per identity,
// including removals, so an idle subscriber can catch up without replaying every write.
export const installAgendaChanges = Effect.fn("Agenda.installChanges")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS agenda_changes (
   sequence INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL UNIQUE
 )`;
  yield* sql`CREATE INDEX IF NOT EXISTS open_items_source_anchor_idx ON open_items(COALESCE(source_thread_id,asker_thread_id),source_message_id)`;
  // A job's receipt belongs to the thread that started it, never to the user's catch up.
  for (const trigger of ["agenda_job_started", "agenda_job_finished", "agenda_job_pruned", "agenda_job_expired"])
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${trigger}`);
  yield* sql`DROP TABLE IF EXISTS agenda_jobs`;
  for (const table of ["open_items", "info_items", "info_answer_outbox"]) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const ref = operation === "DELETE" ? "OLD" : "NEW";
      yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_${table}_${operation}
    AFTER ${operation} ON ${table} BEGIN
     INSERT INTO agenda_changes(item_id) VALUES(${ref}.item_id)
       ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
    END`);
    }
  }
  for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
    const ref = operation === "DELETE" ? "OLD" : "NEW";
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_source_${operation}
   AFTER ${operation} ON agenda_intake BEGIN
    INSERT INTO agenda_changes(item_id)
    SELECT item_id FROM open_items WHERE COALESCE(source_thread_id,asker_thread_id)=${ref}.thread_id AND source_message_id=${ref}.message_id
    ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
   END`);
  }
  for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
    const ref = operation === "DELETE" ? "OLD" : "NEW";
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_visual_${operation}
     AFTER ${operation} ON agenda_visual_events BEGIN
      INSERT INTO agenda_changes(item_id)
      SELECT decision FROM agenda_visual_events WHERE thread_id=${ref}.thread_id AND run_id=${ref}.run_id AND decision IS NOT NULL
      UNION SELECT ${ref}.decision WHERE ${ref}.decision IS NOT NULL
      ${operation === "UPDATE" ? "UNION SELECT OLD.decision WHERE OLD.decision IS NOT NULL" : ""}
      ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
     END`);
  }
  for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
    const held = (ref: string) =>
      `(${ref}.status='queued' AND json_extract(${ref}.payload_json,'$.queueHeld') IS 1)`;
    const ref = operation === "DELETE" ? "OLD" : "NEW";
    const condition = operation === "UPDATE" ? `${held("OLD")} OR ${held("NEW")}` : held(ref);
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_hold_${operation}
      AFTER ${operation} ON orchestration_v2_projection_runs WHEN ${condition} BEGIN
        INSERT INTO agenda_changes(item_id) VALUES('held:'||${ref}.run_id)
        ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
      END`);
  }
  yield* sql`CREATE TRIGGER IF NOT EXISTS agenda_held_owner
    AFTER UPDATE OF archived_at,deleted_at,project_id,title ON orchestration_v2_projection_threads
    WHEN OLD.archived_at IS NOT NEW.archived_at OR OLD.deleted_at IS NOT NEW.deleted_at
      OR OLD.project_id IS NOT NEW.project_id OR OLD.title IS NOT NEW.title
    BEGIN
      INSERT INTO agenda_changes(item_id)
      SELECT 'held:'||run_id FROM orchestration_v2_projection_runs WHERE thread_id=NEW.thread_id AND status='queued'
       AND json_extract(payload_json,'$.queueHeld') IS 1
      ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
    END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS agenda_thread_update
   AFTER UPDATE OF archived_at,deleted_at,project_id,title ON orchestration_v2_projection_threads
   WHEN OLD.archived_at IS NOT NEW.archived_at OR OLD.deleted_at IS NOT NEW.deleted_at
     OR OLD.project_id IS NOT NEW.project_id OR OLD.title IS NOT NEW.title
   BEGIN
    INSERT INTO agenda_changes(item_id)
    SELECT item_id FROM open_items WHERE asker_thread_id=NEW.thread_id OR blocked_on_thread_id=NEW.thread_id OR COALESCE(source_thread_id,asker_thread_id)=NEW.thread_id
    UNION SELECT item_id FROM info_items WHERE thread_id=NEW.thread_id OR thread_id IN (
     SELECT thread_id FROM orchestration_v2_projection_threads
     WHERE json_extract(payload_json,'$.lineage.rootThreadId')=NEW.thread_id
       AND json_extract(payload_json,'$.lineage.relationshipToParent')='subagent'
    )
    ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
   END`;
  // Opening a thread reads its answers. A message from the user replies to its open questions.
  yield* sql`CREATE TRIGGER IF NOT EXISTS agenda_thread_visit
   AFTER UPDATE OF payload_json ON orchestration_v2_projection_threads
   WHEN json_extract(OLD.payload_json,'$.lastVisitedAt') IS NOT json_extract(NEW.payload_json,'$.lastVisitedAt')
   BEGIN
    INSERT INTO agenda_changes(item_id)
    SELECT item_id FROM info_items WHERE thread_id=NEW.thread_id AND kind IN ('result','failure')
      AND seen_at IS NULL AND ended_at IS NULL
    ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
   END`;
  for (const operation of ["INSERT", "UPDATE"]) {
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_user_reply_${operation}
     AFTER ${operation} ON orchestration_v2_projection_messages
     WHEN NEW.role='user' AND NEW.streaming=0 AND json_extract(NEW.payload_json,'$.createdBy')='user'
     BEGIN
      INSERT INTO agenda_changes(item_id)
      SELECT item_id FROM info_items WHERE thread_id=NEW.thread_id AND kind IN ('decide','act')
        AND created_at<NEW.created_at AND answer IS NULL AND done_at IS NULL AND ended_at IS NULL
      ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
     END`);
  }
});
