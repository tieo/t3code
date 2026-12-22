import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const MAX_LINES = 12;

const CompletionLine = Schema.Struct({
  itemId: Schema.String,
  lineId: Schema.Int,
  sourceMessageId: Schema.NullOr(Schema.String),
  status: Schema.String,
  blockedOnKind: Schema.NullOr(Schema.String),
  evidenceRef: Schema.NullOr(Schema.String),
});

const CompletionEvidenceJson = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.Literals(["untracked", "outstanding", "reported_complete"]),
    tracked: Schema.Int,
    outstanding: Schema.Int,
    blocked: Schema.Int,
    declined: Schema.Int,
    lines: Schema.Array(CompletionLine),
    unmatchedRequestSpans: Schema.optionalKey(
      Schema.Array(Schema.Struct({ messageId: Schema.String, start: Schema.Int, end: Schema.Int })),
    ),
    unlinkedUserMessageIds: Schema.optionalKey(Schema.Array(Schema.String)),
    unlinkedRequestMessageIds: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
const encodeEvidence = Schema.encodeEffect(CompletionEvidenceJson);
const decodeEvidence = Schema.decodeEffect(CompletionEvidenceJson);

const collectAgendaCompletionEvidence = Effect.fn("Agenda.collectCompletionEvidence")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
  appliedAt: string,
) {
  const goals = sql`
    SELECT item.item_id AS "itemId", line.line_id AS "lineId",
      line.source_message_id AS "sourceMessageId", line.status,
      CASE
        WHEN item.work_state = 'needs_user' THEN 'user'
        WHEN item.work_state = 'blocked' THEN COALESCE(item.blocked_on_kind, 'unknown')
        ELSE NULL
      END AS "itemBlock",
      (
        SELECT evidence.ref FROM agenda_assistant_shadow_evidence AS evidence
        WHERE evidence.item_id = line.item_id AND evidence.line_id = line.line_id
          AND evidence.at >= line.status_at
          AND (evidence.kind = 'receipt' OR (
            evidence.kind = 'check' AND evidence.ref LIKE 'job:%' AND EXISTS (
              SELECT 1 FROM t3_jobs AS job
              WHERE job.job_id = substr(evidence.ref, 5) AND job.thread_id = ${threadId}
                AND job.state = 'exited' AND job.exit_code = 0 AND job.ended_at <= evidence.at
            )
          ))
        ORDER BY evidence.evidence_id DESC LIMIT 1
      ) AS "evidenceRef"
    FROM agenda_assistant_shadow_items AS item
    JOIN agenda_assistant_shadow_lines AS line ON line.item_id = item.item_id
    WHERE item.state = 'open' AND (item.origin != 'promise' OR item.asks > 0) AND line.status != 'waived'
      AND (item.thread_id = ${threadId} OR item.owner_thread_id = ${threadId})
  `;
  const scope = sql`
    SELECT "itemId", "lineId", "sourceMessageId", status, "evidenceRef",
      CASE WHEN status != 'claimed' OR "evidenceRef" IS NULL THEN "itemBlock" END AS "blockedOnKind"
    FROM (${goals})
  `;
  const [counts] = yield* sql<{
    readonly tracked: number;
    readonly outstanding: number;
    readonly blocked: number;
  }>`
    SELECT count(*) AS tracked,
      count(*) FILTER (WHERE status != 'claimed' OR "evidenceRef" IS NULL) AS outstanding,
      count(*) FILTER (WHERE "blockedOnKind" IS NOT NULL) AS blocked
    FROM (${scope})`;
  const { tracked, outstanding, blocked } = counts!;
  const lines = yield* sql<typeof CompletionLine.Type>`
    SELECT * FROM (${scope})
    ORDER BY (status = 'claimed' AND "evidenceRef" IS NOT NULL),
      EXISTS (SELECT 1 FROM agenda_intake a
        WHERE a.thread_id=${threadId} AND a.message_id="sourceMessageId"
          AND a.role='user' AND a.run_id=${runId}) DESC,
      "itemId" IN (
        SELECT ask.item_id FROM agenda_intake a
        JOIN agenda_assistant_shadow_asks ask ON ask.message_id=a.message_id AND ask.thread_id=a.thread_id
        WHERE a.thread_id=${threadId} AND a.role='user' AND a.run_id=${runId} AND ask.relation='repeat'
      ) DESC,
      "itemId", "lineId" LIMIT ${MAX_LINES}`;
  const state =
    tracked === 0
      ? ("untracked" as const)
      : outstanding > 0
        ? ("outstanding" as const)
        : ("reported_complete" as const);
  const [declined] = yield* sql<{ readonly count: number }>`
    SELECT count(*) AS count
    FROM agenda_assistant_shadow_items
    WHERE state = 'closed' AND resolution = 'dropped' AND closed_at = ${appliedAt}
      AND (thread_id = ${threadId} OR owner_thread_id = ${threadId})
  `;
  return { state, tracked, outstanding, blocked, declined: declined?.count ?? 0, lines };
});

export const recordAgendaCompletionEvidence = Effect.fn("Agenda.recordCompletionEvidence")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly sequence: number;
      readonly at: string;
    },
  ) {
    const evidence = yield* collectAgendaCompletionEvidence(
      sql,
      input.threadId,
      input.runId,
      input.at,
    );
    // Bound the lookback by human messages. Automated turns must not displace a source,
    // and an extraction hint alone never counts as an outstanding or authorized goal.
    const unlinked = yield* sql<{ readonly id: string; readonly hinted: number }>`
      WITH recent AS (
        SELECT message_id,extraction_json FROM agenda_intake
        WHERE thread_id=${input.threadId} AND role='user' AND sequence<=${input.sequence}
          AND sequence>=(SELECT first_sequence FROM agenda_checkpoint WHERE source='assistant')
        ORDER BY sequence DESC LIMIT ${MAX_LINES}
      )
      SELECT recent.message_id AS id, EXISTS (SELECT 1 FROM json_each(recent.extraction_json,'$.spans') span
        WHERE json_extract(span.value,'$.kind')='request') AS hinted FROM recent
      WHERE NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_asks a
          WHERE a.message_id=recent.message_id AND a.thread_id=${input.threadId})
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_items i
          WHERE i.thread_id=${input.threadId} AND i.source_message_id=recent.message_id)
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_entries e
          WHERE e.thread_id=${input.threadId} AND e.question_message_id=recent.message_id)`;
    // A linked clause can share a message with an unrelated request. Keep the uncovered
    // offsets for review without granting a wake or changing the tracked goal count.
    const unmatched = yield* sql<{
      readonly messageId: string;
      readonly start: number;
      readonly end: number;
    }>`
      WITH recent AS (
        SELECT message_id,extraction_json,sequence FROM agenda_intake
        WHERE thread_id=${input.threadId} AND role='user' AND sequence<=${input.sequence}
          AND sequence>=(SELECT first_sequence FROM agenda_checkpoint WHERE source='assistant')
        ORDER BY sequence DESC LIMIT ${MAX_LINES}
      ), spans AS (
        SELECT message_id,sequence,span.value->>'start' AS lo,span.value->>'end' AS hi
        FROM recent CROSS JOIN json_each(recent.extraction_json,'$.spans') span
        WHERE span.value->>'kind'='request'
      )
      SELECT DISTINCT message_id AS "messageId",lo AS start,hi AS "end" FROM spans
      WHERE typeof(lo)='integer' AND typeof(hi)='integer' AND lo>=0 AND hi>lo
        AND EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines l
          WHERE l.source_thread_id=${input.threadId} AND l.source_message_id=spans.message_id
            AND l.start_offset IS NOT NULL AND l.end_offset IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_lines l
          WHERE l.source_thread_id=${input.threadId} AND l.source_message_id=spans.message_id
            AND l.start_offset<hi AND l.end_offset>lo)
        AND NOT EXISTS (SELECT 1 FROM agenda_assistant_shadow_asks a
          WHERE a.thread_id=${input.threadId} AND a.message_id=spans.message_id
            AND a.start_offset<hi AND a.end_offset>lo)
      ORDER BY sequence DESC,lo,hi LIMIT ${MAX_LINES}`;
    const hinted = unlinked.filter((row) => row.hinted === 1);
    const [previous] = yield* sql<{ readonly evidence: string }>`
      SELECT evidence_json AS evidence FROM agenda_turn_completion_evidence
      WHERE thread_id=${input.threadId} AND sequence < ${input.sequence}
      ORDER BY sequence DESC LIMIT 1`;
    const previousEvidence = previous ? yield* decodeEvidence(previous.evidence) : null;
    // An empty extraction pass must not erase a still-outstanding receipt. This can happen when
    // projection repair or a handoff moves the source outside the new pass scope. Keep the last
    // outstanding lines until a later pass explicitly settles them.
    const carried =
      evidence.state === "untracked" && previousEvidence?.state === "outstanding"
        ? {
            ...evidence,
            state: "outstanding" as const,
            tracked: previousEvidence.tracked,
            outstanding: previousEvidence.outstanding,
            blocked: previousEvidence.blocked,
            lines: previousEvidence.lines,
          }
        : evidence;
    const encoded = yield* encodeEvidence({
      ...carried,
      ...(unmatched.length ? { unmatchedRequestSpans: unmatched } : {}),
      ...(unlinked.length ? { unlinkedUserMessageIds: unlinked.map((row) => row.id) } : {}),
      ...(hinted.length ? { unlinkedRequestMessageIds: hinted.map((row) => row.id) } : {}),
    });
    yield* sql`
      INSERT INTO agenda_turn_completion_evidence(thread_id, run_id, sequence, evidence_json)
      VALUES (${input.threadId}, ${input.runId}, ${input.sequence}, ${encoded})
      ON CONFLICT(thread_id, run_id) DO NOTHING`;
    // A turn pass examined this session; coverage stops listing it as unchecked.
    yield* sql`
      INSERT INTO agenda_codeguard_checked(thread_id, checked_at)
      VALUES (${input.threadId}, ${input.at})
      ON CONFLICT(thread_id) DO UPDATE SET checked_at=excluded.checked_at`;
    return {
      state: carried.state,
      previousState: previousEvidence?.state ?? null,
      outstanding: carried.outstanding,
      lines: carried.lines,
    };
  },
);

export const readAgendaCompletionEvidence = Effect.fn("Agenda.readCompletionEvidence")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly threadId: ThreadId; readonly runId: RunId },
) {
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [pass] = yield* sql<{
        readonly sequence: number;
        readonly applied: number;
      }>`
        SELECT queue.upto_sequence AS sequence,
          EXISTS (
            SELECT 1 FROM agenda_assistant_calls AS call
            WHERE call.queue_id = queue.queue_id AND call.pass = 'turn'
              AND call.upto_sequence = queue.upto_sequence AND call.state = 'applied'
          ) AS applied
        FROM agenda_assistant_queue AS queue
        JOIN orchestration_v2_projection_runs AS run ON run.run_id = queue.key
        WHERE queue.thread_id = ${input.threadId} AND run.thread_id = queue.thread_id
          AND queue.pass = 'turn' AND queue.key = ${input.runId}
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS newer
            WHERE newer.thread_id = run.thread_id AND newer.ordinal > run.ordinal
          )`;
      if (pass === undefined) {
        const [checkpoint] = yield* sql`SELECT 1 FROM agenda_checkpoint WHERE source = 'assistant'`;
        return {
          ...input,
          state: checkpoint === undefined ? ("off" as const) : ("pending" as const),
          sequence: null,
        };
      }
      if (pass.applied !== 1) {
        return { ...input, state: "pending" as const, sequence: pass?.sequence ?? null };
      }

      const [receipt] = yield* sql<{ readonly evidence: string }>`
        SELECT evidence_json AS evidence FROM agenda_turn_completion_evidence
        WHERE thread_id = ${input.threadId} AND run_id = ${input.runId} AND sequence = ${pass.sequence}`;
      if (receipt === undefined) {
        return { ...input, state: "pending" as const, sequence: pass.sequence };
      }
      const evidence = yield* decodeEvidence(receipt.evidence);
      return { ...input, ...evidence, sequence: pass.sequence };
    }),
  );
});
