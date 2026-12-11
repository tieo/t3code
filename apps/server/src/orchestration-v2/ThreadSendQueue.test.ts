import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-send-queue" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const projectId = ProjectId.make("project:send-queue");

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

/** A thread whose first message is running, so later queue sends wait behind it. */
const busyThread = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(`thread:send-queue:${name}`);
    yield* createThread(threadId);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`first:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:first`),
      text: "first",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const initial = yield* orchestrator.getThreadProjection(threadId);
    const run = initial.runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:running`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    return threadId;
  });

const sendTo = (
  threadId: ThreadId,
  text: string,
  mode: "auto" | "queue" | "steer" | "restart",
  requestId = text,
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return yield* threads.sendToThread({
      projectId,
      commandId: CommandId.make(`send:${threadId}:${requestId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${requestId}`),
      text,
      attachments: [],
      mode,
      createdBy: "agent",
      creationSource: "mcp",
    });
  });

it.effect("a send behind three queued messages answers position 4 of 4", () =>
  Effect.gen(function* () {
    const threadId = yield* busyThread("fourth");
    const places: Array<readonly [number | null, number]> = [];
    for (const text of ["one", "two", "three", "four"]) {
      const sent = yield* sendTo(threadId, text, "queue");
      assert.equal(sent.delivery, "queued");
      places.push([sent.queuePosition, sent.queueLength]);
    }
    assert.deepEqual(places, [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a retry under the same request id answers the same message and place", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = yield* busyThread("retry");
    yield* sendTo(threadId, "one", "queue");
    const first = yield* sendTo(threadId, "two", "queue", "request-1");
    yield* sendTo(threadId, "three", "queue");
    const retry = yield* sendTo(threadId, "two", "queue", "request-1");

    assert.equal(retry.message.id, first.message.id);
    assert.equal(retry.run.id, first.run.id);
    assert.equal(retry.queuePosition, 2);
    assert.equal(retry.queueLength, 3);
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
      (run) => run.status === "queued",
    );
    assert.equal(queued.length, 3);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an auto send steers past a queued message and reports the waiting count", () =>
  Effect.gen(function* () {
    const threadId = yield* busyThread("steer");
    const queued = yield* sendTo(threadId, "later", "queue");
    const steered = yield* sendTo(threadId, "now", "auto");

    assert.equal(queued.delivery, "queued");
    assert.deepEqual([queued.queuePosition, queued.queueLength], [1, 1]);
    assert.equal(steered.delivery, "steered");
    assert.deepEqual([steered.queuePosition, steered.queueLength], [null, 1]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a send that starts the thread's turn answers no position", () =>
  Effect.gen(function* () {
    const idle = ThreadId.make("thread:send-queue:idle");
    yield* createThread(idle);
    const started = yield* sendTo(idle, "go", "auto");
    assert.equal(started.delivery, "started");
    assert.deepEqual([started.queuePosition, started.queueLength], [null, 0]);
  }).pipe(Effect.provide(layerTest)),
);
