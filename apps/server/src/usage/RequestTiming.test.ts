import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readRequestTiming } from "./RequestTiming.ts";

const EPOCH_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"));
const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(EPOCH_MS + offsetMs));

const turnPayload = (input: {
  readonly id: string;
  readonly status: string;
  readonly outputTokens?: number;
  readonly firstOutputMs: number;
  readonly lastOutputMs: number;
}) =>
  JSON.stringify({
    id: input.id,
    providerThreadId: "pt-1",
    nodeId: "node-1",
    runAttemptId: null,
    nativeTurnRef: null,
    ordinal: 1,
    status: input.status,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    timing: {
      model: "m",
      firstOutputAt: at(input.firstOutputMs),
      lastOutputAt: at(input.lastOutputMs),
      ...(input.outputTokens === undefined ? {} : { outputTokens: input.outputTokens }),
    },
  });

it.effect(
  "reads completed turns only, startup and rate per model, unknown rate without tokens",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, provider, status, updated_at, payload_json)
        VALUES ('pt-1', 'codex', 'idle', '2026-01-01T00:00:00.000Z', '{}')`;
      const rows = [
        {
          id: "t1",
          status: "completed",
          outputTokens: 500,
          firstOutputMs: 2000,
          lastOutputMs: 12000,
        },
        {
          id: "t2",
          status: "completed",
          outputTokens: 1000,
          firstOutputMs: 4000,
          lastOutputMs: 14000,
        },
        { id: "t3", status: "completed", firstOutputMs: 6000, lastOutputMs: 9000 },
        // Interrupted after a slow start and a burst of tokens: never enters the figures.
        {
          id: "t4",
          status: "interrupted",
          outputTokens: 9,
          firstOutputMs: 59000,
          lastOutputMs: 59001,
        },
      ];
      for (const [ordinal, row] of rows.entries()) {
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, completed_at, payload_json)
          VALUES (${row.id}, 'thread-1', 'pt-1', 'node-1', ${ordinal + 1}, ${row.status},
            '2026-01-01T00:01:00.000Z', ${turnPayload(row)})`;
      }
      const summary = yield* readRequestTiming();
      expect(summary.models).toHaveLength(1);
      const [model] = summary.models;
      expect(model?.driver).toBe("codex");
      expect(model?.turns).toBe(3);
      expect(model?.startupMs).toEqual({ median: 4000, p90: 5600, samples: 3 });
      expect(model?.tokensPerSecond).toEqual({ median: 75, p90: 95, samples: 2 });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
