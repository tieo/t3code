import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE session_editor_pending_files (
      command_id TEXT PRIMARY KEY,
      owner_pid INTEGER NOT NULL,
      backup_path TEXT NOT NULL,
      backup_hash TEXT NOT NULL,
      staged_json TEXT NOT NULL
    )
  `;
});
