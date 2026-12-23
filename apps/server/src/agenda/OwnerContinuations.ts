import {
  type MessageId,
  OpenItemId,
  type RunId,
  type T3JobId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { countsAsOwnerRun } from "./OwnerContinuationEvents.ts";
import { installAgendaSchema } from "./Schema.ts";

export const requestScope = (sql: SqlClient.SqlClient, id: string) => sql`
  SELECT json_group_array(json_array(line_id,source_thread_id,source_message_id,start_offset,end_offset,quote) ORDER BY line_id)
  FROM agenda_assistant_shadow_lines WHERE item_id=${id}`;

export interface ContinuationRef {
  readonly requestId: OpenItemId;
  readonly revision: number;
}

export type ContinuationState =
  | { readonly kind: "ready" | "paused" | "approval-required" | "complete" }
  | { readonly kind: "dependency"; readonly threadId: ThreadId };

export interface ContinuationRevision extends ContinuationRef {
  readonly ownerThreadId: ThreadId;
  readonly milestone: "request" | "verify" | "integrate" | "rollout";
  readonly artifactRef: string;
  readonly approval: { readonly threadId: ThreadId; readonly messageId: MessageId };
  readonly progressMessageId: MessageId | null;
  readonly state: ContinuationState;
}

export const installOwnerContinuations = Effect.fn("OwnerContinuations.install")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* installAgendaSchema(sql);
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

// Both queries bind item to the original request. A later repeat can resume
// that work without answering an unassigned question. An action or a
// decision linked to the request still requires the user's response.
const noBlockingDecision = (sql: SqlClient.SqlClient) => sql`
  NOT EXISTS (
    SELECT 1 FROM agenda_assistant_shadow_entries entry
    WHERE entry.thread_id=item.owner_thread_id AND entry.kind IN ('decide','act')
      AND entry.decision_state='open'
      AND (entry.about_item_id=item.item_id OR (entry.about_item_id IS NULL AND (
        entry.kind='act' OR NOT EXISTS (
          SELECT 1 FROM agenda_assistant_shadow_asks ask
          CROSS JOIN orchestration_v2_projection_messages follow
            ON follow.thread_id=ask.thread_id AND follow.message_id=ask.message_id
          WHERE ask.item_id=item.item_id AND ask.thread_id=item.thread_id
            AND ask.relation='repeat' AND ask.message_id<>item.source_message_id
            AND follow.role='user' AND follow.streaming=0
            AND json_extract(follow.payload_json,'$.createdBy')='user'
            AND json_extract(follow.payload_json,'$.creationSource') IN ('web','mobile')
            AND julianday(follow.created_at)>julianday(entry.created_at)
        )
      )))
  )`;

const startedRequest = (sql: SqlClient.SqlClient, id: string, owner: ThreadId) => sql`
  SELECT start.*, item.wait_until, item.waiting_on AS waiting_for,
    (SELECT count(*) FROM agenda_assistant_shadow_lines l WHERE l.item_id=item.item_id
      AND l.source_thread_id=start.asker_thread_id AND l.status='open') AS outstanding
  FROM agenda_request_starts start JOIN agenda_assistant_shadow_items item ON item.item_id=start.item_id
  JOIN orchestration_v2_projection_threads asker ON asker.thread_id=start.asker_thread_id AND asker.deleted_at IS NULL
  JOIN orchestration_v2_projection_messages m ON m.thread_id=start.asker_thread_id AND m.message_id=start.message_id
  WHERE start.item_id=${id} AND start.owner_thread_id=${owner}
    AND item.owner_thread_id=start.owner_thread_id AND item.thread_id=start.asker_thread_id
    AND item.source_message_id=start.message_id AND item.state='open' AND item.reopened_count=0
    AND item.work_state='in_progress' AND item.blocked_on_kind IS NULL
    AND start.scope=(${requestScope(sql, id)})
    AND m.role='user' AND m.streaming=0 AND json_extract(m.payload_json,'$.createdBy')='user'
    AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile')
    AND ${noBlockingDecision(sql)}`;

const directlyAssignedRequest = (
  sql: SqlClient.SqlClient,
  requestId: OpenItemId,
  ownerThreadId: ThreadId,
) => sql`
  SELECT item.thread_id AS asker_thread_id, item.source_message_id AS message_id,
    item.wait_until, item.waiting_on AS waiting_for,
    (SELECT count(*) FROM agenda_assistant_shadow_lines line
      WHERE line.item_id=item.item_id AND line.source_thread_id=item.thread_id AND line.status='open') AS outstanding
  FROM agenda_assistant_shadow_items item
  JOIN orchestration_v2_projection_threads asker
    ON asker.thread_id=item.thread_id AND asker.deleted_at IS NULL
  JOIN orchestration_v2_projection_messages source
    ON source.thread_id=item.thread_id AND source.message_id=item.source_message_id
  WHERE item.item_id=${requestId} AND item.origin='assistant' AND item.state='open'
    AND item.owner_thread_id=${ownerThreadId} AND item.work_state='in_progress'
    AND item.reopened_count=0
    AND item.blocked_on_kind IS NULL
    AND source.role='user' AND source.streaming=0
    AND json_extract(source.payload_json,'$.createdBy')='user'
    AND json_extract(source.payload_json,'$.creationSource') IN ('web','mobile')
    AND NOT EXISTS (SELECT 1 FROM agenda_request_starts start WHERE start.item_id=item.item_id)
    AND ${noBlockingDecision(sql)}`;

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
  UNION ALL
  SELECT asker_thread_id,wait_until,waiting_for FROM (${startedRequest(sql, requestId, ownerThreadId)})
    WHERE outstanding > 0
  UNION ALL
  SELECT asker_thread_id,wait_until,waiting_for FROM (${directlyAssignedRequest(sql, requestId, ownerThreadId)})
    WHERE outstanding > 0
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
    AND (revision.milestone != 'request' OR EXISTS (
      SELECT 1 FROM (${startedRequest(sql, ref.requestId, input.ownerThreadId)})
      WHERE last_run_id=${input.terminalRunId} AND remaining=outstanding AND outstanding>0
    ) OR EXISTS (
      SELECT 1 FROM (${directlyAssignedRequest(sql, ref.requestId, input.ownerThreadId)})
      WHERE outstanding > 0 AND asker_thread_id=revision.approval_thread_id
        AND message_id=revision.approval_message_id
        AND revision.artifact_ref='direct-thread:' || revision.request_id
    ))
    AND EXISTS (
      SELECT 1 FROM (${ownedRequest(sql, ref.requestId, input.ownerThreadId)}) AS request
      WHERE request.waiting_for IS NULL
        AND (request.wait_until IS NULL OR julianday(request.wait_until) <= julianday(${input.now}))
    )
    AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
    AND json_extract(thread.payload_json, '$.settledAt') IS NULL
    AND (
      json_extract(thread.payload_json, '$.snoozedUntil') IS NULL OR
      julianday(json_extract(thread.payload_json, '$.snoozedUntil')) <= julianday(${input.now})
    )
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs AS run
      WHERE run.run_id = ${input.terminalRunId} AND run.thread_id = revision.owner_thread_id
        AND run.status = 'completed'
        AND run.ordinal = (
          SELECT MAX(latest.ordinal) FROM orchestration_v2_projection_runs latest
          WHERE latest.thread_id = run.thread_id AND latest.run_id IS NOT ${input.wakeRunId ?? null}
            AND ${countsAsOwnerRun(sql)}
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

// A Start receipt can be recorded after the run trigger fires, while a snooze
// or runtime request still prevents queuing. Retry only that exact run and revision.
export const retryStartedRequests = Effect.fn("OwnerContinuations.retryStarts")(function* (
  sql: SqlClient.SqlClient,
  now: string,
) {
  const pending = yield* sql<
    ContinuationRef & { readonly ownerThreadId: ThreadId; readonly terminalRunId: RunId }
  >`
    SELECT start.item_id AS "requestId", revision.revision,
      start.owner_thread_id AS "ownerThreadId", start.last_run_id AS "terminalRunId"
    FROM agenda_request_starts start
    JOIN owner_continuation_revisions revision ON revision.request_id=start.item_id
      AND revision.owner_thread_id=start.owner_thread_id
      AND revision.revision=(SELECT max(revision) FROM owner_continuation_revisions WHERE request_id=start.item_id)
    JOIN orchestration_v2_projection_runs run ON run.run_id=start.last_run_id
      AND run.thread_id=start.owner_thread_id AND run.status='completed'
    WHERE revision.milestone='request' AND revision.state='ready'
      AND NOT EXISTS (SELECT 1 FROM owner_continuation_wakes wake
        WHERE wake.request_id=start.item_id AND wake.revision=revision.revision)
      AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs latest
        WHERE latest.thread_id=run.thread_id AND latest.ordinal>run.ordinal AND ${countsAsOwnerRun(sql)})`;
  for (const candidate of pending) {
    yield* queueOwnerContinuation(sql, candidate, { ...candidate, now });
  }
});

export const retryDirectAssignments = Effect.fn("OwnerContinuations.retryDirectAssignments")(
  function* (sql: SqlClient.SqlClient, now: string) {
    // Direct requests whose pass never flagged them have no revision to retry: reconcile them
    // from their owner's latest completed run so a restart still resumes them.
    const unreconciled = yield* sql<
      ContinuationRef & { readonly ownerThreadId: ThreadId; readonly terminalRunId: RunId }
    >`
    SELECT s.item_id AS "requestId", s.owner_thread_id AS "ownerThreadId", run.run_id AS "terminalRunId"
    FROM agenda_assistant_shadow_items s
    JOIN orchestration_v2_projection_runs run ON run.thread_id=s.owner_thread_id AND run.status='completed'
      AND run.ordinal=(SELECT max(latest.ordinal) FROM orchestration_v2_projection_runs latest
        WHERE latest.thread_id=s.owner_thread_id AND ${countsAsOwnerRun(sql)})
    WHERE s.origin='assistant' AND s.state='open' AND s.work_state='in_progress'
      AND s.blocked_on_kind IS NULL AND s.reopened_count=0 AND s.owner_thread_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM agenda_request_starts start WHERE start.item_id=s.item_id)
      AND NOT EXISTS (SELECT 1 FROM owner_continuation_revisions revision WHERE revision.request_id=s.item_id)`;
    for (const candidate of unreconciled) {
      yield* reconcileDirectAssignment(
        sql,
        candidate.requestId,
        candidate.ownerThreadId,
        candidate.terminalRunId,
        now,
      );
    }
    const pending = yield* sql<
      ContinuationRef & { readonly ownerThreadId: ThreadId; readonly terminalRunId: RunId }
    >`
    SELECT revision.request_id AS "requestId", revision.revision,
      revision.owner_thread_id AS "ownerThreadId", run.run_id AS "terminalRunId"
    FROM owner_continuation_revisions revision
    JOIN orchestration_v2_projection_runs run
      ON run.thread_id=revision.owner_thread_id AND run.status='completed'
      AND run.ordinal=(SELECT max(latest.ordinal) FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id=revision.owner_thread_id AND ${countsAsOwnerRun(sql)})
    WHERE revision.milestone='request' AND revision.state='ready'
      AND NOT EXISTS (SELECT 1 FROM agenda_request_starts start
        WHERE start.item_id=revision.request_id)
      AND NOT EXISTS (SELECT 1 FROM owner_continuation_wakes wake
        WHERE wake.request_id=revision.request_id AND wake.revision=revision.revision)`;
    for (const candidate of pending) {
      const request = directlyAssignedRequest(
        sql,
        OpenItemId.make(candidate.requestId),
        candidate.ownerThreadId,
      );
      const [match] = yield* sql`SELECT 1 FROM (${request}) WHERE outstanding > 0`;
      if (match) yield* queueOwnerContinuation(sql, candidate, { ...candidate, now });
    }
  },
);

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

// A repeated verdict without a smaller remainder cannot generate another paid turn.
/**
 * Records recovery for work assigned without an Agenda Start receipt: directly in the asking
 * thread, or by the assistant to another owner. It remains bound to the source message, owner,
 * and current open lines throughout admission.
 */
export const reconcileDirectAssignment = Effect.fn("OwnerContinuations.reconcileDirect")(function* (
  sql: SqlClient.SqlClient,
  id: string,
  ownerThreadId: ThreadId,
  terminalRunId: RunId,
  now: string,
) {
  const [request] = yield* sql<{
    readonly asker_thread_id: ThreadId;
    readonly message_id: MessageId;
    readonly outstanding: number;
  }>`
    SELECT asker_thread_id,message_id,outstanding
    FROM (${directlyAssignedRequest(sql, OpenItemId.make(id), ownerThreadId)})
    WHERE outstanding>0
      AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.thread_id=${ownerThreadId} AND run.run_id=${terminalRunId}
          AND run.status='completed'
          AND run.ordinal=(SELECT max(latest.ordinal) FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id=${ownerThreadId} AND ${countsAsOwnerRun(sql)}))`;
  if (!request) return false;

  const [prior] = yield* sql<{
    readonly revision: number;
    readonly milestone: string;
    readonly state: string;
  }>`
    SELECT revision,milestone,state FROM (${current(sql, OpenItemId.make(id))})`;
  if (prior && (prior.milestone !== "request" || prior.state !== "ready")) return false;
  const revision = prior?.revision ?? 1;
  const ref = { requestId: OpenItemId.make(id), revision };
  if (
    !prior &&
    !(yield* recordOwnerContinuation(sql, {
      ...ref,
      ownerThreadId,
      milestone: "request",
      artifactRef: `direct-thread:${id}`,
      approval: { threadId: request.asker_thread_id, messageId: request.message_id },
      progressMessageId: null,
      state: { kind: "ready" },
    }))
  )
    return false;
  return yield* queueOwnerContinuation(sql, ref, { ownerThreadId, terminalRunId, now });
});

export const reconcileStartedRequest = Effect.fn("OwnerContinuations.reconcileStart")(function* (
  sql: SqlClient.SqlClient,
  id: string,
  ownerThreadId: ThreadId,
  terminalRunId: RunId,
  now: string,
) {
  const [start] = yield* sql<{
    readonly asker_thread_id: ThreadId;
    readonly message_id: MessageId;
    readonly outstanding: number;
  }>`
    SELECT asker_thread_id,message_id,outstanding FROM (${startedRequest(sql, id, ownerThreadId)})
    WHERE outstanding>0 AND (remaining IS NULL OR outstanding<remaining)
      AND last_run_id IS NOT ${terminalRunId}
      AND waiting_for IS NULL AND (wait_until IS NULL OR julianday(wait_until)<=julianday(${now}))
      AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
        WHERE r.thread_id=${ownerThreadId} AND r.run_id=${terminalRunId} AND r.status='completed'
          AND r.ordinal=(SELECT max(latest.ordinal) FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id=${ownerThreadId} AND ${countsAsOwnerRun(sql)}))`;
  if (!start) return false;
  const requestId = OpenItemId.make(id);
  const [prior] = yield* sql<{ readonly revision: number; readonly milestone: string }>`
    SELECT revision,milestone FROM (${current(sql, requestId)})`;
  if (prior && prior.milestone !== "request") return false;
  const revision = (prior?.revision ?? 0) + 1;
  const ref = { requestId, revision };
  if (
    !(yield* recordOwnerContinuation(sql, {
      ...ref,
      ownerThreadId,
      milestone: "request",
      artifactRef: `request-thread:${id}`,
      approval: { threadId: start.asker_thread_id, messageId: start.message_id },
      progressMessageId: null,
      state: { kind: "ready" },
    }))
  )
    return false;
  yield* sql`UPDATE agenda_request_starts SET last_run_id=${terminalRunId},remaining=${start.outstanding} WHERE item_id=${id}`;
  return yield* queueOwnerContinuation(sql, ref, { ownerThreadId, terminalRunId, now });
});
