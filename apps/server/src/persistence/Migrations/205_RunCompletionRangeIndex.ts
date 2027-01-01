import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Global completion windows have no thread filter. Unfinished runs never match them.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_completed_at_idx
    ON orchestration_v2_projection_runs(completed_at)
    WHERE completed_at IS NOT NULL
  `;
});
