import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** A quote at least this long, identical at identical offsets, is a copied message, not a second ask. */
export const DUPLICATE_QUOTE_MIN_LENGTH = 40;

// Both the event sink and card service can start independently. Fork tables stay
// outside the upstream migration sequence, including the first covered event.
/** Columns added to agenda_assistant_shadow_items after it first shipped, in order. */
const ITEM_COLUMNS = [
  ["work_state", "TEXT"],
  ["blocked_on_kind", "TEXT"],
  ["blocked_on_ref", "TEXT"],
  ["blocked_on_message_id", "TEXT"],
  ["blocked_on_start", "INTEGER"],
  ["blocked_on_end", "INTEGER"],
  ["blocked_on_label", "TEXT"],
  ["owner_thread_id", "TEXT"],
  ["eta_at", "TEXT"],
  ["eta_status", "TEXT NOT NULL DEFAULT 'none'"],
  ["eta_since", "TEXT"],
  ["eta_message_id", "TEXT"],
  ["eta_start", "INTEGER"],
  ["eta_end", "INTEGER"],
  ["eta_asked_at", "TEXT"],
] as const;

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
      // The assistant's turn offset per thread: the committed position, and the time and id of the last
      // message it read, which order messages as the passes read them.
      const progress = yield* sql<{
        readonly name: string;
      }>`PRAGMA table_info(agenda_extraction_progress)`;
      if (!progress.some((column) => column.name === "assistant_sequence")) {
        yield* sql`ALTER TABLE agenda_extraction_progress ADD COLUMN assistant_sequence INTEGER`;
        yield* sql`ALTER TABLE agenda_extraction_progress ADD COLUMN assistant_at TEXT`;
      }
      if (!progress.some((column) => column.name === "assistant_message_id")) {
        yield* sql`ALTER TABLE agenda_extraction_progress ADD COLUMN assistant_message_id TEXT`;
      }
      // Rows are written in the commit only while the assistant is on (an 'assistant' checkpoint),
      // and a worker drains them after it. An ask is keyed by its message, a turn by its run.
      // open_items carries no assistant index; these drops clear one from databases that hold it.
      yield* sql`DROP TRIGGER IF EXISTS open_items_fts_insert`;
      yield* sql`DROP TRIGGER IF EXISTS open_items_fts_delete`;
      yield* sql`DROP TRIGGER IF EXISTS open_items_fts_update`;
      yield* sql`DROP TABLE IF EXISTS open_items_fts`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_queue (
    queue_id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, pass TEXT NOT NULL, key TEXT NOT NULL,
    upto_sequence INTEGER NOT NULL, upto_at TEXT NOT NULL, state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT, error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(thread_id,pass,key)
  )`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_queue_due ON agenda_assistant_queue(state,next_at)`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_calls (
    call_id INTEGER PRIMARY KEY, queue_id INTEGER, thread_id TEXT NOT NULL, pass TEXT NOT NULL,
    from_sequence INTEGER, upto_sequence INTEGER NOT NULL, pack_version TEXT NOT NULL, model TEXT,
    input_tokens INTEGER, cached_tokens INTEGER, output_tokens INTEGER, cost_usd REAL,
    cost_estimated INTEGER NOT NULL DEFAULT 1, result_json TEXT, suggested_json TEXT, error TEXT, attempts INTEGER NOT NULL,
    state TEXT NOT NULL, at TEXT NOT NULL, duration_ms INTEGER
  )`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_calls_at ON agenda_assistant_calls(at)`;
      // Phase 1 shadow of the request store: the shape the Agenda will read, written only by the
      // assistant and read by nothing the user sees. A real item it names is mirrored under its id.
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_turn_completion_evidence (
        thread_id TEXT NOT NULL, run_id TEXT NOT NULL, sequence INTEGER NOT NULL, evidence_json TEXT NOT NULL,
        PRIMARY KEY(thread_id, run_id)
      ) WITHOUT ROWID`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_shadow_items (
    item_id TEXT PRIMARY KEY, origin TEXT NOT NULL, state TEXT NOT NULL, thread_id TEXT NOT NULL,
    source_message_id TEXT, asks INTEGER NOT NULL DEFAULT 0, last_ask_at TEXT, lines_moved_at TEXT,
    reopened_count INTEGER NOT NULL DEFAULT 0, wait_until TEXT, waiting_on TEXT,
    created_at TEXT NOT NULL, closed_at TEXT, resolution TEXT
  ) WITHOUT ROWID`;
      // Work state, blocked-on, owner and ETA came after the table; a store made before gains them.
      const itemColumns = new Set(
        (yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info('agenda_assistant_shadow_items')`).map(
          (row) => row.name,
        ),
      );
      for (const [name, definition] of ITEM_COLUMNS) {
        if (!itemColumns.has(name)) {
          yield* sql.unsafe(
            `ALTER TABLE agenda_assistant_shadow_items ADD COLUMN ${name} ${definition}`,
          );
        }
      }
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_shadow_items_thread
        ON agenda_assistant_shadow_items(thread_id) WHERE state='open'`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_shadow_items_owner
        ON agenda_assistant_shadow_items(owner_thread_id) WHERE state='open'`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_calls_queue
        ON agenda_assistant_calls(queue_id, upto_sequence) WHERE state='applied' AND pass='turn'`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_shadow_eta_history (
    item_id TEXT NOT NULL, at TEXT NOT NULL, eta_at TEXT, status TEXT NOT NULL, why TEXT NOT NULL,
    message_id TEXT, start_offset INTEGER, end_offset INTEGER
  )`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_shadow_eta_history_item
    ON agenda_assistant_shadow_eta_history(item_id, at)`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_shadow_lines (
    item_id TEXT NOT NULL, line_id INTEGER NOT NULL, quote TEXT NOT NULL, source_thread_id TEXT,
    source_message_id TEXT, start_offset INTEGER, end_offset INTEGER, status TEXT NOT NULL,
    status_at TEXT NOT NULL, status_by TEXT NOT NULL, check_reason TEXT,
    PRIMARY KEY(item_id,line_id)
  ) WITHOUT ROWID`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_shadow_lines_by_source
    ON agenda_assistant_shadow_lines(source_thread_id,source_message_id,start_offset,end_offset)`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_shadow_asks (
    item_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL, start_offset INTEGER NOT NULL,
    end_offset INTEGER, at TEXT NOT NULL, relation TEXT NOT NULL, matched_by TEXT NOT NULL,
    PRIMARY KEY(message_id,start_offset)
  ) WITHOUT ROWID`;
      const askEnd =
        yield* sql`SELECT 1 FROM pragma_table_info('agenda_assistant_shadow_asks') WHERE name='end_offset'`;
      if (askEnd.length === 0) {
        yield* sql`ALTER TABLE agenda_assistant_shadow_asks ADD COLUMN end_offset INTEGER`;
      }
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_shadow_asks_item ON agenda_assistant_shadow_asks(item_id)`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_shadow_evidence (
    evidence_id INTEGER PRIMARY KEY, item_id TEXT NOT NULL, line_id INTEGER NOT NULL, kind TEXT NOT NULL,
    ref TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, resolved TEXT
  )`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_shadow_evidence_item ON agenda_assistant_shadow_evidence(item_id,line_id)`;
      // Agenda entries: decide, act, and the answer to a question the user asked.
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_shadow_entries (
    entry_id TEXT PRIMARY KEY, kind TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT,
    start_offset INTEGER, end_offset INTEGER, quote TEXT, options_json TEXT, about_item_id TEXT,
    question_message_id TEXT, decision_state TEXT NOT NULL, answer_message_id TEXT,
    created_at TEXT NOT NULL, ended_at TEXT, end_reason TEXT
  ) WITHOUT ROWID`;
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_shadow_entries_thread ON agenda_assistant_shadow_entries(thread_id,decision_state)`;
      const entryColumns = new Set(
        (yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info('agenda_assistant_shadow_entries')`).map(
          (row) => row.name,
        ),
      );
      if (!entryColumns.has("answer_option_id")) {
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN answer_option_id TEXT`;
      }
      if (!entryColumns.has("answer_start")) {
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN answer_start INTEGER`;
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN answer_end INTEGER`;
      }
      // The user may answer in another thread than the one that asked.
      if (!entryColumns.has("answer_thread_id")) {
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN answer_thread_id TEXT`;
      }
      // The words of the question an answer entry answers, shown beside the answer's own quote.
      if (!entryColumns.has("question_quote")) {
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN question_start INTEGER`;
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN question_end INTEGER`;
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN question_quote TEXT`;
      }
      if (!entryColumns.has("summary")) {
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN summary TEXT`;
      }
      if (!entryColumns.has("context")) {
        yield* sql`ALTER TABLE agenda_assistant_shadow_entries ADD COLUMN context TEXT`;
      }
      yield* sql`CREATE INDEX IF NOT EXISTS agenda_assistant_shadow_entries_message ON agenda_assistant_shadow_entries(message_id)`;
      yield* sql`CREATE TABLE IF NOT EXISTS agenda_assistant_shadow_close_misses (
    item_id TEXT NOT NULL, closed_at TEXT NOT NULL, closed_by TEXT, evidence_ids TEXT,
    reopened_by_message_id TEXT NOT NULL
  )`;
      // Stores written before cross-thread dedupe hold the same long quote at the same offsets,
      // or overlapping spans of one source message, on two open items. Keep the earliest item's
      // line, move its evidence and asks there, and drop the copies; an item left with no lines
      // closes as dropped. Idempotent per install.
      const mergeSteps = [
        sql`UPDATE agenda_assistant_shadow_items SET asks=asks+(
    SELECT count(*) FROM agenda_shadow_dup_lines t JOIN agenda_assistant_shadow_asks a
      ON a.item_id=t.item_id AND a.message_id=t.source_message_id AND a.start_offset=t.start_offset
    WHERE t.keeper_item=agenda_assistant_shadow_items.item_id)
    WHERE item_id IN (SELECT keeper_item FROM agenda_shadow_dup_lines)`,
        sql`UPDATE agenda_assistant_shadow_items SET asks=asks-(
    SELECT count(*) FROM agenda_shadow_dup_lines t JOIN agenda_assistant_shadow_asks a
      ON a.item_id=t.item_id AND a.message_id=t.source_message_id AND a.start_offset=t.start_offset
    WHERE t.item_id=agenda_assistant_shadow_items.item_id)
    WHERE item_id IN (SELECT item_id FROM agenda_shadow_dup_lines)`,
        sql`UPDATE agenda_assistant_shadow_evidence SET
    item_id=(SELECT keeper_item FROM agenda_shadow_dup_lines t
      WHERE t.item_id=agenda_assistant_shadow_evidence.item_id AND t.line_id=agenda_assistant_shadow_evidence.line_id),
    line_id=(SELECT keeper_line FROM agenda_shadow_dup_lines t
      WHERE t.item_id=agenda_assistant_shadow_evidence.item_id AND t.line_id=agenda_assistant_shadow_evidence.line_id)
    WHERE EXISTS (SELECT 1 FROM agenda_shadow_dup_lines t
      WHERE t.item_id=agenda_assistant_shadow_evidence.item_id AND t.line_id=agenda_assistant_shadow_evidence.line_id)`,
        sql`UPDATE agenda_assistant_shadow_asks SET
    item_id=(SELECT keeper_item FROM agenda_shadow_dup_lines t
      WHERE t.item_id=agenda_assistant_shadow_asks.item_id AND t.source_message_id=agenda_assistant_shadow_asks.message_id
      AND t.start_offset=agenda_assistant_shadow_asks.start_offset)
    WHERE EXISTS (SELECT 1 FROM agenda_shadow_dup_lines t
      WHERE t.item_id=agenda_assistant_shadow_asks.item_id AND t.source_message_id=agenda_assistant_shadow_asks.message_id
      AND t.start_offset=agenda_assistant_shadow_asks.start_offset)`,
        sql`DELETE FROM agenda_assistant_shadow_lines WHERE EXISTS (
    SELECT 1 FROM agenda_shadow_dup_lines t
    WHERE t.item_id=agenda_assistant_shadow_lines.item_id AND t.line_id=agenda_assistant_shadow_lines.line_id)`,
        sql`UPDATE agenda_assistant_shadow_items SET state='closed',resolution='dropped',
    closed_at=(SELECT max(status_at) FROM agenda_shadow_dup_lines t WHERE t.item_id=agenda_assistant_shadow_items.item_id)
    WHERE state='open' AND item_id IN (SELECT item_id FROM agenda_shadow_dup_lines)
    AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines l
      WHERE l.item_id=agenda_assistant_shadow_items.item_id)`,
      ];
      const duplicateMaps = [
        sql`CREATE TEMP TABLE agenda_shadow_dup_lines AS
    SELECT l.item_id AS item_id,l.line_id AS line_id,k.item_id AS keeper_item,k.line_id AS keeper_line,
      l.source_message_id AS source_message_id,l.start_offset AS start_offset,l.status_at AS status_at
    FROM agenda_assistant_shadow_lines l
    JOIN agenda_assistant_shadow_items s ON s.item_id=l.item_id AND s.state='open'
    JOIN agenda_assistant_shadow_lines k
      ON k.quote=l.quote AND k.start_offset=l.start_offset AND k.end_offset=l.end_offset
      AND length(k.quote)>=${DUPLICATE_QUOTE_MIN_LENGTH}
    JOIN agenda_assistant_shadow_items ks ON ks.item_id=k.item_id AND ks.state='open'
    WHERE k.item_id<>l.item_id AND (ks.created_at,ks.item_id)<(s.created_at,s.item_id)
    AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines e2
      JOIN agenda_assistant_shadow_items es ON es.item_id=e2.item_id AND es.state='open'
      WHERE e2.quote=k.quote AND e2.start_offset=k.start_offset AND e2.end_offset=k.end_offset
      AND ((es.created_at,es.item_id)<(ks.created_at,ks.item_id) AND e2.item_id<>k.item_id
        OR (e2.item_id=k.item_id AND e2.line_id<k.line_id)))`,
        sql`CREATE TEMP TABLE agenda_shadow_dup_lines AS
    SELECT l.item_id AS item_id,l.line_id AS line_id,k.item_id AS keeper_item,min(k.line_id) AS keeper_line,
      l.source_message_id AS source_message_id,l.start_offset AS start_offset,l.status_at AS status_at
    FROM agenda_assistant_shadow_lines l
    JOIN agenda_assistant_shadow_items s ON s.item_id=l.item_id AND s.state='open'
    JOIN agenda_assistant_shadow_lines k
      ON k.source_message_id=l.source_message_id
      AND k.start_offset<l.end_offset AND k.end_offset>l.start_offset
    JOIN agenda_assistant_shadow_items ks ON ks.item_id=k.item_id AND ks.state='open'
    WHERE k.item_id<>l.item_id AND (ks.created_at,ks.item_id)<(s.created_at,s.item_id)
    AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines e2
      JOIN agenda_assistant_shadow_items es ON es.item_id=e2.item_id AND es.state='open'
      WHERE e2.source_message_id=k.source_message_id
      AND e2.start_offset<k.end_offset AND e2.end_offset>k.start_offset
      AND ((es.created_at,es.item_id)<(ks.created_at,ks.item_id) AND e2.item_id<>k.item_id
        OR (e2.item_id=k.item_id AND e2.line_id<k.line_id)))
    GROUP BY l.item_id,l.line_id,k.item_id,l.source_message_id,l.start_offset,l.status_at`,
      ];
      for (const mapDuplicates of duplicateMaps) {
        yield* sql`DROP TABLE IF EXISTS temp.agenda_shadow_dup_lines`;
        yield* mapDuplicates;
        for (const step of mergeSteps) yield* step;
        yield* sql`DROP TABLE IF EXISTS temp.agenda_shadow_dup_lines`;
      }
      // Evidence written before the line guard can point at a line a later
      // merge or dedupe removed; an orphan attaches to nothing, so drop it.
      yield* sql`DELETE FROM agenda_assistant_shadow_evidence WHERE NOT EXISTS (
        SELECT 1 FROM agenda_assistant_shadow_lines l
        WHERE l.item_id=agenda_assistant_shadow_evidence.item_id
          AND l.line_id=agenda_assistant_shadow_evidence.line_id)`;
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
