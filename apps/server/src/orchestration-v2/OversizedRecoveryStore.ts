import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

export class OversizedRecoveryStore extends Context.Service<
  OversizedRecoveryStore,
  {
    /**
     * Threads holding a failed error item that may name an oversized request. The worker decides
     * on the projection; this only narrows the scan to the partial failed-error index.
     */
    readonly failedThreads: () => Effect.Effect<ReadonlyArray<string>, SqlError.SqlError>;
  }
>()("t3/orchestration-v2/OversizedRecoveryStore") {}

export const layer = Layer.effect(
  OversizedRecoveryStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return OversizedRecoveryStore.of({
      failedThreads: Effect.fn("OversizedRecoveryStore.failedThreads")(function* () {
        const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT DISTINCT failure.thread_id
          FROM orchestration_v2_projection_turn_items failure
          INNER JOIN orchestration_v2_projection_threads t ON t.thread_id = failure.thread_id
          WHERE failure.type = 'error' AND failure.status = 'failed'
            AND t.deleted_at IS NULL AND t.archived_at IS NULL
            AND CASE WHEN json_valid(failure.payload_json) THEN (
              json_extract(failure.payload_json, '$.failure.message') LIKE '%too large%'
              OR json_extract(failure.payload_json, '$.failure.code') IN ('api_error_413', '413')
            ) ELSE 0 END
          ORDER BY failure.thread_id
        `;
        return rows.map((row) => row.thread_id);
      }),
    });
  }),
);
