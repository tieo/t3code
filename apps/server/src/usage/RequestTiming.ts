import {
  REQUEST_TIMING_WINDOW,
  summarizeModelTimings,
  summarizePooledTimings,
  type TurnTimingSample,
} from "@t3tools/shared/requestTiming";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { OrchestrationV2ProviderTurnJson } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RequestTimingSummary } from "@t3tools/contracts/usage";

const decodeTurn = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderTurnJson),
);

// Enough completed turns that every model in use fills its window; older turns never count.
const SCAN_LIMIT = 2000;

interface TurnRow {
  readonly driver: string;
  readonly payload_json: string;
}

/**
 * Per-model startup time and tokens per second over each model's latest completed turns.
 * Interrupted, failed and cancelled turns carry a timing record but never enter the figures.
 */
export const readRequestTiming = Effect.fn("RequestTiming.read")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<TurnRow>`
    SELECT thread.provider AS driver, turn.payload_json AS payload_json
    FROM orchestration_v2_projection_provider_turns AS turn
    JOIN orchestration_v2_projection_provider_threads AS thread
      ON thread.provider_thread_id = turn.provider_thread_id
    WHERE turn.status = 'completed'
      AND json_extract(turn.payload_json, '$.timing') IS NOT NULL
    ORDER BY turn.completed_at DESC
    LIMIT ${SCAN_LIMIT}
  `.pipe(
    // A read the database refused is an empty history to nobody: the caller sees the failure.
    Effect.orDie,
  );
  const samples: TurnTimingSample[] = [];
  for (const row of rows) {
    const decoded = decodeTurn(row.payload_json);
    // A payload the current schema cannot read has no usable timing; the rest still count.
    if (decoded._tag === "None") continue;
    const { timing, startedAt } = decoded.value;
    if (timing === undefined || startedAt === null) continue;
    samples.push({
      driver: row.driver,
      model: timing.model,
      startedAt: DateTime.formatIso(startedAt),
      firstOutputAt: timing.firstOutputAt,
      lastOutputAt: timing.lastOutputAt,
      outputTokens: timing.outputTokens,
    });
  }
  const summary: RequestTimingSummary = {
    window: REQUEST_TIMING_WINDOW,
    models: summarizeModelTimings(samples).map((model) => ({
      ...model,
      driver: ProviderDriverKind.make(model.driver),
    })),
    aggregate: summarizePooledTimings(samples),
  };
  return summary;
});
