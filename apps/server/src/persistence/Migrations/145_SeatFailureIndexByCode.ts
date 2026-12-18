import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Permission failures stored before Google's verification code was read as the seat's are seat
  // failures too (isStoredSeatFailure). Keep this predicate identical to ProjectionStore's filter
  // so the partial index serves it.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_seat_failure_idx`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_seat_failure_idx
    ON orchestration_v2_projection_turn_items(thread_id)
    WHERE type = 'error' AND status = 'failed'
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.failure.class') = 'seat_unavailable'
        OR (json_extract(payload_json, '$.failure.class') = 'permission_error'
          AND json_extract(payload_json, '$.failure.code') = 'VALIDATION_REQUIRED')
        ELSE 0 END
  `;
});
