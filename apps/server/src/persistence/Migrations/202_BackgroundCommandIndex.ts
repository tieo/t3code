import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The shell's completed-command read otherwise walks every completed command of a thread and
 * decodes each output. Keep this predicate identical to ProjectionStore's background-running
 * branch so the sparse index serves both its targeted and full-shell shapes by `updated_at`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_background_command_idx
    ON orchestration_v2_projection_turn_items(updated_at, thread_id)
    WHERE type = 'command_execution' AND status = 'completed'
      AND CASE WHEN json_valid(payload_json) THEN
        CASE WHEN json_valid(json_extract(payload_json, '$.output'))
          THEN json_extract(json_extract(payload_json, '$.output'), '$.execution_state')
        END
      END = 'background_running'
  `;
});
