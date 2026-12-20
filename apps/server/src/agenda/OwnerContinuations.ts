import type { MessageId, OpenItemId, RunId, T3JobId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export interface ContinuationRef {
  readonly requestId: OpenItemId;
  readonly revision: number;
}

export type ContinuationState =
  | { readonly kind: "ready" | "paused" | "approval-required" | "complete" }
  | { readonly kind: "dependency"; readonly threadId: ThreadId };

export interface ContinuationRevision extends ContinuationRef {
  readonly ownerThreadId: ThreadId;
  readonly milestone: "verify" | "integrate" | "rollout";
  readonly artifactRef: string;
  readonly approval: { readonly threadId: ThreadId; readonly messageId: MessageId };
  readonly progressMessageId: MessageId | null;
  readonly state: ContinuationState;
}

export const installOwnerContinuations = Effect.fn("OwnerContinuations.install")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS owner_continuation_revisions (
    request_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
    owner_thread_id TEXT NOT NULL, milestone TEXT NOT NULL, artifact_ref TEXT NOT NULL,
    approval_thread_id TEXT NOT NULL, approval_message_id TEXT NOT NULL,
    progress_message_id TEXT, state TEXT NOT NULL, dependency_thread_id TEXT,
    PRIMARY KEY (request_id, revision)
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE IF NOT EXISTS owner_continuation_wakes (
    request_id TEXT NOT NULL, revision INTEGER NOT NULL, owner_thread_id TEXT NOT NULL,
    terminal_run_id TEXT NOT NULL, queued_at TEXT NOT NULL, admitted_at TEXT,
    PRIMARY KEY (request_id, revision)
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE IF NOT EXISTS owner_continuation_jobs (
    job_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, revision INTEGER NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX IF NOT EXISTS owner_continuation_jobs_request_idx
    ON owner_continuation_jobs(request_id, revision)`;
});

const current = (sql: SqlClient.SqlClient, requestId: OpenItemId) => sql`
  SELECT * FROM owner_continuation_revisions
  WHERE request_id = ${requestId}
  ORDER BY revision DESC LIMIT 1
`;

const ownedRequest = (
  sql: SqlClient.SqlClient,
  requestId: OpenItemId,
  ownerThreadId: ThreadId,
) => sql`
  SELECT request.asker_thread_id, request.wait_until, request.waiting_for
  FROM open_items AS request
  JOIN agenda_request_threads AS owner ON owner.item_id = request.item_id
  WHERE request.item_id = ${requestId} AND request.kind = 'request'
    AND request.closed_at IS NULL AND owner.thread_id = ${ownerThreadId}
`;

// Only the trusted request writer may record approval and progress evidence.
export const recordOwnerContinuation = Effect.fn("OwnerContinuations.record")(function* (
  sql: SqlClient.SqlClient,
  entry: ContinuationRevision,
) {
  const inserted = yield* sql`
    INSERT INTO owner_continuation_revisions (
      request_id, revision, owner_thread_id, milestone, artifact_ref, approval_thread_id, approval_message_id,
      progress_message_id, state, dependency_thread_id
    )
    SELECT ${entry.requestId}, ${entry.revision}, ${entry.ownerThreadId}, ${entry.milestone},
      ${entry.artifactRef}, ${entry.approval.threadId}, ${entry.approval.messageId}, ${entry.progressMessageId},
      ${entry.state.kind}, ${entry.state.kind === "dependency" ? entry.state.threadId : null}
    WHERE ${entry.revision} = COALESCE((
      SELECT revision FROM (${current(sql, entry.requestId)})
    ), 0) + 1
      AND length(trim(${entry.artifactRef})) > 0
      AND EXISTS (${ownedRequest(sql, entry.requestId, entry.ownerThreadId)})
      AND (${entry.state.kind} != 'ready' OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages AS approval
        WHERE approval.message_id = ${entry.approval.messageId}
          AND approval.thread_id = ${entry.approval.threadId}
          AND approval.thread_id = (
            SELECT asker_thread_id FROM (${ownedRequest(sql, entry.requestId, entry.ownerThreadId)})
          )
          AND approval.role = 'user' AND approval.streaming = 0
          AND json_extract(approval.payload_json, '$.createdBy') = 'user'
          AND json_extract(approval.payload_json, '$.creationSource') IN ('web', 'mobile')
      ))
    RETURNING revision`;
  return inserted.length === 1;
});

export const bindOwnerContinuationJob = Effect.fn("OwnerContinuations.bindJob")(function* (
  sql: SqlClient.SqlClient,
  ref: ContinuationRef,
  ownerThreadId: ThreadId,
  jobId: T3JobId,
) {
  const inserted = yield* sql`
    INSERT INTO owner_continuation_jobs (job_id, request_id, revision)
    SELECT ${jobId}, request_id, revision FROM (${current(sql, ref.requestId)})
    WHERE revision = ${ref.revision} AND owner_thread_id = ${ownerThreadId} AND state = 'ready'
      AND EXISTS (${ownedRequest(sql, ref.requestId, ownerThreadId)})
    RETURNING job_id`;
  return inserted.length === 1;
});

export interface ContinuationAdmission {
  readonly ownerThreadId: ThreadId;
  readonly terminalRunId: RunId;
  readonly now: string;
  readonly wakeRunId?: RunId;
}

const eligible = (
  sql: SqlClient.SqlClient,
  ref: ContinuationRef,
  input: ContinuationAdmission,
) => sql`
  SELECT revision.request_id, revision.revision, revision.owner_thread_id
  FROM (${current(sql, ref.requestId)}) AS revision
  JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = revision.owner_thread_id
  WHERE revision.revision = ${ref.revision} AND revision.owner_thread_id = ${input.ownerThreadId}
    AND revision.state = 'ready'
    AND EXISTS (
      SELECT 1 FROM (${ownedRequest(sql, ref.requestId, input.ownerThreadId)}) AS request
      WHERE request.waiting_for IS NULL
        AND (request.wait_until IS NULL OR julianday(request.wait_until) <= julianday(${input.now}))
    )
    AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
    AND (
      json_extract(thread.payload_json, '$.snoozedUntil') IS NULL OR
      julianday(json_extract(thread.payload_json, '$.snoozedUntil')) <= julianday(${input.now})
    )
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs AS run
      WHERE run.run_id = ${input.terminalRunId} AND run.thread_id = revision.owner_thread_id
        AND run.status = 'completed'
        AND run.ordinal = (
          SELECT MAX(ordinal) FROM orchestration_v2_projection_runs
          WHERE thread_id = run.thread_id AND run_id IS NOT ${input.wakeRunId ?? null}
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = revision.owner_thread_id AND run_id IS NOT ${input.wakeRunId ?? null}
        AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id = revision.owner_thread_id AND status = 'pending'
    )
    AND NOT EXISTS (
      SELECT 1 FROM owner_continuation_jobs AS binding
      JOIN t3_jobs AS job ON job.job_id = binding.job_id
      WHERE binding.request_id = revision.request_id AND binding.revision = revision.revision
        AND job.state = 'running'
    )`;

export const queueOwnerContinuation = Effect.fn("OwnerContinuations.queue")(function* (
  sql: SqlClient.SqlClient,
  ref: ContinuationRef,
  input: ContinuationAdmission,
) {
  const inserted = yield* sql`
    INSERT OR IGNORE INTO owner_continuation_wakes (
      request_id, revision, owner_thread_id, terminal_run_id, queued_at
    )
    SELECT request_id, revision, owner_thread_id, ${input.terminalRunId}, ${input.now}
    FROM (${eligible(sql, ref, input)})
    RETURNING request_id`;
  return inserted.length === 1;
});

export const isOwnerContinuationAdmissible = Effect.fn("OwnerContinuations.isAdmissible")(
  function* (sql: SqlClient.SqlClient, ref: ContinuationRef, input: ContinuationAdmission) {
    const rows = yield* sql`
      SELECT 1 FROM owner_continuation_wakes
      WHERE request_id = ${ref.requestId} AND revision = ${ref.revision} AND admitted_at IS NULL
        AND owner_thread_id = ${input.ownerThreadId} AND terminal_run_id = ${input.terminalRunId}
        AND EXISTS (${eligible(sql, ref, input)})`;
    return rows.length === 1;
  },
);

// Call from the transaction that admits the T3 wake so its receipt commits with delivery.
export const admitOwnerContinuation = Effect.fn("OwnerContinuations.admit")(function* (
  sql: SqlClient.SqlClient,
  ref: ContinuationRef,
  input: ContinuationAdmission,
) {
  const updated = yield* sql`
    UPDATE owner_continuation_wakes SET admitted_at = ${input.now}
    WHERE request_id = ${ref.requestId} AND revision = ${ref.revision} AND admitted_at IS NULL
      AND owner_thread_id = ${input.ownerThreadId} AND terminal_run_id = ${input.terminalRunId}
      AND EXISTS (${eligible(sql, ref, input)})
    RETURNING request_id`;
  return updated.length === 1;
});
