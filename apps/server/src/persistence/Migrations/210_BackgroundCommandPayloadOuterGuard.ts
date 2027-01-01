import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The 202/206 index predicate guards only the extracted output, so its build and
 * later inserts still evaluate json_extract over a malformed payload. Hosts whose
 * index was rebuilt with the outer payload guard then reject the inner-only
 * query predicate with "no query solution" under INDEXED BY. Recreate the index
 * with the outer guard so query and index predicates match on every host; hosts
 * that already recorded 206 keep its definition until this runs.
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
