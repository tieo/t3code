import type { MessageId, OpenItemId, T3JobId, ThreadId } from "@t3tools/contracts";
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
  readonly approval: { readonly threadId: ThreadId; readonly messageId: MessageId };
  readonly progressMessageId: MessageId | null;
  readonly state: ContinuationState;
}

export const installOwnerContinuations = Effect.fn("OwnerContinuations.install")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS owner_continuation_revisions (
    request_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0),
    owner_thread_id TEXT NOT NULL, milestone TEXT NOT NULL,
    approval_thread_id TEXT NOT NULL, approval_message_id TEXT NOT NULL,
    progress_message_id TEXT, state TEXT NOT NULL, dependency_thread_id TEXT,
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

// Only the trusted request writer may record approval and progress evidence.
export const recordOwnerContinuation = Effect.fn("OwnerContinuations.record")(function* (
  sql: SqlClient.SqlClient,
  entry: ContinuationRevision,
) {
  const inserted = yield* sql`
    INSERT INTO owner_continuation_revisions (
      request_id, revision, owner_thread_id, milestone, approval_thread_id, approval_message_id,
      progress_message_id, state, dependency_thread_id
    )
    SELECT ${entry.requestId}, ${entry.revision}, ${entry.ownerThreadId}, ${entry.milestone},
      ${entry.approval.threadId}, ${entry.approval.messageId}, ${entry.progressMessageId},
      ${entry.state.kind}, ${entry.state.kind === "dependency" ? entry.state.threadId : null}
    WHERE ${entry.revision} = COALESCE((
      SELECT revision FROM (${current(sql, entry.requestId)})
    ), 0) + 1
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
    RETURNING job_id`;
  return inserted.length === 1;
});
