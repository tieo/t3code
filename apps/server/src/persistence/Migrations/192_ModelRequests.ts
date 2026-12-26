import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * One compact row per model request, for latency and throughput reads. Times are epoch
 * milliseconds and the thread and run come from the provider turn, which keeps a row near 450
 * bytes with its indexes. The export stamps each row like a run (see 134) by its rowid; a delete
 * trigger drops the stamp, so pruning old rows needs no second step.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE orchestration_v2_model_requests (
      request_pk INTEGER PRIMARY KEY,
      request_id TEXT NOT NULL,
      provider_turn_id TEXT NOT NULL,
      driver TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      model TEXT,
      requested_at INTEGER,
      started_at INTEGER NOT NULL,
      first_token_at INTEGER,
      completed_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      input_tokens INTEGER,
      cached_input_tokens INTEGER,
      cache_write_tokens INTEGER,
      output_tokens INTEGER,
      reasoning_tokens INTEGER,
      retry INTEGER NOT NULL,
      UNIQUE (provider_turn_id, request_id)
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_model_requests_completed_idx
    ON orchestration_v2_model_requests (completed_at)
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_request_insert
    AFTER INSERT ON orchestration_v2_model_requests
    BEGIN
      DELETE FROM orchestration_v2_export_order
      WHERE kind = 'request' AND id = CAST(new.request_pk AS TEXT);
      INSERT INTO orchestration_v2_export_order (kind, id, at)
      VALUES (
        'request', CAST(new.request_pk AS TEXT),
        strftime('%Y-%m-%dT%H:%M:%fZ', new.completed_at / 1000.0, 'unixepoch')
      );
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_v2_export_order_request_delete
    AFTER DELETE ON orchestration_v2_model_requests
    BEGIN
      DELETE FROM orchestration_v2_export_order
      WHERE kind = 'request' AND id = CAST(old.request_pk AS TEXT);
    END
  `;
});
