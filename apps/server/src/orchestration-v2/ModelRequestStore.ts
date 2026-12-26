import type { OrchestrationV2ModelRequest } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";

/** Request rows older than this are pruned, so the table holds a month of timing at most. */
export const MODEL_REQUEST_RETENTION = Duration.days(30);
const PRUNE_PAGE = 5000;
const MAX_QUEUED = 20_000;

/** The default drops requests; the live layer writes them in batches off the provider's event path. */
export class ModelRequestStore extends Context.Reference<{
  readonly record: (request: OrchestrationV2ModelRequest) => Effect.Effect<void>;
}>("t3/orchestration-v2/ModelRequestStore", {
  defaultValue: () => ({ record: () => Effect.void }),
}) {}

const millis = (value: DateTime.Utc | undefined) =>
  value === undefined ? null : DateTime.toEpochMillis(value);

const writeBatch = Effect.fn("ModelRequestStore.writeBatch")(function* (
  batch: ReadonlyArray<OrchestrationV2ModelRequest>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.forEach(
      batch,
      (request) => sql`
        INSERT OR IGNORE INTO orchestration_v2_model_requests (
          request_id, provider_turn_id, driver, provider_instance_id, model,
          requested_at, started_at, first_token_at, completed_at, status, input_tokens,
          cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens, retry
        ) VALUES (
          ${request.id}, ${request.providerTurnId},
          ${request.driver}, ${request.providerInstanceId}, ${request.model ?? null},
          ${millis(request.requestedAt)}, ${DateTime.toEpochMillis(request.startedAt)},
          ${millis(request.firstTokenAt)}, ${DateTime.toEpochMillis(request.completedAt)},
          ${request.status}, ${request.inputTokens ?? null}, ${request.cachedInputTokens ?? null},
          ${request.cacheWriteTokens ?? null}, ${request.outputTokens ?? null},
          ${request.reasoningTokens ?? null}, ${request.retry ? 1 : 0}
        )`,
      { discard: true },
    ),
  );
});

/** Deletes rows completed before the cutoff, a page at a time so no write holds the lock long. */
export const pruneModelRequests = Effect.fn("ModelRequestStore.prune")(function* (
  before: DateTime.Utc,
) {
  const sql = yield* SqlClient.SqlClient;
  const cutoff = DateTime.toEpochMillis(before);
  let deleted = 0;
  for (;;) {
    const rows = yield* sql<{ readonly request_pk: number }>`
      DELETE FROM orchestration_v2_model_requests
      WHERE request_pk IN (
        SELECT request_pk FROM orchestration_v2_model_requests
        WHERE completed_at < ${cutoff} LIMIT ${PRUNE_PAGE}
      )
      RETURNING request_pk`;
    deleted += rows.length;
    if (rows.length < PRUNE_PAGE) return deleted;
    yield* Effect.yieldNow;
  }
});

export const layer = Layer.effect(
  ModelRequestStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const queue = yield* Queue.unbounded<OrchestrationV2ModelRequest>();
    // A failed write drops its batch: the rows are telemetry and must not stall provider events.
    yield* Effect.gen(function* () {
      for (;;) {
        const first = yield* Queue.take(queue);
        const rest = yield* Queue.takeAll(queue);
        yield* writeBatch([first, ...rest]).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.model-requests.write-failed", { cause }),
          ),
        );
        yield* Effect.sleep(Duration.seconds(1));
      }
    }).pipe(Effect.forkScoped);
    return {
      record: Effect.fn("ModelRequestStore.record")(function* (
        request: OrchestrationV2ModelRequest,
      ) {
        if ((yield* Queue.size(queue)) < MAX_QUEUED) yield* Queue.offer(queue, request);
      }),
    };
  }),
);
