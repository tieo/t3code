import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The turn-end check of missed tell_user calls left with the tool.
  yield* sql`DROP TABLE IF EXISTS info_turns`;
  yield* sql`DROP TABLE IF EXISTS info_felt_misses`;
  yield* sql`DROP TABLE IF EXISTS info_models`;
  // So did the answers cards sent to their threads.
  yield* sql`DROP TABLE IF EXISTS info_answer_outbox`;
});
