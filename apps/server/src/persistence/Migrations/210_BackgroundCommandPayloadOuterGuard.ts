import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Recreate the background-command index with the outer payload guard so the
 * 202/206 inner-only predicate and the query predicate match on every host.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_background_command_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_background_command_idx
    ON orchestration_v2_projection_turn_items(updated_at, thread_id)
    WHERE type = 'command_execution' AND status = 'completed'
      AND CASE WHEN json_valid(payload_json)
        THEN CASE WHEN json_valid(json_extract(payload_json, '$.output'))
          THEN json_extract(json_extract(payload_json, '$.output'), '$.execution_state')
        END
      END = 'background_running'
  `;
});
