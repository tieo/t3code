import { expect, it } from "@effect/vitest";
import { type OrchestrationV2ModelRequest } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelRequestStore from "./ModelRequestStore.ts";

const layerTest = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ModelRequestStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
);

const request = (id: string, completedAt: string): OrchestrationV2ModelRequest => ({
  id,
  providerTurnId: ProviderTurnId.make("provider-turn:one"),
  driver: ProviderDriverKind.make("claudeAgent"),
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  startedAt: DateTime.makeUnsafe(completedAt).pipe(DateTime.subtract({ seconds: 4 })),
  firstTokenAt: DateTime.makeUnsafe(completedAt).pipe(DateTime.subtract({ seconds: 3 })),
  completedAt: DateTime.makeUnsafe(completedAt),
  status: "completed",
  inputTokens: 1210,
  cachedInputTokens: 1000,
  cacheWriteTokens: 200,
  outputTokens: 42,
  retry: false,
});

it.effect("writes recorded requests in batches, once each, and stamps them for the export", () =>
  Effect.gen(function* () {
    const store = yield* ModelRequestStore.ModelRequestStore;
    const sql = yield* SqlClient.SqlClient;
    yield* store.record(request("a", "2026-12-10T10:00:00.000Z"));
    yield* store.record(request("b", "2026-12-10T10:00:05.000Z"));
    yield* store.record(request("a", "2026-12-10T10:00:00.000Z"));
    yield* TestClock.adjust("2 seconds");
    const rows = yield* sql<{ readonly request_id: string; readonly input_tokens: number }>`
      SELECT request_id, input_tokens FROM orchestration_v2_model_requests ORDER BY request_id`;
    expect(rows).toEqual([
      { request_id: "a", input_tokens: 1210 },
      { request_id: "b", input_tokens: 1210 },
    ]);
    const stamps = yield* sql<{ readonly id: string }>`
      SELECT id FROM orchestration_v2_export_order WHERE kind = 'request' ORDER BY seq`;
    expect(stamps).toHaveLength(2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("prunes requests older than the retention and their stamps, and keeps newer ones", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ModelRequestStore.ModelRequestStore;
    yield* store.record(request("old", "2026-10-01T10:00:00.000Z"));
    yield* store.record(request("new", "2026-12-09T10:00:00.000Z"));
    yield* TestClock.adjust("2 seconds");
    const now = DateTime.makeUnsafe("2026-12-10T12:00:00.000Z");
    const deleted = yield* ModelRequestStore.pruneModelRequests(
      DateTime.makeUnsafe(DateTime.toEpochMillis(now) - 30 * 24 * 60 * 60 * 1000),
    );
    expect(deleted).toBe(1);
    const rows = yield* sql<{ readonly request_id: string }>`
      SELECT request_id FROM orchestration_v2_model_requests`;
    expect(rows.map((row) => row.request_id)).toEqual(["new"]);
    const stamps = yield* sql<{ readonly id: string }>`
      SELECT id FROM orchestration_v2_export_order WHERE kind = 'request'`;
    expect(stamps).toHaveLength(1);
  }).pipe(Effect.provide(layerTest)),
);
