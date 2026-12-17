import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// Both the event sink and card service can start independently. Fork tables stay
// outside the upstream migration sequence, including the first covered event.
export const installAgendaSchema = Effect.fn("Agenda.installSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      // The event log is pruned. Preserve new unresolved source positions alongside the
      // projection watermark, without copying message text or scanning prior transcripts.
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_intake (
    thread_id TEXT NOT NULL, message_id TEXT NOT NULL, sequence INTEGER NOT NULL,
    role TEXT NOT NULL, revision TEXT NOT NULL, created_at TEXT NOT NULL,
    extraction_json TEXT, extractor_version INTEGER, run_id TEXT,
    PRIMARY KEY(thread_id,message_id)
  ) WITHOUT ROWID`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_intake_sequence ON agenda_intake(sequence)`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_checkpoint (
    source TEXT PRIMARY KEY, first_sequence INTEGER NOT NULL
  ) WITHOUT ROWID`;
      yield* sql`INSERT OR IGNORE INTO agenda_checkpoint (source,first_sequence)
    SELECT 'thread-projections',COALESCE(MAX(sequence),0)+1 FROM orchestration_events`;

      yield* sql`CREATE TABLE IF NOT EXISTS agenda_visual_events (
  turn_item_id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,run_id TEXT NOT NULL,ordinal INTEGER NOT NULL,
  sequence INTEGER NOT NULL,decision TEXT,attachment_id TEXT,title TEXT,height INTEGER
 ) WITHOUT ROWID`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_visual_run ON agenda_visual_events(thread_id,run_id,ordinal)`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_visual_decision ON agenda_visual_events(decision) WHERE decision IS NOT NULL`;
      // Each decision ends its own presentation. A deleted decision still separates adjacent ones.
      yield* sql`CREATE VIEW IF NOT EXISTS agenda_visuals AS SELECT d.decision,d.thread_id,v.ordinal,v.attachment_id,v.title,v.height
  FROM agenda_visual_events d JOIN agenda_visual_events v ON v.thread_id=d.thread_id AND v.run_id=d.run_id
   AND v.ordinal<d.ordinal AND v.attachment_id IS NOT NULL
  WHERE d.decision IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM agenda_visual_events boundary
   WHERE boundary.thread_id=d.thread_id AND boundary.run_id=d.run_id AND boundary.attachment_id IS NULL
    AND boundary.ordinal>v.ordinal AND boundary.ordinal<d.ordinal)`;

      yield* sql`INSERT OR IGNORE INTO agenda_checkpoint (source,first_sequence)
    SELECT 'extraction',COALESCE((SELECT seq FROM sqlite_sequence WHERE name='orchestration_events'),0)+1`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_extraction_progress (
    thread_id TEXT PRIMARY KEY, last_sequence INTEGER NOT NULL, processed INTEGER NOT NULL,
    scanned_units INTEGER NOT NULL
  ) WITHOUT ROWID`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_intake_run ON agenda_intake(thread_id,run_id,role,sequence) WHERE run_id IS NOT NULL`;
      yield* sql`CREATE VIEW IF NOT EXISTS agenda_candidates AS
    SELECT i.thread_id,i.message_id,i.sequence,i.revision,i.role,i.run_id,i.extractor_version,
      json_extract(s.value,'$.kind') AS kind,json_extract(s.value,'$.start') AS start_offset,
      json_extract(s.value,'$.end') AS end_offset,json_extract(i.extraction_json,'$.truncated') AS truncated
    FROM agenda_intake i
    JOIN orchestration_v2_projection_messages m ON m.thread_id=i.thread_id AND m.message_id=i.message_id
      AND m.role=i.role AND m.streaming=0 AND m.updated_at=i.revision
    JOIN json_each(i.extraction_json,'$.spans') s`;
      // Run membership suggests context only. Never infer which span a user authorized.
      yield* sql`CREATE VIEW IF NOT EXISTS agenda_link_suggestions AS
    SELECT p.thread_id,p.message_id,p.sequence,p.start_offset,u.message_id AS suggested_message_id,u.sequence AS suggested_sequence
    FROM agenda_candidates p JOIN agenda_intake u
      ON u.thread_id=p.thread_id AND u.run_id=p.run_id AND u.role='user' AND u.sequence<p.sequence
    JOIN orchestration_v2_projection_messages m ON m.thread_id=u.thread_id AND m.message_id=u.message_id
      AND m.role=u.role AND m.streaming=0 AND m.updated_at=u.revision
    WHERE p.kind='promise' AND json_array_length(u.extraction_json,'$.spans')>0
    AND NOT EXISTS (SELECT 1 FROM agenda_intake other
      WHERE other.thread_id=p.thread_id AND other.run_id=p.run_id AND other.role='user'
        AND other.sequence<p.sequence AND other.message_id!=u.message_id)`;

      // One stored mock per option of a decide entry, or the reason there is none. The href is what
      // the session wrote, so a changed link is told from a re-read one.
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_decision_mocks (
    entry_id TEXT NOT NULL, option_id TEXT NOT NULL, href TEXT NOT NULL,
    attachment_id TEXT, title TEXT, bytes INTEGER, height INTEGER, thumbnail_attachment_id TEXT,
    missing TEXT, reason TEXT, PRIMARY KEY(entry_id,option_id)
  ) WITHOUT ROWID`;

      yield* sql`CREATE INDEX IF NOT EXISTS agenda_intake_thread_position ON agenda_intake(thread_id,sequence DESC)`;
      // Each position identifies a single committed event in this environment.
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_reviews (
 sequence INTEGER NOT NULL, start_offset INTEGER NOT NULL, extractor_version INTEGER NOT NULL,
 version INTEGER NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
 action TEXT NOT NULL, target TEXT, decided_at TEXT NOT NULL,
 PRIMARY KEY(sequence,start_offset,extractor_version,version)
 ) WITHOUT ROWID`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_reviews_target ON agenda_reviews(target) WHERE target IS NOT NULL`;
      yield* sql`CREATE VIEW IF NOT EXISTS agenda_review_current AS SELECT r.* FROM agenda_reviews r
 WHERE NOT EXISTS (SELECT 1 FROM agenda_reviews newer WHERE newer.sequence=r.sequence AND
 newer.start_offset=r.start_offset AND newer.extractor_version=r.extractor_version AND newer.version>r.version)`;

      // The wake channel can coalesce commits. A counter also survives deletion of the last span.
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_review_activity(thread_id TEXT PRIMARY KEY,revision INTEGER NOT NULL) WITHOUT ROWID`;
      const spans = (row: string) => `json_array_length(${row}.extraction_json,'$.spans')>0`;
      for (const [table, event, row, condition] of [
        ["agenda_intake", "INSERT", "NEW", spans("NEW")],
        ["agenda_intake", "DELETE", "OLD", spans("OLD")],
        [
          "agenda_intake",
          "UPDATE",
          "NEW",
          `(${spans("OLD")} OR ${spans("NEW")}) AND NEW.sequence<>OLD.sequence`,
        ],
        ["agenda_reviews", "INSERT", "NEW", "1"],
      ] as const) {
        yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_review_activity_${table}_${event} AFTER ${event} ON ${table}
 WHEN ${condition} BEGIN
 INSERT INTO agenda_review_activity(thread_id,revision) VALUES(${row}.thread_id,1)
 ON CONFLICT(thread_id) DO UPDATE SET revision=revision+1;
 END`);
      }

      // Scope revisions stay monotonic even if a thread moves, disappears or has no spans left.
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_review_scopes (scope TEXT PRIMARY KEY,revision INTEGER NOT NULL) WITHOUT ROWID`;
      const invalidate = (ids: string) => `INSERT INTO agenda_review_scopes(scope,revision)
 SELECT 'all',1 UNION SELECT 'project:'||project_id,1 FROM (${ids}) WHERE project_id IS NOT NULL
 ON CONFLICT(scope) DO UPDATE SET revision=revision+1;`;
      for (const op of ["INSERT", "UPDATE"]) {
        yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_review_scope_${op} AFTER ${op} ON agenda_review_activity BEGIN
 ${invalidate("SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id=NEW.thread_id")}
 END`);
      }
      yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_review_scope_move AFTER UPDATE OF archived_at,deleted_at,project_id,title ON orchestration_v2_projection_threads
 WHEN (OLD.project_id IS NOT NEW.project_id OR OLD.archived_at IS NOT NEW.archived_at OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.title IS NOT NEW.title)
 AND EXISTS (SELECT 1 FROM agenda_intake WHERE thread_id=NEW.thread_id AND json_array_length(extraction_json,'$.spans')>0)
 BEGIN ${invalidate("SELECT OLD.project_id AS project_id UNION SELECT NEW.project_id")} END`);
      yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS agenda_review_scope_project AFTER UPDATE OF archived_at,deleted_at ON projection_projects
 WHEN OLD.archived_at IS NOT NEW.archived_at OR OLD.deleted_at IS NOT NEW.deleted_at
 BEGIN ${invalidate("SELECT NEW.project_id AS project_id")} END`);
    }),
  );
});
