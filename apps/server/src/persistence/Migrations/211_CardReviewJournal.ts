import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE card_review_journal (
      sequence INTEGER PRIMARY KEY,
      card_key TEXT NOT NULL UNIQUE,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      surface TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      delivery_batch INTEGER,
      delivered_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX card_review_pending_idx ON card_review_journal (sequence)
    WHERE delivered_at IS NULL
  `;
});
