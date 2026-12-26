import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // One row per failed run the server tries to resume after a network drop. The attempt count
  // is stored so a restart neither repeats nor forgets an attempt.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_network_resumes (
      thread_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at TEXT NOT NULL,
      resumed_at TEXT,
      gave_up_at TEXT,
      last_reason TEXT
    )
  `;
  // The recovery scan reads every thread's failures. Keep this predicate identical to
  // NetworkRecoveryStore's candidate query so the partial index serves it.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_network_idx
    ON orchestration_v2_projection_turn_items(thread_id)
    WHERE type = 'error' AND status = 'failed'
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.failure.class') = 'network'
        ELSE 0 END
  `;
});
