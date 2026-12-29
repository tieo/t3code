import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Windowed reads of a thread's provider turns by `started_at` or `completed_at` otherwise scan
 * every historical turn for that thread and sort them in a temporary B-tree. Including `ordinal`
 * on the `started_at` index keeps both forward range scans and reverse predecessor seeks ordered.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_thread_started_idx
    ON orchestration_v2_projection_provider_turns(thread_id, started_at, ordinal)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_thread_completed_idx
    ON orchestration_v2_projection_provider_turns(thread_id, completed_at)
  `;
});
