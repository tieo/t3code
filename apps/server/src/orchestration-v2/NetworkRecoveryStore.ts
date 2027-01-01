import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** A thread whose latest executed run failed with a network failure at its root node. */
export interface NetworkFailedThread {
  readonly threadId: string;
  readonly runId: string;
  readonly failedAtMs: number;
  readonly providerInstanceId: string | null;
  readonly archived: boolean;
  readonly settled: boolean;
  readonly snoozedUntilMs: number | null;
  readonly delegate: boolean;
}

export interface NetworkResumeRow {
  readonly threadId: string;
  readonly runId: string;
  readonly attempts: number;
  readonly nextAttemptAtMs: number;
  readonly resumedAtMs: number | null;
  readonly gaveUpAtMs: number | null;
}

export class NetworkRecoveryStore extends Context.Service<
  NetworkRecoveryStore,
  {
    readonly failedThreads: () => Effect.Effect<
      ReadonlyArray<NetworkFailedThread>,
      SqlError.SqlError
    >;
    readonly rows: () => Effect.Effect<ReadonlyArray<NetworkResumeRow>, SqlError.SqlError>;
    readonly save: (row: NetworkResumeRow) => Effect.Effect<void, SqlError.SqlError>;
    readonly remove: (threadId: string) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/orchestration-v2/NetworkRecoveryStore") {}

const iso = (ms: number | null) =>
  ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms));
const ms = (value: string | null) => (value === null ? null : Date.parse(value));

export const layer = Layer.effect(
  NetworkRecoveryStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return NetworkRecoveryStore.of({
      failedThreads: Effect.fn("NetworkRecoveryStore.failedThreads")(function* () {
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string;
          readonly completed_at: string | null;
          readonly updated_at: string | null;
          readonly provider_instance_id: string | null;
          readonly archived_at: string | null;
          readonly settled_override: string | null;
          readonly snoozed_until: string | null;
          readonly relationship: string | null;
        }>`
          SELECT t.thread_id, r.run_id, r.completed_at,
            json_extract(t.payload_json, '$.updatedAt') AS updated_at,
            json_extract(r.payload_json, '$.providerInstanceId') AS provider_instance_id,
            json_extract(t.payload_json, '$.archivedAt') AS archived_at,
            json_extract(t.payload_json, '$.settledOverride') AS settled_override,
            json_extract(t.payload_json, '$.snoozedUntil') AS snoozed_until,
            json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship
          FROM orchestration_v2_projection_threads t
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
            -- latestExecutedRun: the run that ended last (runRanAfter).
            ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
              latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          ) AND r.status = 'failed'
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          WHERE t.deleted_at IS NULL
            -- Spelled as in 138_NetworkResume so the partial index serves it.
            AND t.thread_id IN (
              SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
              WHERE failure.type = 'error' AND failure.status = 'failed'
                AND CASE WHEN json_valid(failure.payload_json) THEN
                  json_extract(failure.payload_json, '$.failure.class') = 'network'
                  ELSE 0 END
            )
            AND json_valid(item.payload_json)
            AND json_extract(item.payload_json, '$.failure.class') = 'network'
          ORDER BY t.thread_id
        `;
        return rows.map((row): NetworkFailedThread => ({
          threadId: row.thread_id,
          runId: row.run_id,
          failedAtMs: ms(row.completed_at ?? row.updated_at) ?? 0,
          providerInstanceId: row.provider_instance_id,
          archived: row.archived_at !== null,
          settled: row.settled_override === "settled",
          snoozedUntilMs: ms(row.snoozed_until),
          delegate: row.relationship === "subagent",
        }));
      }),
      rows: Effect.fn("NetworkRecoveryStore.rows")(function* () {
        const rows = yield* sql<{
          readonly thread_id: string;
          readonly run_id: string;
          readonly attempts: number;
          readonly next_attempt_at: string;
          readonly resumed_at: string | null;
          readonly gave_up_at: string | null;
        }>`SELECT thread_id, run_id, attempts, next_attempt_at, resumed_at, gave_up_at FROM orchestration_v2_network_resumes`;
        return rows.map((row): NetworkResumeRow => ({
          threadId: row.thread_id,
          runId: row.run_id,
          attempts: row.attempts,
          nextAttemptAtMs: Date.parse(row.next_attempt_at),
          resumedAtMs: ms(row.resumed_at),
          gaveUpAtMs: ms(row.gave_up_at),
        }));
      }),
      save: Effect.fn("NetworkRecoveryStore.save")(function* (row: NetworkResumeRow) {
        yield* sql`
          INSERT INTO orchestration_v2_network_resumes
            (thread_id, run_id, attempts, next_attempt_at, resumed_at, gave_up_at)
          VALUES (${row.threadId}, ${row.runId}, ${row.attempts}, ${iso(row.nextAttemptAtMs)},
            ${iso(row.resumedAtMs)}, ${iso(row.gaveUpAtMs)})
          ON CONFLICT(thread_id) DO UPDATE SET run_id = excluded.run_id,
            attempts = excluded.attempts, next_attempt_at = excluded.next_attempt_at,
            resumed_at = excluded.resumed_at, gave_up_at = excluded.gave_up_at
        `;
      }),
      remove: Effect.fn("NetworkRecoveryStore.remove")(function* (threadId: string) {
        yield* sql`DELETE FROM orchestration_v2_network_resumes WHERE thread_id = ${threadId}`;
      }),
    });
  }),
);
