import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Window scans over turn items filter on updated_at (the waste monitors'
  // hourly reads on a multi-gigabyte state db). Without an index each one
  // scans the whole table, payloads included.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_updated_at_idx
    ON orchestration_v2_projection_turn_items(updated_at, type)
  `;
});
