import { type MessageId, type OpenItemId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const installOwnerContinuationEvents = Effect.fn("OwnerContinuations.installEvents")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`CREATE TABLE IF NOT EXISTS owner_continuation_events (
      request_id TEXT NOT NULL, revision INTEGER NOT NULL, owner_thread_id TEXT NOT NULL,
      source_kind TEXT NOT NULL, source_id TEXT NOT NULL, observed_at TEXT NOT NULL,
      PRIMARY KEY (request_id, revision, source_kind, source_id)
    ) WITHOUT ROWID`;
    yield* sql`CREATE TABLE IF NOT EXISTS owner_continuation_event_handled (
      request_id TEXT NOT NULL, revision INTEGER NOT NULL, source_kind TEXT NOT NULL, source_id TEXT NOT NULL,
      PRIMARY KEY (request_id, revision, source_kind, source_id)
    ) WITHOUT ROWID`;
    yield* sql`CREATE TABLE IF NOT EXISTS owner_continuation_delivery (
      request_id TEXT NOT NULL, revision INTEGER NOT NULL, dispatch_state TEXT NOT NULL,
      attempts INTEGER NOT NULL, next_attempt_at TEXT,
      PRIMARY KEY (request_id, revision)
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
    yield* sql`DROP TRIGGER IF EXISTS owner_continuation_job_terminal`;
    yield* sql`CREATE TRIGGER IF NOT EXISTS owner_continuation_job_revision_terminal
      AFTER UPDATE OF state ON t3_jobs
      WHEN OLD.state = 'running' AND NEW.state != 'running' AND NEW.ended_at IS NOT NULL
      BEGIN
        INSERT OR IGNORE INTO owner_continuation_events
        SELECT binding.request_id, revision.revision, revision.owner_thread_id, 'job', NEW.job_id,
          NEW.ended_at
        FROM owner_continuation_jobs AS binding
        JOIN owner_continuation_revisions AS revision ON revision.request_id = binding.request_id
          AND revision.revision = binding.revision
        WHERE binding.job_id = NEW.job_id
          AND revision.owner_thread_id = NEW.thread_id AND revision.state = 'ready'
          AND revision.revision = (
            SELECT MAX(revision) FROM owner_continuation_revisions
            WHERE request_id = binding.request_id
          );
      END`;
  },
);

export interface WakingContinuation {
  readonly requestId: OpenItemId;
  readonly revision: number;
  readonly ownerThreadId: ThreadId;
  readonly terminalRunId: RunId;
}

interface ContinuationSignal {
  readonly requestId: OpenItemId;
  readonly revision: number;
  readonly ownerThreadId: ThreadId;
  readonly terminalRunId: RunId | null;
  readonly sourceKind: "run" | "job";
  readonly sourceId: string;
}

// A cancelled queue entry never ran. Only skip it when the original input
// proves it was automated. A user cancellation or missing source stays a boundary.
export const countsAsOwnerRun = (sql: SqlClient.SqlClient) => sql`
  NOT (latest.status='cancelled' AND json_extract(latest.payload_json,'$.startedAt') IS NULL
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages receipt
      WHERE receipt.thread_id=latest.thread_id AND receipt.run_id=latest.run_id
        AND receipt.message_id=json_extract(latest.payload_json,'$.userMessageId')
        AND receipt.role='user' AND receipt.streaming=0
        AND json_extract(receipt.payload_json,'$.createdBy')='agent'
        AND json_extract(receipt.payload_json,'$.creationSource') IN ('server','mcp')
    ))`;

export const pendingOwnerContinuationSignals = (
  sql: SqlClient.SqlClient,
) => sql<ContinuationSignal>`
  SELECT signal.request_id AS "requestId", signal.revision,
    signal.owner_thread_id AS "ownerThreadId", run.run_id AS "terminalRunId",
    signal.source_kind AS "sourceKind", signal.source_id AS "sourceId"
  FROM owner_continuation_events AS signal
  LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = (
    SELECT latest.run_id FROM orchestration_v2_projection_runs AS latest
    WHERE latest.thread_id = signal.owner_thread_id AND ${countsAsOwnerRun(sql)} ORDER BY latest.ordinal DESC LIMIT 1
  ) AND run.status = 'completed'
  WHERE (signal.source_kind != 'job' OR EXISTS (
    SELECT 1 FROM owner_continuation_jobs AS binding
    WHERE binding.job_id = signal.source_id AND binding.request_id = signal.request_id
      AND binding.revision = signal.revision
  )) AND NOT EXISTS (
    SELECT 1 FROM owner_continuation_event_handled AS handled
    WHERE handled.request_id = signal.request_id AND handled.revision = signal.revision
      AND handled.source_kind = signal.source_kind AND handled.source_id = signal.source_id
  )
  ORDER BY signal.observed_at, signal.request_id, signal.revision LIMIT 32
`;

export const markOwnerContinuationSignalHandled = (
  sql: SqlClient.SqlClient,
  signal: ContinuationSignal,
) => sql`
  INSERT OR IGNORE INTO owner_continuation_event_handled
    (request_id, revision, source_kind, source_id)
  VALUES (${signal.requestId}, ${signal.revision}, ${signal.sourceKind}, ${signal.sourceId})
`;

export const pendingOwnerContinuationDeliveries = (sql: SqlClient.SqlClient, now: string) =>
  sql<
    WakingContinuation & {
      readonly attempts: number;
      readonly milestone: "request" | "verify" | "integrate" | "rollout";
      readonly artifactRef: string;
      readonly approvalThreadId: ThreadId;
      readonly approvalMessageId: MessageId;
    }
  >`
    SELECT wake.request_id AS "requestId", wake.revision, wake.owner_thread_id AS "ownerThreadId",
      wake.terminal_run_id AS "terminalRunId", COALESCE(delivery.attempts, 0) AS attempts,
      revision.milestone, revision.artifact_ref AS "artifactRef",
      revision.approval_thread_id AS "approvalThreadId", revision.approval_message_id AS "approvalMessageId"
    FROM owner_continuation_wakes AS wake
    JOIN owner_continuation_revisions AS revision
      ON revision.request_id = wake.request_id AND revision.revision = wake.revision
    LEFT JOIN owner_continuation_delivery AS delivery
      ON delivery.request_id = wake.request_id AND delivery.revision = wake.revision
    WHERE wake.admitted_at IS NULL
      AND (delivery.request_id IS NULL OR (
        delivery.dispatch_state = 'retry' AND delivery.next_attempt_at <= ${now}
      ))
    ORDER BY wake.queued_at, wake.request_id LIMIT 32
  `;

export const recordOwnerContinuationDelivery = (
  sql: SqlClient.SqlClient,
  wake: WakingContinuation,
  state: "sent" | "stale" | "retry" | "exhausted",
  attempts: number,
  nextAttemptAt: string | null = null,
) => sql`
  INSERT INTO owner_continuation_delivery(request_id, revision, dispatch_state, attempts, next_attempt_at)
  VALUES (${wake.requestId}, ${wake.revision}, ${state}, ${attempts}, ${nextAttemptAt})
  ON CONFLICT(request_id, revision) DO UPDATE SET dispatch_state = excluded.dispatch_state,
    attempts = excluded.attempts, next_attempt_at = excluded.next_attempt_at
`;
