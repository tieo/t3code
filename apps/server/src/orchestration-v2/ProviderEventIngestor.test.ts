import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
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
        database,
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

describe("ProviderEventIngestor progress writes", () => {
  it.effect(
    "stores tool nodes, command items and messages exactly as the JSON event codec encodes them",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const driver = ProviderDriverKind.make("acp");
        const startedAt = DateTime.makeUnsafe("2026-03-01T10:00:00.123Z");
        const nativeItemRef = { driver, nativeId: "  call-1  ", strength: "strong" as const };
        const node: OrchestrationV2ExecutionNode = {
          id: NodeId.make("node:ingest-tool"),
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: NodeId.make("node:ingest-root"),
          kind: "tool_call",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          type: "command_execution",
          id: TurnItemId.make("item:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          toolSource: { key: " shell ", name: "Shell", kind: "integration" },
          input: "ls",
          output: "a\nb",
          exitCode: 0,
          startedAt,
          completedAt: DateTime.makeUnsafe("2026-03-01T10:00:01Z"),
          updatedAt: startedAt,
        };
        const message: OrchestrationV2ConversationMessage = {
          createdBy: "agent",
          creationSource: "provider",
          id: MessageId.make("message:ingest-tool"),
          threadId,
          runId: null,
          nodeId: node.id,
          role: "assistant",
          text: "  partial  ",
          attachments: [],
          streaming: true,
          createdAt: startedAt,
          updatedAt: startedAt,
        };
        // Its notification source encodes to a legacy shape, so it cannot be stringified as decoded.
        const notice: OrchestrationV2ConversationMessage = {
          ...message,
          id: MessageId.make("message:ingest-notice"),
          notification: { source: { kind: "subagent" }, outcome: "completed", summary: "Done" },
        };
        const extraNode = { ...node, extra: "dropped" };
        const ingest = (event: ProviderEventIngestor.ProviderEventIngestInput["event"]) =>
          ingestor.ingestNormalized({
            providerSessionId: ProviderSessionId.make("provider-session:ingest-tool"),
            providerInstanceId: instanceId,
            threadId,
            event,
          });
        const stored = [
          ...(yield* ingest({ type: "node.updated", driver, node: extraNode })),
          ...(yield* ingest({ type: "turn_item.updated", driver, turnItem: item })),
          ...(yield* ingest({ type: "message.updated", driver, message })),
          ...(yield* ingest({ type: "message.updated", driver, message: notice })),
        ];
        assert.deepEqual(yield* ingest({ type: "node.updated", driver, node: extraNode }), []);
        assert.equal(stored.length, 4);
        const encode = Schema.encodeEffect(OrchestrationV2DomainEventJson);
        for (const { event, sequence } of stored) {
          const [row] = yield* sql<{
            readonly event_type: string;
            readonly occurred_at: string;
            readonly payload_json: string;
          }>`SELECT event_type, occurred_at, payload_json FROM orchestration_events WHERE sequence = ${sequence}`;
          const encoded = yield* encode(event);
          assert.deepEqual(row, {
            event_type: encoded.type,
            occurred_at: encoded.occurredAt,
            payload_json: JSON.stringify(encoded.payload),
          });
        }
        const replayed = yield* eventStore
          .read({ threadId, afterSequence: stored[0]!.sequence - 1 })
          .pipe(Stream.runCollect);
        assert.deepEqual(replayed, stored);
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

describe("ProviderEventIngestor zombie tool items", () => {
  it.effect(
    "terminalizes a committed bash item whose exec session died, on resume; at turn end a background tool is preserved",
    () =>
      Effect.gen(function* () {
        yield* createThread;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const zombieRunId = RunId.make("run:ingest-zombie");
        const deadRun: OrchestrationV2Run = {
          id: zombieRunId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          providerThreadId: null,
          userMessageId: MessageId.make("message:zombie-run"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "interrupted",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        };
        const zombieItem = (id: string, runId: RunId, turnId: ProviderTurnId | null) =>
          ({
            type: "command_execution",
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId: NodeId.make(`node:${id}`),
            providerThreadId: null,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 4,
            status: "running",
            title: null,
            toolSource: { key: "shell", name: "Shell", kind: "integration" },
            input: "git push origin main",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          }) satisfies OrchestrationV2TurnItem;
        const ingestItem = (item: OrchestrationV2TurnItem) =>
          ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId: instanceId,
            threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            event: { type: "turn_item.updated", driver, turnItem: item },
          });
        // Pre-existing zombie: committed running while its run was live,
        // then the run ends with no terminal item event (exec session died).
        yield* ingestItem(zombieItem("item:zombie-old", zombieRunId, null));
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId }),
              type: "run.updated",
              threadId,
              runId: zombieRunId,
              occurredAt: now,
              payload: deadRun,
            },
          ],
        });
        const resumedThread: OrchestrationV2ProviderThread = {
          id: providerThreadId,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        const onResume = yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: instanceId,
          threadId,
          event: { type: "provider_thread.updated", driver, providerThread: resumedThread },
        });
        const swept = onResume.flatMap((event) =>
          event.event.type === "turn-item.updated" &&
          event.event.payload.id === TurnItemId.make("item:zombie-old")
            ? [event.event.payload]
            : [],
        );
        assert.equal(swept.length, 1);
        assert.equal(swept[0]!.status, "interrupted");
        // Turn end: a committed running background tool is preserved, not
        // swept, because the provider session may keep running it after the
        // turn. If the session is actually dead, the resume sweep above is
        // what terminalizes it.
        const turnId = ProviderTurnId.make("provider-turn:zombie-end");
        yield* ingestItem(zombieItem("item:zombie-end", originRunId, turnId));
        const onTerminal = yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: instanceId,
          threadId,
          runId: originRunId,
          event: {
            type: "turn.terminal",
            driver,
            providerThreadId,
            providerTurnId: turnId,
            runOrdinal: 1,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          },
        });
        const sweptAtEnd = onTerminal.flatMap((event) =>
          event.event.type === "turn-item.updated" &&
          event.event.payload.id === TurnItemId.make("item:zombie-end")
            ? [event.event.payload]
            : [],
        );
        assert.equal(sweptAtEnd.length, 0);
      }).pipe(Effect.provide(layer)),
  );
});
