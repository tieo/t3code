import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NetworkRecoveryStore from "./NetworkRecoveryStore.ts";

const layer = NetworkRecoveryStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const insertThread = (
  sql: SqlClient.SqlClient,
  id: string,
  runId: string,
  failureClass: string,
  extra: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${id}, 'p', 't', 'claudeAgent', 'full-access', 'default', '2026-12-11T14:00:00.000Z', '2026-12-11T14:26:00.000Z',
        ${JSON.stringify({ updatedAt: "2026-12-11T14:26:00.000Z", archivedAt: null, settledOverride: null, lineage: { relationshipToParent: null }, ...extra })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${runId}, ${id}, 1, 'claudeAgent', 'failed', '2026-12-11T14:25:00.000Z', '2026-12-11T14:26:00.000Z',
        ${JSON.stringify({ rootNodeId: "node:root", providerInstanceId: "claude-a", startedAt: "2026-12-11T14:25:00.000Z" })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${`item:${runId}`}, ${id}, ${runId}, 'node:root', 1, 'error', 'failed', '2026-12-11T14:26:00.000Z',
        ${JSON.stringify({ failure: { class: failureClass, message: "x", code: null, retryable: null } })})`;
  });

it.effect("lists only threads whose latest run failed by network, and keeps attempt rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* NetworkRecoveryStore.NetworkRecoveryStore;
    yield* insertThread(sql, "thread:net", "run:net", "network");
    yield* insertThread(sql, "thread:limit", "run:limit", "usage_limit");
    yield* insertThread(sql, "thread:502", "run:502", "provider_error");
    yield* insertThread(sql, "thread:snoozed", "run:snoozed", "network", {
      snoozedUntil: "2026-12-11T20:00:00.000Z",
    });
    const failed = yield* store.failedThreads();
    assert.deepEqual(
      failed.map((thread) => [thread.threadId, thread.runId, thread.providerInstanceId]),
      [
        ["thread:net", "run:net", "claude-a"],
        ["thread:snoozed", "run:snoozed", "claude-a"],
      ],
    );
    assert.equal(failed[0]?.failedAtMs, Date.parse("2026-12-11T14:26:00.000Z"));
    assert.equal(failed[1]?.snoozedUntilMs, Date.parse("2026-12-11T20:00:00.000Z"));

    const row = {
      threadId: "thread:net",
      runId: "run:net",
      attempts: 2,
      nextAttemptAtMs: 1_000,
      resumedAtMs: null,
      gaveUpAtMs: null,
    };
    yield* store.save(row);
    yield* store.save({ ...row, attempts: 3 });
    assert.deepEqual(yield* store.rows(), [{ ...row, attempts: 3 }]);
    yield* store.remove("thread:net");
    assert.deepEqual(yield* store.rows(), []);
  }).pipe(Effect.provide(layer)),
);
