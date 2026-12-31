import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import createBackgroundCommandIndex from "./202_BackgroundCommandIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_background_command_idx`;
  yield* createBackgroundCommandIndex;
});
