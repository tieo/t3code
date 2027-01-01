import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("134_ExportOrder", (it) => {
  it.effect("stamps existing rows by time, then new ones by commit, above any event sequence", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES
          ('run:b', 't', 2, 'codex', 'completed', '2026-12-02T00:00:00Z', '2026-12-02T00:00:01Z', '{}'),
          ('run:a', 't', 1, 'codex', 'completed', '2026-12-01T00:00:00Z', '2026-12-01T00:00:01Z', '{}'),
          ('run:r', 't', 3, 'codex', 'running', '2026-12-03T00:00:00Z', NULL, '{}')`;
      yield* runMigrations({ toMigrationInclusive: 134 });

      const stamped = yield* sql<{ readonly seq: number; readonly id: string }>`
        SELECT seq, id FROM orchestration_v2_export_order WHERE kind = 'run' ORDER BY seq`;
      assert.deepStrictEqual(
        stamped.map((row) => row.id),
        ["run:a", "run:b"],
      );
      assert.isAbove(stamped[0]?.seq ?? 0, 1_000_000_000_000);

      // Completing a run, or finishing it again, stamps it again; an unfinished run has no stamp.
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET status = 'completed', completed_at = '2026-11-01T00:00:00Z' WHERE run_id = 'run:r'`;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run:b'`;
      const after = yield* sql<{ readonly id: string }>`
        SELECT id FROM orchestration_v2_export_order WHERE kind = 'run' ORDER BY seq`;
      assert.deepStrictEqual(
        after.map((row) => row.id),
        ["run:a", "run:r"],
      );
    }),
  );
});
