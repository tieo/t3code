import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Linked side: what its agents ask of the environment that linked it, owned by the link's session.
  yield* sql`
    CREATE TABLE IF NOT EXISTS linker_outbox (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      sender_json TEXT,
      state TEXT NOT NULL,
      result_json TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS linker_outbox_by_session ON linker_outbox(session_id, state)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS linker_peers (
      session_id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      label TEXT NOT NULL,
      accepting INTEGER NOT NULL,
      seen_at TEXT NOT NULL
    )
  `;

  // Linking side: the per-link switch (off by default), and an audit record that also makes a
  // re-pulled message a no-op.
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_link_inbound (
      environment_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      thread_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_link_inbound_log (
      environment_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      thread_id TEXT,
      outcome TEXT NOT NULL,
      reason TEXT,
      result_json TEXT,
      sender_json TEXT,
      text_length INTEGER,
      at TEXT NOT NULL,
      PRIMARY KEY (environment_id, message_id)
    )
  `;
});
