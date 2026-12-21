import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** The change log and the assistant's own tables in it, which the assistant installs without the Agenda's. */
export const installAssistantChanges = Effect.fn("Agenda.installAssistantChanges")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS agenda_changes (
   sequence INTEGER PRIMARY KEY AUTOINCREMENT, item_id TEXT NOT NULL UNIQUE
 )`;
  // The assistant's store: a row of the Agenda changes with its item, line, ask or entry.
  for (const [table, key] of [
    ["agenda_assistant_shadow_items", "item_id"],
    ["agenda_assistant_shadow_lines", "item_id"],
    ["agenda_assistant_shadow_asks", "item_id"],
    ["agenda_assistant_shadow_evidence", "item_id"],
  ] as const) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const ref = operation === "DELETE" ? "OLD" : "NEW";
      yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_${table}_${operation}
    AFTER ${operation} ON ${table} BEGIN
     INSERT INTO agenda_changes(item_id) VALUES(${ref}.${key})
       ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
    END`);
    }
  }
  // The receipt, its observing run and a human message can arrive in any
  // order. Invalidate the affected child rows even when the receipt is unchanged.
  const invalidate = (threads: string) => `
      INSERT INTO agenda_changes(item_id)
      SELECT CASE kind WHEN 'decide' THEN 'shadow:'||message_id ELSE entry_id END
      FROM agenda_assistant_shadow_entries
      WHERE thread_id IN (${threads}) AND decision_state='open'
        AND (kind='decide' OR (kind='answer' AND question_message_id IS NULL))
      ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;`;
  for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
    const refs = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "DELETE" ? "OLD" : "NEW"];
    const update = operation === "UPDATE";
    const receipt = refs
      .map(
        (ref) =>
          `SELECT ${ref}.child_thread_id WHERE ${ref}.completion_delivery_state IS 'acknowledged'`,
      )
      .join(" UNION ");
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS agenda_delegate_receipt_${operation}`);
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_delegate_delivery_${operation}
      AFTER ${operation} ON orchestration_v2_projection_subagents
      WHEN ${refs.map((ref) => `${ref}.completion_delivery_state IS 'acknowledged'`).join(" OR ")}
      BEGIN ${invalidate(receipt)} END`);
    const observers = refs
      .map(
        (ref) => `SELECT child_thread_id FROM orchestration_v2_projection_subagents
      WHERE thread_id=${ref}.thread_id AND status='completed' AND completion_delivery_state='acknowledged'
        AND json_extract(payload_json,'$.completionDelivery.observedByRunId')=${ref}.run_id`,
      )
      .join(" UNION ");
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_delegate_observer_${operation}
      AFTER ${operation}${update ? " OF thread_id, run_id" : ""} ON orchestration_v2_projection_runs
      ${update ? "WHEN OLD.thread_id IS NOT NEW.thread_id OR OLD.run_id IS NOT NEW.run_id" : ""}
      BEGIN ${invalidate(observers)} END`);
    const human = (ref: string) =>
      `(${ref}.role='user' AND json_extract(${ref}.payload_json,'$.createdBy')='user')`;
    const children = refs
      .map(
        (ref) => `SELECT child_thread_id FROM orchestration_v2_projection_subagents
      WHERE child_thread_id=${ref}.thread_id AND completion_delivery_state='acknowledged'`,
      )
      .join(" UNION ");
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_delegate_human_${operation}
      AFTER ${operation} ON orchestration_v2_projection_messages
      WHEN (${refs.map(human).join(" OR ")})
      ${update ? `AND (OLD.thread_id IS NOT NEW.thread_id OR OLD.created_at IS NOT NEW.created_at OR ${human("OLD")} IS NOT ${human("NEW")})` : ""}
      BEGIN ${invalidate(children)} END`);
  }
  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_delegate_lineage
    AFTER UPDATE OF payload_json ON orchestration_v2_projection_threads
    WHEN json_extract(OLD.payload_json,'$.lineage.parentThreadId') IS NOT json_extract(NEW.payload_json,'$.lineage.parentThreadId')
      OR json_extract(OLD.payload_json,'$.lineage.relationshipToParent') IS NOT json_extract(NEW.payload_json,'$.lineage.relationshipToParent')
    BEGIN ${invalidate("SELECT NEW.thread_id")} END`);
  // Decisions share a message row. Each action can be completed independently.
  for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
    const ref = operation === "DELETE" ? "OLD" : "NEW";
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS agenda_agenda_assistant_shadow_entries_${operation}`);
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS agenda_shadow_entries_${operation}`);
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_shadow_rows_${operation}
    AFTER ${operation} ON agenda_assistant_shadow_entries BEGIN
     INSERT INTO agenda_changes(item_id) VALUES(CASE ${ref}.kind
       WHEN 'decide' THEN 'shadow:'||${ref}.message_id
       WHEN 'act' THEN 'act:'||${ref}.entry_id
       ELSE ${ref}.entry_id END)
       ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
    END`);
  }
});

// A sliding wake can cover several commits. Keep only the newest sequence per identity,
// including removals, so an idle subscriber can catch up without replaying every write.
export const installAgendaChanges = Effect.fn("Agenda.installChanges")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* installAssistantChanges(sql);
  yield* sql`CREATE INDEX IF NOT EXISTS open_items_source_anchor_idx ON open_items(COALESCE(source_thread_id,asker_thread_id),source_message_id)`;
  yield* sql`CREATE TABLE IF NOT EXISTS agenda_jobs (
   item_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,label TEXT NOT NULL,state TEXT NOT NULL,
   created_at TEXT NOT NULL,ended_at TEXT,exit_code INTEGER,seen_at TEXT
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX IF NOT EXISTS agenda_jobs_thread ON agenda_jobs(thread_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS agenda_jobs_retention ON agenda_jobs(ended_at) WHERE ended_at IS NOT NULL`;
  for (const table of ["open_items", "info_items", "agenda_jobs"]) {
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
    yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_decision_mock_${operation}
    AFTER ${operation} ON agenda_decision_mocks BEGIN
     INSERT INTO agenda_changes(item_id) VALUES(${ref}.entry_id)
       ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
    END`);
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
    UNION SELECT item_id FROM agenda_jobs WHERE thread_id=NEW.thread_id
    UNION SELECT item_id FROM info_items WHERE thread_id=NEW.thread_id OR thread_id IN (
     SELECT thread_id FROM orchestration_v2_projection_threads
     WHERE json_extract(payload_json,'$.lineage.rootThreadId')=NEW.thread_id
       AND json_extract(payload_json,'$.lineage.relationshipToParent')='subagent'
    )
    ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
   END`;
  // Opening a thread reads the results it holds.
  // The assistant's answers leave the same way; decisions stay until answered.
  yield* sql`DROP TRIGGER IF EXISTS agenda_thread_visit`;
  yield* sql`CREATE TRIGGER agenda_thread_visit
   AFTER UPDATE OF payload_json ON orchestration_v2_projection_threads
   WHEN json_extract(OLD.payload_json,'$.lastVisitedAt') IS NOT json_extract(NEW.payload_json,'$.lastVisitedAt')
   BEGIN
    INSERT INTO agenda_changes(item_id)
    SELECT item_id FROM info_items WHERE thread_id=NEW.thread_id AND kind IN ('result','failure') AND seen_at IS NULL
    UNION SELECT entry_id FROM agenda_assistant_shadow_entries
     WHERE thread_id=NEW.thread_id AND kind='answer' AND decision_state='open'
    ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence;
   END`;
  // A thread that handed itself to another environment: what waited on it follows there, and what
  // was read from its messages here no longer describes anything this environment holds.
  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_thread_departed
    AFTER UPDATE OF payload_json ON orchestration_v2_projection_threads
    WHEN json_extract(NEW.payload_json,'$.handoff.state')='departed'
      AND json_extract(OLD.payload_json,'$.handoff.state') IS NOT 'departed'
    BEGIN
      UPDATE open_items SET blocked_on_thread_id=NULL,
        remote_blocker=json_object('environmentId',json_extract(NEW.payload_json,'$.handoff.environmentId'),
          'threadId',json_extract(NEW.payload_json,'$.handoff.threadId'))
      WHERE closed_at IS NULL AND blocked_on_thread_id=NEW.thread_id
        AND json_extract(NEW.payload_json,'$.handoff.environmentId') IS NOT NULL
        AND json_extract(NEW.payload_json,'$.handoff.threadId') IS NOT NULL;
      DELETE FROM agenda_intake WHERE thread_id=NEW.thread_id;
      DELETE FROM agenda_visual_events WHERE thread_id=NEW.thread_id;
      DELETE FROM agenda_extraction_progress WHERE thread_id=NEW.thread_id;
    END`);
});

// The Zen status slot is shared by a thread. Agenda follows each attempt independently.
// Register after Jobs has upgraded its source table. Keep command text and logs out of the index.
export const installAgendaJobs = Effect.fn("Agenda.installJobs")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TRIGGER IF NOT EXISTS agenda_job_started AFTER INSERT ON t3_jobs
 WHEN NEW.state='running' AND NEW.receipt_only_on_success=0 AND trim(NEW.label)!=''
 BEGIN
  INSERT INTO agenda_jobs(item_id,thread_id,label,state,created_at)
  VALUES('info:job:'||NEW.job_id,NEW.thread_id,NEW.label,NEW.state,NEW.created_at);
 END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS agenda_job_finished AFTER UPDATE OF state ON t3_jobs
 WHEN OLD.state='running' AND NEW.state!='running'
 BEGIN
  DELETE FROM agenda_jobs WHERE item_id='info:job:'||NEW.job_id AND (NEW.stop_reason IS NOT NULL OR NEW.state='stopped');
  INSERT INTO agenda_jobs(item_id,thread_id,label,state,created_at,ended_at,exit_code)
   SELECT 'info:job:'||NEW.job_id,NEW.thread_id,NEW.label,NEW.state,NEW.created_at,NEW.ended_at,NEW.exit_code
   WHERE NEW.stop_reason IS NULL AND NEW.state!='stopped' AND trim(NEW.label)!=''
    AND (NEW.receipt_only_on_success=0 OR NEW.state!='exited')
   ON CONFLICT(item_id) DO UPDATE SET state=excluded.state,ended_at=excluded.ended_at,exit_code=excluded.exit_code;
 END`;
  // Job files expire before the card retention window. Keep only unseen terminal receipts.
  yield* sql`DROP TRIGGER IF EXISTS agenda_job_expired`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS agenda_job_pruned AFTER DELETE ON t3_jobs BEGIN
  DELETE FROM agenda_jobs WHERE item_id='info:job:'||OLD.job_id
   AND (ended_at IS NULL OR seen_at IS NOT NULL);
 END`;
  yield* sql`INSERT OR IGNORE INTO agenda_jobs(item_id,thread_id,label,state,created_at)
  SELECT 'info:job:'||job_id,thread_id,label,state,created_at FROM t3_jobs
  WHERE state='running' AND receipt_only_on_success=0 AND stop_reason IS NULL AND trim(label)!=''`;
});
