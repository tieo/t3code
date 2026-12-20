import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const installOwnerContinuationEvents = Effect.fn("OwnerContinuations.installEvents")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`CREATE TABLE IF NOT EXISTS owner_continuation_events (
      request_id TEXT NOT NULL, revision INTEGER NOT NULL, owner_thread_id TEXT NOT NULL,
      source_kind TEXT NOT NULL, source_id TEXT NOT NULL, observed_at TEXT NOT NULL,
      PRIMARY KEY (request_id, revision, source_kind, source_id)
    ) WITHOUT ROWID`;
    yield* sql`CREATE INDEX IF NOT EXISTS owner_continuation_owner_idx
      ON owner_continuation_revisions(owner_thread_id, request_id, revision)`;
    yield* sql`CREATE TRIGGER IF NOT EXISTS owner_continuation_run_terminal
      AFTER UPDATE OF status ON orchestration_v2_projection_runs
      WHEN OLD.status IS NOT NEW.status AND NEW.status IN ('completed', 'failed')
      BEGIN
        INSERT OR IGNORE INTO owner_continuation_events
        SELECT revision.request_id, revision.revision, revision.owner_thread_id, 'run', NEW.run_id,
          COALESCE(NEW.completed_at, NEW.requested_at)
        FROM owner_continuation_revisions AS revision
        WHERE revision.owner_thread_id = NEW.thread_id AND revision.state = 'ready'
          AND revision.revision = (
            SELECT MAX(revision) FROM owner_continuation_revisions
            WHERE request_id = revision.request_id
          );
      END`;
    yield* sql`CREATE TRIGGER IF NOT EXISTS owner_continuation_job_terminal
      AFTER UPDATE OF state ON t3_jobs
      WHEN OLD.state = 'running' AND NEW.state != 'running' AND NEW.ended_at IS NOT NULL
      BEGIN
        INSERT OR IGNORE INTO owner_continuation_events
        SELECT binding.request_id, revision.revision, revision.owner_thread_id, 'job', NEW.job_id,
          NEW.ended_at
        FROM owner_continuation_jobs AS binding
        JOIN owner_continuation_revisions AS revision ON revision.request_id = binding.request_id
        WHERE binding.job_id = NEW.job_id
          AND revision.owner_thread_id = NEW.thread_id AND revision.state = 'ready'
          AND revision.revision = (
            SELECT MAX(revision) FROM owner_continuation_revisions
            WHERE request_id = binding.request_id
          );
      END`;
  },
);
