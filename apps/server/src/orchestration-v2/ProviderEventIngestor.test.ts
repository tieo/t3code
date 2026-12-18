import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2PlanArtifact,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const makeLayer = (
  instances: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry> = ProviderInstanceRegistry.layerEmpty,
) => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        instances,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
};

const layer = makeLayer();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

const driver = ProviderDriverKind.make("acp");
const providerSessionId = ProviderSessionId.make("provider-session:ingest-usage");
const providerThreadId = ProviderThreadId.make("provider-thread:ingest-usage");
const baseTimeMs = Date.parse("2026-12-18T12:00:00.000Z");

const makeUsageHarness = (initialLimits: ServerProvider["usageLimits"]) => {
  let usageLimits = initialLimits;
  const refreshCalls: Array<unknown> = [];
  const instance = {
    instanceId,
    snapshot: {
      getSnapshot: Effect.sync(
        () => ({ instanceId, auth: { status: "authenticated" }, usageLimits }) as ServerProvider,
      ),
      refreshUsage: (options?: unknown) =>
        Effect.sync(() => {
          refreshCalls.push(options);
        }),
    },
  } as unknown as ProviderInstance;
  const instances = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(PubSub.unbounded<void>(), (changes) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
        listInstances: Effect.succeed([instance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: PubSub.subscribe(changes),
      }),
    ),
  );
  return {
    layer: makeLayer(instances),
    refreshCalls,
    setUsageLimits: (next: ServerProvider["usageLimits"]) => {
      usageLimits = next;
    },
  };
};

const startTurn = (name: string, ordinal = 1) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const now = yield* DateTime.now;
    const providerTurnId = ProviderTurnId.make(`provider-turn:${name}`);
    yield* ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: instanceId,
      threadId,
      runId: originRunId,
      nodeId: NodeId.make(`node:${name}`),
      event: {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          id: providerTurnId,
          providerThreadId,
          nodeId: NodeId.make(`node:${name}`),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    });
    return providerTurnId;
  });

const completeTurn = (providerTurnId: ProviderTurnId, ordinal = 1) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    yield* ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: instanceId,
      threadId,
      runId: originRunId,
      event: {
        type: "turn.terminal",
        driver,
        providerThreadId,
        providerTurnId,
        runOrdinal: ordinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      },
    });
    yield* Effect.yieldNow;
  });

describe("ProviderEventIngestor usage refresh on ended turns", () => {
  it.effect("refreshes immediately on usage_limit failure even when checkedAt is recent", () => {
    const harness = makeUsageHarness({
      checkedAt: "2026-12-18T11:59:30.000Z",
      windows: [],
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(baseTimeMs);
      yield* createThread;
      const providerTurnId = yield* startTurn("limit");
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: instanceId,
        threadId,
        runId: originRunId,
        nodeId: NodeId.make("node:limit"),
        event: {
          type: "turn.terminal",
          driver,
          providerThreadId,
          providerTurnId,
          runOrdinal: 1,
          failureItemOrdinal: 1,
          status: "failed",
          failure: makeProviderFailure({ class: "usage_limit", message: "Quota exhausted" }),
          threadDisposition: "reusable",
        },
      });
      yield* Effect.yieldNow;
      assert.deepEqual(harness.refreshCalls, [undefined]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refreshes on completed turn when checkedAt is stale and throttles retries", () => {
    const harness = makeUsageHarness({
      checkedAt: "2026-12-18T11:55:00.000Z",
      windows: [],
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(baseTimeMs);
      yield* createThread;
      const first = yield* startTurn("stale-1");
      yield* completeTurn(first, 1);
      assert.deepEqual(harness.refreshCalls, [undefined]);

      // Back-to-back completion while checkedAt has not moved does not repeat within 5 min.
      yield* TestClock.adjust("4 minutes");
      const second = yield* startTurn("stale-2", 2);
      yield* completeTurn(second, 2);
      assert.equal(harness.refreshCalls.length, 1);

      yield* TestClock.adjust("1 minute");
      const third = yield* startTurn("stale-3", 3);
      yield* completeTurn(third, 3);
      assert.equal(harness.refreshCalls.length, 2);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "refreshes once when an adapter emits an ended provider_turn.updated before turn.terminal",
    () => {
      const harness = makeUsageHarness({
        checkedAt: "2026-12-18T11:54:00.000Z",
        windows: [],
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(baseTimeMs);
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make("provider-turn:acp-ended");
        yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: instanceId,
          threadId,
          runId: originRunId,
          nodeId: NodeId.make("node:acp-ended"),
          event: {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: providerTurnId,
              providerThreadId,
              nodeId: NodeId.make("node:acp-ended"),
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
        });
        yield* completeTurn(providerTurnId, 1);
        assert.deepEqual(harness.refreshCalls, [undefined]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "skips refresh on completed turn when checkedAt is fresh or limits unavailable for good",
    () => {
      const harness = makeUsageHarness({
        checkedAt: "2026-12-18T11:55:00.001Z",
        windows: [],
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(baseTimeMs);
        yield* createThread;
        const fresh = yield* startTurn("fresh");
        yield* completeTurn(fresh, 1);
        assert.equal(harness.refreshCalls.length, 0);

        harness.setUsageLimits({
          checkedAt: "2026-12-18T11:50:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported" },
        });
        const unavailable = yield* startTurn("unavailable", 2);
        yield* completeTurn(unavailable, 2);
        assert.equal(harness.refreshCalls.length, 0);

        harness.setUsageLimits({
          checkedAt: "2026-12-18T11:50:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed" },
        });
        const failed = yield* startTurn("probe-failed", 3);
        yield* completeTurn(failed, 3);
        assert.equal(harness.refreshCalls.length, 1);
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
