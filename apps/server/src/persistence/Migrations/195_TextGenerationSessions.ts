import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The project each one-shot text call was for, by the session the provider kept of it. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE text_generation_sessions (
      driver TEXT NOT NULL,
      native_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      PRIMARY KEY (driver, native_id)
    ) WITHOUT ROWID
  `;
});
