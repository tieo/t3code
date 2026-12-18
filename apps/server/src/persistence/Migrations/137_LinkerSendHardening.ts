import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Messages from a linked environment: the threads whose full-access mode the user confirmed, a
// count for the refusals that share one audit row, and the indexes the rate limit and the daily
// purge read the audit log by.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE peer_link_inbound ADD COLUMN full_access_thread_ids_json TEXT NOT NULL DEFAULT '[]'
  `;
  yield* sql`ALTER TABLE peer_link_inbound_log ADD COLUMN repeated INTEGER NOT NULL DEFAULT 1`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS peer_link_inbound_log_by_link
    ON peer_link_inbound_log(environment_id, at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS peer_link_inbound_log_by_at ON peer_link_inbound_log(at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS linker_outbox_by_expiry ON linker_outbox(state, expires_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS linker_outbox_by_update ON linker_outbox(updated_at)
  `;
});
