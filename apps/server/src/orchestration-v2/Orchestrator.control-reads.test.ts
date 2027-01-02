import { queuedJobBatch, queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { T3JobId } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { withTurnStartLease } from "../workspace/workspaceLease.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { tendingObservation, ThreadTendingGuard } from "./ThreadTendingState.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { ATTENTION_TURN_CHANGED_MESSAGE } from "./threadAttention.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeTestLayerWith =
  (settings?: Parameters<typeof ServerSettings.layerTest>[0]) =>
  (
    wrapProjectionStore?: (
      store: ProjectionStore.ProjectionStoreV2Shape,
    ) => ProjectionStore.ProjectionStoreV2Shape,
    testAdapter = adapter,
    ...otherAdapters: ReadonlyArray<typeof adapter>
  ) =>
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "control-reads" },
        ProviderAdapterRegistry.layerFromAdapters([testAdapter, ...otherAdapters]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          ...(wrapProjectionStore ? { wrapProjectionStore } : {}),
          ...(settings ? { settings } : {}),
        },
      ),
    );
const makeTestLayer = makeTestLayerWith();
const layerTest = makeTestLayer();
const liveSessionAdapter: typeof adapter = {
  ...adapter,
  openSession: ({ providerSessionId, runtimePolicy }) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId,
          driver: adapter.driver,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: runtimePolicy.cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
        }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
    ),
};
const layerLiveSessionTest = makeTestLayer(undefined, liveSessionAdapter);

it.effect.each(
  (["provider.switch", "thread.model-selection.set"] as const).flatMap((type) =>
    [
      { active: true, selectionChange: "instance" },
      { active: false, selectionChange: "instance" },
      { active: true, selectionChange: "next-turn" },
      { active: true, selectionChange: "restart" },
    ].map((scenario) => ({ type, ...scenario })),
  ),
)("$type $selectionChange ($active)", ({ type, active, selectionChange }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:instance-switch");
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make("session:instance-switch");
    const providerThreadId = ProviderThreadId.make("provider-thread:instance-switch");
    const runId = RunId.make("run:instance-switch");
    const nodeId = NodeId.make("node:instance-switch");
    const attemptId = RunAttemptId.make("attempt:instance-switch");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-instance-switch"),
      threadId,
      projectId: ProjectId.make("project:instance-switch"),
      title: "Instance switch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("instance-switch:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("instance-switch:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: adapter.driver,
          nativeId: "native:instance-switch",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    if (active) {
      yield* projections.apply({
        id: EventId.make("instance-switch:run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:instance-switch"),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("instance-switch:turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:instance-switch"),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver: adapter.driver, nativeId: "native:turn", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
    }
    const before = yield* projections.getThreadProjection(threadId);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const commandId = CommandId.make("switch-instance");
    const target = {
      instanceId:
        selectionChange === "instance" ? ProviderInstanceId.make("codex-other") : instanceId,
      model: selectionChange === "instance" ? modelSelection.model : "gpt-6",
    };
    const outcome = yield* orchestrator
      .dispatch({
        type,
        commandId,
        threadId,
        modelSelection: target,
      })
      .pipe(Effect.result);
    const after = yield* projections.getThreadProjection(threadId);
    if (active && selectionChange !== "next-turn") {
      assert.ok(Result.isSuccess(outcome));
      assert.deepEqual(
        after.thread.modelSelection,
        before.thread.modelSelection,
        "a deferred switch must keep the active selection until the turn ends",
      );
      assert.equal(after.thread.providerInstanceId, before.thread.providerInstanceId);
      assert.deepEqual(after.thread.pendingModelSelection, target);
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.providerTurns, before.providerTurns);
      assert.deepEqual(
        yield* outbox.listByCommandId(commandId),
        [],
        "a deferred switch must not release the provider session while active",
      );
      assert.isAbove(yield* orchestrator.getThreadEventSequence(threadId), sequence);
    } else {
      assert.ok(Result.isSuccess(outcome));
      assert.deepEqual(after.thread.modelSelection, target);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.isUndefined(after.thread.pendingModelSelection);
      assert.deepEqual(after.runs, before.runs);
      assert.deepEqual(after.providerTurns, before.providerTurns);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "instance-switch" },
          ProviderAdapterRegistry.layerFromAdapters([
            {
              ...adapter,
              planSelectionTransition: () =>
                Effect.succeed(
                  selectionChange === "restart"
                    ? { type: "restart_session" as const }
                    : { type: "apply_on_next_turn" as const },
                ),
            },
            { ...adapter, instanceId: ProviderInstanceId.make("codex-other") },
          ]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
  ),
);

it.effect.each([
  { owner: "t3", sameInstance: true },
  { owner: "t3", sameInstance: false },
  { owner: "external", sameInstance: false },
] as const)(
  "a provider.switch with an expected selection requires an idle thread ($owner, same instance: $sameInstance)",
  ({ owner, sameInstance }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const create = (threadId: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("project:expected-switch"),
          title: "Expected switch",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      const target = {
        instanceId: sameInstance ? instanceId : ProviderInstanceId.make("codex-other"),
        model: "gpt-6",
      };
      const switchTo = (
        threadId: ThreadId,
        id: string,
        expected: typeof modelSelection,
        external = owner === "external",
      ) =>
        orchestrator
          .dispatch({
            type: "provider.switch",
            commandId: CommandId.make(id),
            threadId,
            modelSelection: target,
            expectedModelSelection: expected,
            ...(external ? { externalRecovery: true as const } : {}),
          })
          .pipe(Effect.result);

      // The user picked another model after the switch was planned.
      const picked = ThreadId.make("thread:expected-switch:picked");
      yield* create(picked);
      const stale = yield* switchTo(picked, "expected-switch:stale", {
        instanceId,
        model: "gpt-older",
      });
      assert.ok(Result.isFailure(stale));
      assert.deepEqual(
        (yield* projections.getThreadProjection(picked)).thread.modelSelection,
        modelSelection,
      );
      const wrongOwner = yield* switchTo(
        picked,
        "expected-switch:wrong-owner",
        modelSelection,
        owner !== "external",
      );
      assert.ok(Result.isFailure(wrongOwner));
      const current = yield* switchTo(picked, "expected-switch:current", modelSelection);
      assert.ok(Result.isSuccess(current));
      assert.deepEqual(
        (yield* projections.getThreadProjection(picked)).thread.modelSelection,
        target,
      );

      // A run started since: the switch must not wait as a pending selection for later turns.
      const busy = ThreadId.make("thread:expected-switch:busy");
      yield* create(busy);
      yield* projections.apply({
        id: EventId.make("expected-switch:run"),
        type: "run.created",
        threadId: busy,
        occurredAt: now,
        payload: {
          id: RunId.make("run:expected-switch"),
          threadId: busy,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: ProviderThreadId.make("provider-thread:expected-switch"),
          userMessageId: MessageId.make("message:expected-switch"),
          rootNodeId: NodeId.make("node:expected-switch"),
          activeAttemptId: RunAttemptId.make("attempt:expected-switch"),
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const deferred = yield* switchTo(busy, "expected-switch:busy", modelSelection);
      assert.ok(Result.isFailure(deferred));
      const after = (yield* projections.getThreadProjection(busy)).thread;
      assert.deepEqual(after.modelSelection, modelSelection);
      assert.isUndefined(after.pendingModelSelection);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "expected-switch" },
            ProviderAdapterRegistry.layerFromAdapters([
              adapter,
              { ...adapter, instanceId: ProviderInstanceId.make("codex-other") },
            ]),
            {
              databaseLayer: layerDatabase,
              runEffectWorker: false,
              settings: { providerRecoveryOwner: owner },
            },
          ),
        ),
      ),
    ),
);

it.effect(
  "records approval feedback and targets only its runtime request without dispatching a parent turn",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:approval-feedback");
      const sessionId = ProviderSessionId.make("session:approval-feedback");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-approval-feedback"),
        threadId,
        projectId: ProjectId.make("project:approval-feedback"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* projections.apply({
        id: EventId.make("session:approval-feedback"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      for (const name of ["child", "other"]) {
        yield* projections.apply({
          id: EventId.make(`request:${name}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(name),
            nodeId: NodeId.make(`node:${name}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: sessionId,
              supportsFeedback: name === "child",
            },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      yield* projections.apply({
        id: EventId.make("item:project-approval"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:project-approval"),
          threadId,
          runId: null,
          nodeId: NodeId.make("node:child"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          status: "waiting",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "approval_request",
          requestId: RuntimeRequestId.make("child"),
          requestKind: "mcp-elicitation",
          options: [
            { decision: "acceptAlways", label: "Always allow in this project", scope: "project" },
          ],
        },
      });
      const commandId = CommandId.make("respond:approval-feedback");
      const feedback = "Run it in a safer manner.";
      for (const [index, invalid] of [
        { requestId: RuntimeRequestId.make("other"), decision: "decline" as const, feedback },
        { requestId: RuntimeRequestId.make("child"), decision: "accept" as const, feedback },
        { requestId: RuntimeRequestId.make("child"), decision: "decline" as const, feedback: "  " },
      ].entries()) {
        const rejectedId = CommandId.make(`invalid-feedback:${index}`);
        const rejected = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: rejectedId,
            threadId,
            ...invalid,
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(rejected));
        assert.deepEqual(yield* outbox.listByCommandId(rejectedId), []);
      }
      const unauthorized = CommandId.make("respond:remember-without-settings-scope");
      const rememberResult = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: unauthorized,
          threadId,
          requestId: RuntimeRequestId.make("child"),
          decision: "acceptAlways",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(rememberResult));
      assert.deepEqual(yield* outbox.listByCommandId(unauthorized), []);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId: RuntimeRequestId.make("child"),
        decision: "decline",
        feedback,
      });
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === "child")?.feedback,
        feedback,
      );
      assert.equal(
        projection.runtimeRequests.find((request) => request.id === "other")?.status,
        "pending",
      );
      assert.equal(projection.messages.at(-1)?.text, feedback);
      const feedbackMessageId = MessageId.make("approval-feedback:child");
      assert.ok(
        projection.visibleTurnItems.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.messageId === feedbackMessageId &&
            item.text === feedback,
        ),
      );
      const history = yield* projections.getTimelinePage(threadId, { limit: 20, view: "messages" });
      assert.ok(
        history.items.some(
          ({ item }) =>
            item.type === "user_message" &&
            item.messageId === feedbackMessageId &&
            item.text === feedback,
        ),
      );
      assert.equal(projection.runs.length, 0);
      assert.deepEqual(
        (yield* outbox.listByCommandId(commandId)).map((effect) => effect.request),
        [
          {
            type: "runtime-request.respond",
            providerSessionId: sessionId,
            requestId: RuntimeRequestId.make("child"),
            decision: "decline",
            feedback,
          },
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a change to a thread's tool overrides waits for its work and replaces its session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:tool-overrides");
    const sessionId = ProviderSessionId.make("session:tool-overrides");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-tool-overrides"),
      threadId,
      projectId: ProjectId.make("project:tool-overrides"),
      title: "Tools",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("session:tool-overrides"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const request = (status: "pending" | "resolved") =>
      projections.apply({
        id: EventId.make(`request:tool-overrides:${status}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("tool-overrides"),
          nodeId: NodeId.make("node:tool-overrides"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status,
          responseCapability: {
            type: "live",
            providerSessionId: sessionId,
            supportsFeedback: false,
          },
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
        },
      });
    const setOverrides = (commandId: CommandId) =>
      orchestrator.dispatch({
        type: "thread.tool-overrides.set",
        commandId,
        threadId,
        toolOverrides: { mcpServers: { github: true } },
      });

    yield* request("pending");
    const busy = CommandId.make("tool-overrides:busy");
    assert.isTrue(Result.isFailure(yield* setOverrides(busy).pipe(Effect.result)));
    assert.deepEqual(yield* outbox.listByCommandId(busy), []);

    yield* request("resolved");
    const changed = CommandId.make("tool-overrides:changed");
    yield* setOverrides(changed);
    assert.deepEqual((yield* projections.getThreadProjection(threadId)).thread.toolOverrides, {
      mcpServers: { github: true },
    });
    assert.deepEqual(
      (yield* outbox.listByCommandId(changed)).map((effect) => effect.request),
      [{ type: "provider-session.detach", providerSessionId: sessionId, detail: "Tools changed." }],
    );
    // The same switches again leave the session alone.
    const unchanged = CommandId.make("tool-overrides:unchanged");
    yield* setOverrides(unchanged);
    assert.deepEqual(yield* outbox.listByCommandId(unchanged), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("marks a never-visited thread's first completion unread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:completion-watermark");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-completion-watermark"),
      threadId,
      projectId: ProjectId.make("project:completion-watermark"),
      title: "Background task",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    assert.isNull((yield* projections.getThreadShell(threadId))?.lastVisitedAt);
    const dispatch = (id: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text: "Run in the background",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* TestClock.adjust("1 second");
    const dispatchedAt = yield* DateTime.now;
    yield* dispatch("first-completion-watermark");
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt-completion-watermark"),
      threadId,
      runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
    });
    // The run ends in the dispatch's millisecond and must still be unread.
    const ended = yield* projections.getThreadShell(threadId);
    assert.ok(ended?.lastVisitedAt && ended.latestRunCompletedAt);
    assert.equal(
      DateTime.toEpochMillis(ended.lastVisitedAt),
      DateTime.toEpochMillis(dispatchedAt) - 1,
    );
    assert.isAbove(
      DateTime.toEpochMillis(ended.latestRunCompletedAt),
      DateTime.toEpochMillis(ended.lastVisitedAt),
    );

    yield* TestClock.adjust("1 second");
    yield* dispatch("second-completion-watermark");
    assert.deepEqual(
      (yield* projections.getThreadShell(threadId))?.lastVisitedAt,
      ended.lastVisitedAt,
    );
  }).pipe(Effect.provide(layerTest)),
);

const completeAndSnoozeThread = Effect.fn("test.completeAndSnoozeThread")(function* (
  name: string,
  snoozeMinutes: number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${name}`),
    threadId,
    projectId: ProjectId.make(`project:${name}`),
    title: "Snoozed completion",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`dispatch-${name}`),
    threadId,
    messageId: MessageId.make(`dispatch-${name}`),
    text: "Run in the background",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "agent",
    creationSource: "mcp",
  });
  yield* orchestrator.dispatch({
    type: "run.interrupt",
    commandId: CommandId.make(`interrupt-${name}`),
    threadId,
    runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
  });
  const completedAt = (yield* projections.getThreadProjection(threadId)).runs.at(-1)?.completedAt;
  assert.ok(completedAt);
  yield* TestClock.adjust("1 second");
  const snoozedUntil = DateTime.add(yield* DateTime.now, { minutes: snoozeMinutes });
  yield* orchestrator.dispatch({
    type: "thread.snooze",
    commandId: CommandId.make(`snooze-${name}`),
    threadId,
    snoozedUntil: DateTime.formatIso(snoozedUntil),
    snoozeReason: "test: snooze",
  });
  return { threadId, completedAt, snoozedUntil };
});

it.effect("mark unread leaves a future snooze untouched", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId, completedAt } = yield* completeAndSnoozeThread(
      "mark-unread-future-snooze",
      60,
    );
    yield* TestClock.adjust("1 minute");
    yield* orchestrator.dispatch({
      type: "thread.visit",
      commandId: CommandId.make("visit-snoozed"),
      threadId,
      visitedAt: DateTime.formatIso(yield* DateTime.now),
    });
    const visited = yield* projections.getThread(threadId);
    assert.isNotNull(visited.snoozedUntil);

    yield* orchestrator.dispatch({
      type: "thread.mark-unread",
      commandId: CommandId.make("mark-unread-future-snooze"),
      threadId,
    });
    assert.deepEqual(yield* projections.getThread(threadId), {
      ...visited,
      lastVisitedAt: DateTime.subtract(completedAt, { milliseconds: 1 }),
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a snooze made with early wake off drops that flag when it ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId } = yield* completeAndSnoozeThread("snooze-wake-flag", 60);
    assert.isFalse((yield* projections.getThread(threadId)).snoozeWakesOnRequest);

    yield* orchestrator.dispatch({
      type: "thread.unsnooze",
      commandId: CommandId.make("unsnooze-wake-flag"),
      threadId,
      reason: "user",
    });
    assert.isUndefined((yield* projections.getThread(threadId)).snoozeWakesOnRequest);
    assert.isNull((yield* projections.getThread(threadId)).snoozeReason);
  }).pipe(Effect.provide(makeTestLayerWith({ snoozeWakeOnRequest: false })())),
);

it.effect("clearing a snooze via mark-unread expiry or settle also clears snoozeReason", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const expired = yield* completeAndSnoozeThread("clear-reason-expiry", 1);
    yield* TestClock.adjust("2 minutes");
    yield* orchestrator.dispatch({
      type: "thread.mark-unread",
      commandId: CommandId.make("clear-reason-mark-unread"),
      threadId: expired.threadId,
    });
    const afterExpiry = yield* projections.getThread(expired.threadId);
    assert.isNull(afterExpiry.snoozedUntil);
    assert.isNull(afterExpiry.snoozeReason);

    const settled = yield* completeAndSnoozeThread("clear-reason-settle", 60);
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("clear-reason-settle-cmd"),
      threadId: settled.threadId,
    });
    const afterSettle = yield* projections.getThread(settled.threadId);
    assert.isNull(afterSettle.snoozedUntil);
    assert.isNull(afterSettle.snoozeReason);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "dispatches metadata, queue resume and request controls without hydrating unrelated history",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:control-dispatch");
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-control"),
        threadId,
        projectId: ProjectId.make("project:control-dispatch"),
        title: "Before",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      for (const enabled of [false, true]) {
        yield* orchestrator.dispatch({
          type: "thread.auto-settle.set",
          commandId: CommandId.make(`auto-settle-${enabled}`),
          threadId,
          enabled,
        });
        const updated = yield* projections.getThreadProjection(threadId);
        assert.equal(updated.thread.autoSettleDisabledAt == null, enabled);
        const shell = yield* projections.getThreadShell(threadId);
        assert.ok(shell);
        assert.equal(shell.autoSettleDisabledAt == null, enabled);
      }
      for (const [step, compactWindowTokens, expected] of [
        ["set", 196_000, 196_000],
        ["keep", undefined, 196_000],
        ["clear", null, null],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`compact-window-${step}`),
          threadId,
          ...(compactWindowTokens === undefined ? { title: "Before" } : { compactWindowTokens }),
        });
        assert.equal(
          (yield* projections.getThread(threadId)).compactWindowTokens ?? null,
          expected,
          step,
        );
      }
      yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete', ${threadId}, NULL, NULL, 'assistant', 0, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      assert.equal((yield* Effect.exit(projections.getThreadProjection(threadId)))._tag, "Failure");
      yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'user' WHERE message_id = 'obsolete'`;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-empty-queue"),
        threadId,
      });
      yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'assistant' WHERE message_id = 'obsolete'`;
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename-control"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("mode-control"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("model-control"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
      const sessionId = ProviderSessionId.make("session:control-dispatch");
      yield* projections.apply({
        id: EventId.make("attach-control"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: "gpt-6",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      for (const mode of ["live", "message"] as const) {
        const requestId = RuntimeRequestId.make(`request:${mode}`);
        yield* projections.apply({
          id: EventId.make(`request:${mode}`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: NodeId.make(`node:${mode}`),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability:
              mode === "live"
                ? { type: "live", providerSessionId: sessionId }
                : { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
        const nodeId = NodeId.make(`node:${mode}`);
        yield* projections.apply({
          id: EventId.make(`node:${mode}`),
          type: "node.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`item:${mode}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:${mode}`),
            threadId,
            runId: null,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: mode === "live" ? 1 : 2,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId,
            // "invalid" keeps the value checks below from failing on the key instead.
            questions: ["text", "list", "codex", "invalid"].map((id) => ({
              id,
              header: id,
              question: id,
              options: [],
            })),
          },
        });
        const answers = { text: "Blue", list: ["Red"], codex: { answers: ["Green"] } };
        const normalizedAnswers = { ...answers, codex: ["Green"] };
        if (mode === "live") {
          const pending = yield* projections.getRuntimeResponseContext(threadId, requestId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          for (const [index, value] of [
            null,
            42,
            { choice: "Blue" },
            ["Blue", 42],
            { answers: [42] },
          ].entries()) {
            const commandId = CommandId.make(`invalid-answer:${index}`);
            const result = yield* orchestrator
              .dispatch({
                type: "runtime-request.respond",
                commandId,
                threadId,
                requestId,
                answers: { ...answers, invalid: value },
              })
              .pipe(Effect.result);
            assert.isTrue(Result.isFailure(result));
            assert.deepEqual(
              yield* projections.getRuntimeResponseContext(threadId, requestId),
              pending,
            );
            assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
            assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          }
        }
        if (mode === "live") {
          // Seed an existing snooze to exercise the answer's wake path.
          const thread = yield* projections.getThread(threadId);
          yield* projections.apply({
            id: EventId.make("snooze-live-control"),
            type: "thread.snoozed",
            threadId,
            occurredAt: now,
            payload: {
              ...thread,
              snoozedUntil: DateTime.makeUnsafe("2099-07-25T09:00:00.000Z"),
              snoozedAt: now,
              snoozeReason: "test: snooze",
            },
          });
        }
        yield* orchestrator.dispatch(
          mode === "live"
            ? {
                type: "runtime-request.respond",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
                answers,
              }
            : {
                type: "thread.user-input.dismiss",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
              },
        );
        assert.equal(
          (yield* projections.getRuntimeRequest(threadId, requestId))?.status,
          "resolved",
        );
        const response = yield* projections.getRuntimeResponseContext(threadId, requestId);
        assert.equal(response.node?.status, mode === "live" ? "completed" : "cancelled");
        assert.equal(response.item?.status, mode === "live" ? "completed" : "cancelled");
        if (mode === "live") {
          assert.isNull((yield* projections.getThread(threadId)).snoozedUntil);
          assert.isNull((yield* projections.getThread(threadId)).snoozedAt);
          assert.deepEqual(response.request?.answers, normalizedAnswers);
          assert.equal(response.item?.type, "user_input_request");
          if (response.item?.type === "user_input_request") {
            assert.deepEqual(response.item.questionAnswer?.answers, normalizedAnswers);
          }
          const effects = yield* outbox.listByCommandId(CommandId.make(`respond:${mode}`));
          assert.deepEqual(
            effects.map((effect) => effect.request),
            [
              {
                type: "runtime-request.respond",
                providerSessionId: sessionId,
                requestId,
                answers: normalizedAnswers,
              },
            ],
          );
        }
      }
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("workspace-control"),
        threadId,
        worktreePath: "/new-repo",
      });
      const thread = yield* projections.getThread(threadId);
      assert.equal(thread.title, "After");
      assert.equal(thread.modelSelection.model, "gpt-6");
      assert.equal(thread.runtimeMode, "approval-required");
      assert.deepEqual(
        (yield* projections.getThreadProviderContext(threadId)).providerSessions,
        [],
      );
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          type, status, ordinal, updated_at, payload_json)
        VALUES ('obsolete-output', ${threadId}, NULL, NULL, NULL, NULL,
          'command_execution', 'completed', 900, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_plans
        (plan_id, thread_id, run_id, node_id, kind, status, payload_json)
        VALUES ('obsolete-plan', ${threadId}, NULL, 'old-node', 'proposed', 'completed', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_handoffs
        (context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy, status, updated_at, payload_json)
        VALUES ('obsolete-handoff', ${threadId}, 'old-run', 'old-provider-thread', 'full_thread_summary', 'ready', ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      for (const status of [
        "resolved_native",
        "resolved_portable",
        "failed",
        "consumed",
        "superseded",
      ]) {
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
          (context_transfer_id, source_thread_id, target_thread_id, target_run_id,
            type, status, updated_at, payload_json)
          VALUES (${`obsolete-transfer:${status}`}, 'old-source', ${threadId}, NULL,
            'merge_back', ${status}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      }
      assert.equal(
        (yield* Effect.exit(projections.getThreadRecords(threadId, ["contextTransfers"])))._tag,
        "Failure",
      );
      // A delegated task that ended and handed its result over.
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
          child_thread_id, origin, status, updated_at, payload_json, completion_delivery_state)
        VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'codex', 'obsolete-task-thread',
          'old-child', 'app_owned', 'completed', ${DateTime.formatIso(now)}, '{"obsolete":true}',
          'delivered')`;
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
        VALUES ('obsolete-task', ${threadId}, 'old-run', 'old-node', 'subagent', 'completed',
          '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('obsolete-task-thread', 'old-child', 'codex', 'idle', ${DateTime.formatIso(now)},
          '{"obsolete":true}')`;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-with-old-history"),
        threadId,
        messageId: MessageId.make("fresh-input"),
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      const fresh = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["user_message"],
      });
      assert.isAbove(fresh.turnItems.at(-1)!.ordinal, 900);
      // Archive and deletion read transfer history to find side chats.
      yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
        WHERE target_thread_id = ${threadId}`;
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-with-old-history"),
        threadId,
      });
      // Deletion still reads the thread's tasks.
      yield* sql`DELETE FROM orchestration_v2_projection_subagents
        WHERE subagent_id = 'obsolete-task'`;
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-with-old-history"),
        threadId,
      });
      assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("implements a proposed plan that the command projection leaves out", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:implement-plan");
    const planId = PlanId.make("plan:implement-plan");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-implement-plan"),
      threadId,
      projectId: ProjectId.make("project:implement-plan"),
      title: "Plan",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "plan",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("plan:implement-plan"),
      type: "plan.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: planId,
        threadId,
        runId: null,
        nodeId: NodeId.make("node:implement-plan"),
        kind: "proposed_plan",
        status: "active",
        markdown: "# Plan\n\n1. Do the thing.",
      },
    });

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("implement-plan"),
      threadId,
      messageId: MessageId.make("implement-plan-input"),
      text: "Implement the plan.",
      attachments: [],
      sourcePlanRef: { threadId, planId },
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });

    assert.equal((yield* projections.getPlan(threadId, planId))?.status, "completed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settles only the stopped run's background work, once", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:settle-binding");
    const providerThreadId = ProviderThreadId.make("provider-thread:settle-binding");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-settle-binding"),
      threadId,
      projectId: ProjectId.make("project:settle-binding"),
      title: "Settle binding",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("settle-binding:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    const commandItem = (ordinal: number) => TurnItemId.make(`turn-item:settle-binding:${ordinal}`);
    for (const ordinal of [1, 2]) {
      const runId = RunId.make(`run:settle-binding:${ordinal}`);
      const attemptId = RunAttemptId.make(`attempt:settle-binding:${ordinal}`);
      const nodeId = NodeId.make(`node:settle-binding:${ordinal}`);
      const providerTurnId = ProviderTurnId.make(`provider-turn:settle-binding:${ordinal}`);
      yield* projections.apply({
        id: EventId.make(`settle-binding:run:${ordinal}`),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make(`message:settle-binding:${ordinal}`),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:attempt:${ordinal}`),
        type: "run-attempt.created",
        threadId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:turn:${ordinal}`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`settle-binding:item:${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: commandItem(ordinal),
          threadId,
          runId,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal * 10,
          status: "running",
          title: `Background command ${ordinal}`,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: `sleep ${ordinal}`,
        },
      });
    }
    const itemStatuses = Effect.map(projections.getThreadProjection(threadId), (projection) =>
      projection.turnItems
        .flatMap((item) => (item.type === "command_execution" ? [`${item.id}:${item.status}`] : []))
        .toSorted(),
    );
    const settle = {
      type: "thread.background-work.settle",
      commandId: CommandId.make("stop-run-1:background-work-settled"),
      threadId,
      providerThreadId,
      providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
    } as const;
    yield* orchestrator.dispatch(settle);
    assert.deepEqual(yield* itemStatuses, [
      `${commandItem(1)}:interrupted`,
      `${commandItem(2)}:running`,
    ]);

    const emptySettle = {
      ...settle,
      commandId: CommandId.make("stop-run-1-again:background-work-settled"),
    };
    const first = yield* orchestrator.dispatch(emptySettle);
    assert.lengthOf(first.storedEvents, 0);
    yield* projections.apply({
      id: EventId.make("settle-binding:item:late"),
      type: "turn-item.updated",
      threadId,
      runId: RunId.make("run:settle-binding:1"),
      occurredAt: now,
      payload: {
        id: commandItem(3),
        threadId,
        runId: RunId.make("run:settle-binding:1"),
        nodeId: NodeId.make("node:settle-binding:1"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 30,
        status: "running",
        title: "Late background command",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "command_execution",
        input: "sleep 3",
      },
    });
    const replayed = yield* orchestrator.dispatch(emptySettle);
    assert.lengthOf(replayed.storedEvents, 0);
    assert.deepEqual(yield* itemStatuses, [
      `${commandItem(1)}:interrupted`,
      `${commandItem(2)}:running`,
      `${commandItem(3)}:running`,
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop ends a stuck native subagent that shares the parent's live session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const threadId = ThreadId.make("thread:stuck-native");
    const childThreadId = ThreadId.make("thread:stuck-native-child");
    const sessionId = ProviderSessionId.make("session:stuck-native");
    const providerThreadId = ProviderThreadId.make("provider-thread:stuck-native");
    const childProviderThreadId = ProviderThreadId.make("provider-thread:stuck-native-child");
    const providerTurnId = ProviderTurnId.make("provider-turn:stuck-native");
    const runId = RunId.make("run:stuck-native");
    const attemptId = RunAttemptId.make("attempt:stuck-native");
    const nodeId = NodeId.make("node:stuck-native");
    const subagentId = NodeId.make("node:stuck-native-subagent");
    const now = yield* DateTime.now;
    const providerInstanceId = instanceId;
    const { driver } = adapter;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-stuck-native"),
      threadId,
      projectId: ProjectId.make("project:stuck-native"),
      title: "Stuck native subagent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* providerSessions.open({
      threadId,
      providerSessionId: sessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
    const base = { threadId, occurredAt: now };
    for (const [id, appThreadId] of [
      [providerThreadId, threadId],
      [childProviderThreadId, childThreadId],
    ] as const) {
      yield* projections.apply({
        ...base,
        id: EventId.make(`stuck-native:${id}`),
        type: "provider-thread.updated",
        payload: {
          id,
          driver,
          providerInstanceId,
          providerSessionId: sessionId,
          appThreadId,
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
        },
      });
    }
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:run"),
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make("message:stuck-native"),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:attempt"),
      type: "run-attempt.created",
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:turn"),
      type: "provider-turn.updated",
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    const subagent = {
      threadId,
      runId,
      origin: "provider_native",
      driver,
      providerInstanceId,
      providerThreadId: childProviderThreadId,
      childThreadId,
      prompt: "",
      title: "worker",
      model: null,
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:subagent"),
      type: "subagent.updated",
      payload: {
        ...subagent,
        id: subagentId,
        parentNodeId: nodeId,
        createdBy: "agent",
        nativeTaskRef: null,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make("stuck-native:item"),
      type: "turn-item.updated",
      runId,
      payload: {
        ...subagent,
        id: TurnItemId.make("turn-item:stuck-native"),
        type: "subagent",
        subagentId,
        nodeId: subagentId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 10,
      },
    });
    yield* orchestrator.dispatch({
      type: "thread.background-work.settle",
      commandId: CommandId.make("stop-stuck-native"),
      threadId,
      providerThreadId,
      providerTurnId,
    });
    const { turnItems } = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      turnItems.flatMap((item) => (item.type === "subagent" ? [item.status] : [])),
      ["interrupted"],
    );
  }).pipe(Effect.provide(layerLiveSessionTest)),
);

it.effect("wakes the parent once when its delegated task asks a question", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const parentThreadId = ThreadId.make("thread:question-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:question-parent"),
      text: "Delegate the research",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      compactWindowTokens: 150_000,
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    assert.equal((yield* projections.getThread(task.childThreadId!)).compactWindowTokens, 150_000);
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const requestEvent = (
      eventId: string,
      requestId: string,
      responseCapability: "live" | "message" = "message",
      kind: "user_input" | "command" = "user_input",
      run = childRun,
    ) =>
      ({
        id: EventId.make(eventId),
        type: "runtime-request.updated",
        threadId: task.childThreadId!,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(requestId),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability:
            responseCapability === "live"
              ? { type: "live", providerSessionId: ProviderSessionId.make("session:question") }
              : { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      }) satisfies OrchestrationV2DomainEvent;
    const question = requestEvent("event:question", "request:question", "live");
    const asyncQuestion = requestEvent("event:async-question", "request:async-question");
    const answered = requestEvent("event:answered", "request:answered", "live");
    const approval = requestEvent("event:approval", "request:approval", "message", "command");
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: [
        question,
        asyncQuestion,
        answered,
        approval,
        {
          id: EventId.make("event:decision-card"),
          type: "turn-item.updated",
          threadId: task.childThreadId!,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:decision-card"),
            threadId: task.childThreadId!,
            runId: childRun.id,
            nodeId: asyncQuestion.payload.nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId: asyncQuestion.payload.id,
            responseMode: "message",
            questions: [
              {
                id: "1",
                header: "Sample",
                question: "How many names?",
                options: [],
                decision: { context: "The chart needs a sample size." },
              },
            ],
          },
        },
      ],
    });

    yield* reactor.handle(question);
    assert.isFalse(
      (yield* projections.getThreadProjection(parentThreadId)).messages.some(
        (message) => message.notification !== undefined,
      ),
    );
    yield* reactor.handle(asyncQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      1,
    );
    yield* reactor.handle(asyncQuestion);
    yield* reactor.handle(answered);
    yield* eventSink.write({
      events: [
        {
          ...answered,
          id: EventId.make("event:answered-resolved"),
          payload: { ...answered.payload, status: "resolved", resolvedAt: now },
        },
      ],
    });
    yield* reactor.handle(answered);
    yield* reactor.handle(approval);

    const wakes = (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
      (message) => message.notification !== undefined,
    );
    assert.include(wakes[0]?.text, "asked a question and is still working");
    assert.include(wakes[0]?.text, "Only the user can answer");
    assert.notInclude(wakes[0]?.text, "action respond");
    assert.deepEqual(
      wakes.map((message) => message.notification),
      [
        {
          source: {
            kind: "delegated_task",
            taskIds: [task.id],
            childThreadId: task.childThreadId!,
          },
          outcome: "updated",
          summary: 'Delegated task "Research the sources" has a question',
        },
      ],
    );

    const wakeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
      (run) => run.userMessageId === wakes[0]!.id,
    )!;
    assert.equal(wakeRun.status, "queued");
    const resolved = {
      ...asyncQuestion,
      id: EventId.make("event:question-resolved"),
      payload: { ...asyncQuestion.payload, status: "resolved" as const, resolvedAt: now },
    };
    yield* eventSink.write({ events: [resolved] });
    yield* reactor.handle(resolved);
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === wakeRun.id,
      )?.status,
      "cancelled",
    );
    const parentCompleted = {
      id: EventId.make("event:question-parent-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...parentRun, status: "completed", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    for (const status of [
      "preparing",
      "starting",
      "running",
      "queued",
      "cancelled",
      "rolled_back",
      "interrupted",
    ] as const) {
      yield* reactor.handle({ ...parentCompleted, payload: { ...parentRun, status } });
    }
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.length,
      2,
    );
    yield* eventSink.write({ events: [parentCompleted] });
    for (const state of ["disposed", "pending"] as const) {
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:question-task-${state}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              ...task,
              // The child's question can reach the store before the task leaves idle.
              status: "idle",
              completionDelivery: { state, observedByRunId: null },
            },
          },
        ],
      });
      yield* reactor.handle(parentCompleted);
      if (state === "disposed") {
        assert.equal(
          (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.length,
          2,
        );
      }
    }
    yield* reactor.handle(parentCompleted);
    const caughtUp = (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
      (message) => message.notification !== undefined,
    );
    assert.equal(caughtUp.length, 2);
    assert.equal(
      caughtUp.filter((message) => message.text.includes(`requestId ${question.payload.id}.`))
        .length,
      1,
    );
    assert.include(caughtUp[1]?.text, "is blocked on a question");
    assert.isFalse(
      caughtUp.some((message) => message.text.includes(`requestId ${answered.payload.id}.`)),
    );
    yield* reactor.handle(question);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      2,
    );
    const terminalQuestion = requestEvent(
      "event:terminal-question",
      "request:terminal-question",
      "live",
    );
    yield* eventSink.write({ events: [terminalQuestion] });
    yield* reactor.handle(terminalQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      3,
    );
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:question-parent-running-again"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: { ...parentRun, status: "running", completedAt: null },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "delegated_task.wake-policy",
      commandId: CommandId.make("terminal-question-wait-ended"),
      parentThreadId,
      taskId: task.id,
      completionWake: "always",
    });
    const upgradedQuestion = requestEvent(
      "event:upgraded-question",
      "request:upgraded-question",
      "live",
    );
    yield* eventSink.write({ events: [upgradedQuestion] });
    yield* reactor.handle(upgradedQuestion);
    assert.equal(
      (yield* projections.getThreadProjection(parentThreadId)).messages.filter(
        (message) => message.notification !== undefined,
      ).length,
      4,
    );
    const waitDelivered = requestEvent("event:wait-delivered", "request:wait-delivered", "live");
    const waitDeliveredParentCompleted = {
      ...parentCompleted,
      id: EventId.make("event:wait-delivered-parent-completed"),
    };
    yield* eventSink.write({ events: [waitDelivered, waitDeliveredParentCompleted] });
    yield* reactor.handle(waitDeliveredParentCompleted);
    assert.isFalse(
      (yield* projections.getThreadProjection(parentThreadId)).messages.some((message) =>
        message.text.includes(`requestId ${waitDelivered.payload.id}.`),
      ),
    );
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:question-followup"),
      events: [
        {
          id: EventId.make("event:question-child-completed"),
          type: "run.updated",
          threadId: task.childThreadId!,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        },
        {
          id: EventId.make("event:question-task-completed"),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "Sources researched.",
            completedAt: now,
          },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("question-followup"),
      threadId: task.childThreadId!,
      messageId: MessageId.make("message:question-followup"),
      text: "Check the sources again",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const followup = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:question-followup",
    )!;
    assert.isDefined(followup.delegatedTaskId);
    assert.notEqual(followup.delegatedTaskId, task.id);
    const followupQuestion = requestEvent(
      "event:followup-question",
      "request:followup-question",
      "live",
      "user_input",
      followup,
    );
    yield* eventSink.write({ events: [followupQuestion] });
    yield* reactor.handle(followupQuestion);
    const followupWake = (yield* projections.getThreadRecords(parentThreadId, [
      "messages",
    ])).messages.find((message) =>
      message.text.includes(`requestId ${followupQuestion.payload.id}`),
    )!;
    assert.deepEqual(followupWake.notification?.source, {
      kind: "delegated_task",
      taskIds: [followup.delegatedTaskId],
      childThreadId: task.childThreadId!,
    });
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("an interrupted task dismisses only its own question, without reading old records", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:interrupted-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-interrupted-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:interrupted"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-interrupted-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:interrupted-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-interrupted-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const { subagents } = yield* projections.getThreadRecords(parentThreadId, ["subagents"]);
    const threadId = subagents[0]!.childThreadId!;
    const child = yield* projections.getThreadRecords(threadId, ["runs", "nodes"]);
    const run = child.runs[0]!;
    const rootNode = child.nodes.find((node) => node.id === run.rootNodeId)!;
    const earlierRunId = RunId.make("run:earlier");
    const earlierNodeId = NodeId.make("node:earlier");
    const now = yield* DateTime.now;
    const later = DateTime.add(now, { seconds: 1 });
    const question = (id: string, nodeId: NodeId) => ({
      id: RuntimeRequestId.make(id),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "message" as const },
      createdAt: now,
      resolvedAt: null,
    });
    const event = { threadId, occurredAt: now };
    // The run listener skips reconcile commands, so the recovery below finishes the task.
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:interrupted"),
      events: [
        {
          ...event,
          id: EventId.make("event:earlier-node"),
          type: "node.updated",
          runId: earlierRunId,
          nodeId: earlierNodeId,
          payload: {
            ...rootNode,
            id: earlierNodeId,
            rootNodeId: earlierNodeId,
            runId: earlierRunId,
            status: "completed",
            completedAt: now,
          },
        },
        {
          ...event,
          id: EventId.make("event:own-question"),
          type: "runtime-request.updated",
          runId: run.id,
          payload: question("request:own", rootNode.id),
        },
        {
          ...event,
          id: EventId.make("event:earlier-question"),
          type: "runtime-request.updated",
          runId: earlierRunId,
          payload: question("request:earlier", earlierNodeId),
        },
        {
          ...event,
          id: EventId.make("event:interrupted"),
          type: "run.updated",
          runId: run.id,
          occurredAt: later,
          payload: { ...run, status: "interrupted", startedAt: now, completedAt: later },
        },
      ],
    });
    // Reading either of these rows fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json)
      VALUES ('request:obsolete', ${threadId}, ${rootNode.id}, 'command', 'resolved',
        '1969-01-01T00:00:00.000Z', '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('node:obsolete', ${threadId}, ${run.id}, ${rootNode.id}, 'tool_call', 'completed',
        '{"obsolete":true}')`;

    yield* orchestrator.recoverDelegatedTasks;
    const task = yield* projections.getThreadRecords(parentThreadId, ["subagents"]);
    assert.equal(task.subagents[0]?.status, "interrupted");
    const status = (id: string) =>
      projections
        .getRuntimeRequest(threadId, RuntimeRequestId.make(id))
        .pipe(Effect.map((request) => request?.status));
    assert.equal(yield* status("request:own"), "resolved");
    assert.equal(yield* status("request:earlier"), "pending");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("drops a stale question wake", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:stale-question-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-stale-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:stale-question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-stale-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:stale-question-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-stale-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const question = {
      id: EventId.make("event:stale-question"),
      type: "runtime-request.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:stale-question"),
        nodeId: childRun.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({ events: [question] });
    yield* reactor.handle(question);
    const wake = (yield* projections.getThreadRecords(parentThreadId, ["messages"])).messages.find(
      (message) => message.notification !== undefined,
    )!;
    const wakeRun = () =>
      projections
        .getThreadRecords(parentThreadId, ["runs"])
        .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === wake.id)));
    assert.equal((yield* wakeRun())?.status, "queued");

    // The child finishes without ever resolving its message-capability question.
    const childCompleted = {
      id: EventId.make("event:stale-question-child-completed"),
      type: "run.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: { ...childRun, status: "completed", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    const taskCompleted = {
      id: EventId.make("event:stale-question-task-completed"),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Proof captured.", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:stale-question"),
      events: [childCompleted, taskCompleted],
    });
    yield* reactor.handle(childCompleted);
    yield* reactor.handle(taskCompleted);
    assert.equal((yield* wakeRun())?.status, "cancelled");

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("stale-question-followup"),
      threadId: task.childThreadId!,
      messageId: MessageId.make("message:stale-question-followup"),
      text: "Capture another proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const followup = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:stale-question-followup",
    )!;
    const followupQuestion = {
      ...question,
      id: EventId.make("event:stale-question-followup"),
      runId: followup.id,
      payload: {
        ...question.payload,
        id: RuntimeRequestId.make("request:stale-question-followup"),
        nodeId: followup.rootNodeId!,
      },
    };
    yield* eventSink.write({ events: [followupQuestion] });
    yield* reactor.handle(followupQuestion);
    const followupWake = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
      (run) =>
        run.userMessageId ===
        `message:delegated-task-question:${parentThreadId}:${followupQuestion.payload.id}`,
    )!;
    assert.equal(followupWake.status, "queued");
    yield* reactor.handle(taskCompleted);
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === followupWake.id,
      )?.status,
      "queued",
    );
    yield* projections.apply({
      id: EventId.make("event:followup-question-parent-finished"),
      type: "run.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: { ...parentRun, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume-followup-question"),
      threadId: parentThreadId,
    });
    assert.equal(
      (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (run) => run.id === followupWake.id,
      )?.status,
      "starting",
    );
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("a peer follow-up's question wakes the parent only once the parent joined it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("thread:peer-question-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-peer-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:peer-question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-peer-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:peer-question-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-peer-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "always",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = task.childThreadId!;
    const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:peer-question"),
      events: [
        {
          id: EventId.make("event:peer-question-child-completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: "completed", completedAt: now },
        },
        {
          id: EventId.make("event:peer-question-task-completed"),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...task, status: "completed", result: "Proof captured.", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("peer-question-followup"),
      threadId: childThreadId,
      messageId: MessageId.make("message:peer-question-followup"),
      text: "Capture another proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: ThreadId.make("thread:peer-question-peer"),
    });
    const child = yield* projections.getThreadRecords(childThreadId, ["runs", "messages"]);
    const followup = child.runs.find(
      (run) => run.userMessageId === "message:peer-question-followup",
    )!;
    const wakesFor = Effect.fn("Test.wakesFor")(function* (id: string, run: OrchestrationV2Run) {
      const question = {
        id: EventId.make(`event:${id}`),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`request:${id}`),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("peer") },
          createdAt: now,
          resolvedAt: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* eventSink.write({ events: [question] });
      yield* reactor.handle(question);
      const { runs } = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      return runs.some(
        (run) =>
          run.userMessageId ===
          `message:delegated-task-question:${parentThreadId}:${question.payload.id}`,
      );
    });
    assert.isFalse(yield* wakesFor("peer-question", followup));

    // The parent's steer joins the run while the turn that owns the task is still live.
    const peerMessage = child.messages.find((message) => message.id === followup.userMessageId)!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:peer-question-steer"),
          type: "message.updated",
          threadId: childThreadId,
          runId: followup.id,
          occurredAt: now,
          payload: {
            ...peerMessage,
            id: MessageId.make("message:peer-question-steer"),
            senderThreadId: parentThreadId,
          },
        },
      ],
    });
    // The child's own next step continues the task without another message from the parent.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("peer-question-next-step"),
      threadId: childThreadId,
      messageId: MessageId.make("message:peer-question-next-step"),
      text: "Check the proof",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: childThreadId,
    });
    const nextStep = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:peer-question-next-step",
    )!;
    assert.equal(nextStep.delegatedTaskId, followup.delegatedTaskId);
    assert.isTrue(yield* wakesFor("joined-question", nextStep));
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

it.effect("a delegated question reads neither the parent's nor the task's old records", () => {
  const parentThreadId = ThreadId.make("thread:answered-question-parent");
  const decodedParentRuns: Array<OrchestrationV2Run["status"]> = [];
  const layer = makeTestLayer((store) => ({
    ...store,
    getThreadRecords: (threadId, parts, filter) =>
      store.getThreadRecords(threadId, parts, filter).pipe(
        Effect.tap((records) =>
          Effect.sync(() => {
            if (threadId === parentThreadId && "runs" in records) {
              const { runs } = records as ProjectionStore.ProjectionRecords<"runs">;
              decodedParentRuns.push(...runs.map((run) => run.status));
            }
          }),
        ),
      ),
  }));
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-answered-question-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:answered-question"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-answered-question-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:answered-question-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-answered-question-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    const question = {
      id: EventId.make("event:answered-question"),
      type: "runtime-request.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:answered-question"),
        nodeId: childRun.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
    } satisfies OrchestrationV2DomainEvent;
    // An older task of the parent and an older step of the child; reading either fails.
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
        completion_delivery_state, payload_json)
      VALUES ('obsolete-task', ${parentThreadId}, 'old-run', 'old-node', 'codex', 'app_owned',
        'completed', '2026-01-01T00:00:00.000Z', 'delivered', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('obsolete-step', ${task.childThreadId!}, 'old-run', 'old-node', 'tool_call',
        'completed', '{"obsolete":true}')`;
    const wakeStatus = projections
      .getThreadRecords(parentThreadId, ["runs"])
      .pipe(
        Effect.map(
          ({ runs }) =>
            runs.find((run) => run.userMessageId.startsWith("message:delegated-task-question:"))
              ?.status,
        ),
      );
    yield* eventSink.write({ events: [question] });
    yield* reactor.handle(question);
    assert.equal(yield* wakeStatus, "queued");
    // A question answered before it ever woke the parent has nothing queued to cancel.
    const resolved = {
      ...question,
      id: EventId.make("event:answered-question-resolved"),
      payload: {
        ...question.payload,
        id: RuntimeRequestId.make("request:answered-before-wake"),
        status: "resolved" as const,
        resolvedAt: now,
      },
    };
    yield* eventSink.write({ events: [resolved] });

    decodedParentRuns.length = 0;
    yield* reactor.handle(resolved);
    assert.deepEqual(
      decodedParentRuns.filter((status) => status !== "queued"),
      [],
    );

    // Cancelling the wake reads the parent's tasks itself.
    yield* sql`DELETE FROM orchestration_v2_projection_subagents
      WHERE subagent_id = 'obsolete-task'`;
    const settled = {
      id: EventId.make("event:answered-question-settled"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Proof", completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({ events: [settled] });
    yield* reactor.handle(settled);
    assert.equal(yield* wakeStatus, "cancelled");
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layer))));
});

it.effect("ending a wait on or stopping a subagent does not read old records", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:ended-wait-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-ended-wait-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:ended-wait"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-ended-wait-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:ended-wait-parent"),
      text: "Delegate the proof",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-ended-wait-task"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Capture the proof",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    // A message of a long-finished run; reading it fails, so a bounded upgrade never does.
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete-message', ${parentThreadId}, 'old-run', 'assistant', 0,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    const childThreadId = (yield* projections.getThreadRecords(parentThreadId, ["subagents"]))
      .subagents[0]!.childThreadId!;
    const addOldRun = (threadId: ThreadId) =>
      sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (${`old-run:${threadId}`}, ${threadId}, 0, 'codex', 'completed',
          '1969-01-01T00:00:00.000Z', '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    const removeOldRuns = sql`DELETE FROM orchestration_v2_projection_runs
      WHERE run_id LIKE 'old-run:%'`;
    const stop = (id: string, subagentId: NodeId) =>
      orchestrator
        .dispatch({
          type: "subagent.stop",
          commandId: CommandId.make(id),
          threadId: parentThreadId,
          runId: parentRun.id,
          subagentId,
        })
        .pipe(
          Effect.map(({ storedEvents }) =>
            storedEvents.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload.status] : [],
            ),
          ),
        );
    const readTask = projections
      .getThreadRecords(parentThreadId, ["subagents"])
      .pipe(Effect.map(({ subagents }) => subagents[0]!));
    const endWait = (id: string) =>
      Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "delegated_task.wake-policy",
          commandId: CommandId.make(id),
          parentThreadId,
          taskId: (yield* readTask).id,
          completionWake: "always",
        });
        return yield* readTask;
      });
    const running = yield* endWait("end-wait-running-task");
    assert.equal(running.completionWake, "always");
    // The child started for this task, so stopping the child ends it.
    yield* addOldRun(parentThreadId);
    yield* addOldRun(childThreadId);
    assert.deepEqual(yield* stop("stop-running-task", running.id), []);
    yield* removeOldRuns;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:ended-wait-task-completed"),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: {
            ...running,
            completionWake: "settled_only",
            status: "completed",
            result: "Proof",
            completedAt: now,
          },
        },
      ],
    });
    const finished = yield* endWait("end-wait-finished-task");
    assert.equal(finished.completionDelivery?.state, "claimed");
    yield* addOldRun(parentThreadId);
    yield* addOldRun(childThreadId);
    assert.deepEqual(yield* stop("stop-finished-task", finished.id), ["completed"]);
    yield* removeOldRuns;

    // A follow-up's task is ended by its own run, until the child loses that run's binding.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("follow-up-ended-wait"),
      threadId: childThreadId,
      messageId: MessageId.make("message:ended-wait-follow-up"),
      text: "One more thing",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const followUp = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs.find(
      (run) => run.userMessageId === "message:ended-wait-follow-up",
    )!;
    yield* addOldRun(parentThreadId);
    assert.deepEqual(yield* stop("stop-follow-up", followUp.delegatedTaskId!), []);
    const { delegatedTaskId, ...unboundRun } = followUp;
    const event = { threadId: parentThreadId, runId: parentRun.id, occurredAt: now };
    yield* projections.apply({
      ...event,
      id: EventId.make("event:ended-wait-unbound"),
      type: "run.updated",
      threadId: childThreadId,
      runId: followUp.id,
      payload: unboundRun,
    });
    assert.deepEqual(yield* stop("stop-orphaned-follow-up", delegatedTaskId!), ["cancelled"]);

    // A native stop goes to the latest turn of the provider thread its run used.
    const driver = ProviderDriverKind.make("claudeAgent");
    const providerThreadId = ProviderThreadId.make("provider-thread:native-stop:1");
    const sessionId = ProviderSessionId.make("session:native-stop");
    yield* projections.apply({
      ...event,
      id: EventId.make("event:native-stop:run"),
      type: "run.updated",
      payload: { ...parentRun, providerThreadId },
    });
    for (const id of [providerThreadId, ProviderThreadId.make("provider-thread:native-stop:2")]) {
      yield* projections.apply({
        ...event,
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        payload: {
          id,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: sessionId,
          appThreadId: parentThreadId,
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
        },
      });
      for (const ordinal of id === providerThreadId ? [1, 2] : [3]) {
        yield* projections.apply({
          ...event,
          id: EventId.make(`event:${id}:turn:${ordinal}`),
          type: "provider-turn.updated",
          payload: {
            id: ProviderTurnId.make(`${id}:turn:${ordinal}`),
            providerThreadId: id,
            nodeId: parentRun.rootNodeId!,
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
      }
    }
    yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{"obsolete":true}'
      WHERE provider_turn_id = ${`${providerThreadId}:turn:1`}`;
    const nativeId = NodeId.make("node:native-stop");
    yield* projections.apply({
      ...event,
      id: EventId.make("event:native-stop:subagent"),
      type: "subagent.updated",
      payload: {
        ...running,
        id: nativeId,
        origin: "provider_native",
        driver,
        childThreadId: null,
        nativeTaskRef: { driver, nativeId: "native-task", strength: "strong" },
      },
    });
    assert.deepEqual(yield* stop("stop-native", nativeId), ["running"]);
    assert.deepEqual(
      (yield* outbox.listByCommandId(CommandId.make("stop-native"))).map(({ request }) => request),
      [
        {
          type: "provider-turn.interrupt",
          providerSessionId: sessionId,
          providerThreadId,
          providerTurnId: ProviderTurnId.make(`${providerThreadId}:turn:2`),
          subagent: { id: nativeId, nativeTaskId: "native-task" },
        },
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

// state:agent.session=running,queued,interrupted
it.effect(
  "cancelling a delegated task atomically retires its queued follow-up and leaves unrelated queued work",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:delegated-cancel-parent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-delegated-cancel-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:delegated-cancel"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-delegated-cancel-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:delegated-cancel-parent"),
        text: "Delegate the gate",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-cancel-task"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Check the emulator gate",
        completionWake: "settled_only",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* projections.getThreadRecords(parentThreadId, ["subagents"]))
        .subagents[0]!;
      const childThreadId = task.childThreadId!;
      const childDispatch = (id: string, messageId: string, text: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: childThreadId,
          messageId: MessageId.make(messageId),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-delegated-cancel-child"),
        threadId: childThreadId,
        messageId: MessageId.make("message:delegated-cancel-child-first"),
        text: "First gate check",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* childDispatch(
        "dispatch-delegated-cancel-gate-update",
        "message:delegated-cancel-gate-update",
        "Gate update",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-delegated-cancel-human"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:delegated-cancel-human"),
        text: "Unrelated human work",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const beforeCancel = yield* projections.getThreadRecords(childThreadId, ["runs"]);
      const gateUpdate = beforeCancel.runs.find(
        (run) => run.userMessageId === "message:delegated-cancel-gate-update",
      )!;
      assert.equal(gateUpdate.status, "queued");

      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: task.id,
        command: {
          type: "thread.stop",
          commandId: CommandId.make("delegated-cancel-stop"),
          threadId: childThreadId,
        },
        stopDescendants: () => Effect.void,
      });

      const childRuns = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs;
      assert.equal(
        childRuns.find((run) => run.userMessageId === "message:delegated-cancel-gate-update")
          ?.status,
        "cancelled",
      );
      const parentRuns = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs;
      assert.equal(
        parentRuns.find((run) => run.userMessageId === "message:delegated-cancel-human")?.status,
        "queued",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "preserves distinct provider-thread records when importing the same native session after deletion",
  () =>
    Effect.gen(function* () {
      const original = ThreadId.make("thread:native-import-original");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const replacement = ThreadId.make("thread:native-import-replacement");
        const ref = {
          driver: adapter.driver,
          nativeId: "native-reimport",
          strength: "strong",
        } as const;
        const create = (threadId: ThreadId) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make("project:native-reimport"),
            title: "Imported session",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
            importedNativeThread: { ref },
          });

        yield* create(original);
        const beforeDeletion = yield* projections.getThreadRecords(original, ["providerThreads"]);
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:native-import-original"),
          threadId: original,
        });
        yield* create(replacement);

        const retained = yield* projections.getThreadRecords(original, ["providerThreads"]);
        const imported = yield* projections.getThreadRecords(replacement, ["providerThreads"]);
        assert.lengthOf(retained.providerThreads, 1);
        assert.lengthOf(imported.providerThreads, 1);
        assert.equal(retained.providerThreads[0]?.id, beforeDeletion.providerThreads[0]?.id);
        assert.equal(retained.thread.activeProviderThreadId, retained.providerThreads[0]?.id);
        assert.notEqual(imported.providerThreads[0]?.id, retained.providerThreads[0]?.id);
        assert.equal(imported.thread.activeProviderThreadId, imported.providerThreads[0]?.id);
        assert.deepEqual(imported.providerThreads[0]?.nativeThreadRef, ref);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("rejects thread.create for an existing id", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:duplicate-create");
    const create = {
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:duplicate-create"),
      title: "Original",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      importedNativeThread: {
        ref: { driver: adapter.driver, nativeId: "native-original", strength: "strong" },
      },
    } as const;
    const failedSpans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (Exit.isFailure(exit)) failedSpans.push(span.name);
        };
        return span;
      },
    });
    yield* orchestrator.dispatch(create).pipe(Effect.withTracer(tracer));
    // The id check expects a miss; a failed span there reads as an error in Tempo.
    assert.deepEqual(failedSpans, []);
    const before = yield* projections.getThread(threadId);
    assert.isNotNull(before.activeProviderThreadId);
    assert.isNull(before.deletedAt);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    yield* TestClock.adjust("1 second");
    const duplicate = {
      ...create,
      commandId: CommandId.make(`duplicate:${threadId}`),
      title: "Replacement",
      importedNativeThread: undefined,
    };
    const outcome = yield* orchestrator.dispatch(duplicate).pipe(Effect.result);
    assert.ok(Result.isFailure(outcome), "duplicate create must be rejected");
    const refused = outcome.failure;
    assert.equal(refused._tag, "OrchestratorThreadAlreadyExistsError");
    assert.equal(refused.message, `Thread ${threadId} already exists. Use a new thread id.`);
    assert.deepEqual(yield* projections.getThread(threadId), before);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
    const retried = yield* orchestrator.dispatch(duplicate).pipe(Effect.flip);
    assert.equal(retried._tag, "OrchestratorCommandPreviouslyRejectedError");
    assert.include(retried.message, refused.message);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records a new thread and delegates work without reading the parent's history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:long-parent");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-long-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:long-parent"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-long-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:long-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parent = yield* projections.getThreadRecords(parentThreadId, [
      "runs",
      "attempts",
      "providerThreads",
    ]);
    const parentRun = parent.runs[0]!;
    const providerTurnId = ProviderTurnId.make("provider-turn:long-parent");
    const nativeRef = (nativeId: string) => ({
      driver: adapter.driver,
      nativeId,
      strength: "strong" as const,
    });
    for (const event of [
      {
        type: "provider-thread.updated",
        payload: { ...parent.providerThreads[0]!, nativeThreadRef: nativeRef("native:parent") },
      },
      // A steered run: its attempt points at a provider turn that another attempt started.
      {
        type: "provider-turn.updated",
        payload: {
          id: providerTurnId,
          providerThreadId: parentRun.providerThreadId!,
          nodeId: parentRun.rootNodeId!,
          runAttemptId: null,
          nativeTurnRef: nativeRef("native:parent:turn"),
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
      { type: "run-attempt.updated", payload: { ...parent.attempts[0]!, providerTurnId } },
    ] as const) {
      yield* projections.apply({
        ...event,
        id: EventId.make(`event:long-parent:${event.type}`),
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: now,
      });
    }

    // Exclude the recovery work around these operations.
    const measuredSpans = [
      "orchestrationV2.dispatch.delegatedTaskRequest",
      "orchestrationV2.dispatch.createdThreadRecord",
      "Orchestrator.finalizeAppOwnedSubagent",
      "test.followUp",
    ];
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const recordStatements = Effect.provideService(
      Statement.CurrentTransformer,
      (statement, _make, _fiber, span) => {
        for (
          let parent = Option.some<Tracer.AnySpan>(span);
          Option.isSome(parent) && parent.value._tag === "Span";
          parent = parent.value.parent
        ) {
          if (measuredSpans.includes(parent.value.name)) {
            statements.push(statement.compile());
            break;
          }
        }
        return Effect.succeed(statement);
      },
    );
    yield* orchestrator
      .dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate-long-parent"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Do the work",
        completionWake: "always",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(recordStatements);
    const started = yield* projections.getThreadRecords(parentThreadId, ["subagents", "turnItems"]);
    const task = started.subagents[0]!;
    const childThreadId = task.childThreadId!;
    assert.equal(
      started.turnItems.find((item) => item.type === "subagent")?.providerTurnId,
      providerTurnId,
    );
    const child = yield* projections.getThreadRecords(childThreadId, ["runs", "contextTransfers"]);
    const spawnPoint = child.contextTransfers[0]?.sourcePoint;
    assert.deepEqual(
      [spawnPoint?.providerThreadRef, spawnPoint?.providerTurnRef],
      [nativeRef("native:parent"), nativeRef("native:parent:turn")],
    );
    const recorded = yield* orchestrator
      .dispatch({
        type: "thread.created.record",
        commandId: CommandId.make("record-created-thread"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        targetThreadId: childThreadId,
        targetRunId: child.runs[0]!.id,
      })
      .pipe(recordStatements);
    assert.deepInclude(recorded.storedEvents[0]?.event.payload, {
      type: "thread_created",
      providerTurnId,
      targetRunId: child.runs[0]!.id,
    });

    const reportId = MessageId.make("message:long-parent:child-report");
    yield* projections.apply({
      id: EventId.make(`event:${reportId}`),
      type: "message.updated",
      threadId: childThreadId,
      occurredAt: now,
      payload: {
        id: reportId,
        threadId: childThreadId,
        runId: child.runs[0]!.id,
        nodeId: child.runs[0]!.rootNodeId!,
        createdBy: "agent",
        creationSource: "server",
        role: "assistant",
        text: "The delegated work is finished.",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    });

    // The run listener skips reconcile commands, so the recovery below finishes the task here.
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:long-parent"),
      events: [
        {
          id: EventId.make("event:long-parent:child-completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: child.runs[0]!.id,
          occurredAt: now,
          payload: { ...child.runs[0]!, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks.pipe(recordStatements);
    const finished = yield* projections.getThreadRecords(parentThreadId, [
      "subagents",
      "nodes",
      "turnItems",
      "runs",
    ]);
    assert.deepEqual(
      [
        finished.subagents[0]?.status,
        finished.subagents[0]?.completionDelivery?.state,
        finished.nodes.find((node) => node.id === task.id)?.status,
        finished.turnItems.find((item) => item.type === "subagent")?.status,
        finished.runs[0]?.delegatedCompletion?.delivery?.taskIds,
      ],
      ["completed", "claimed", "completed", "completed", [task.id]],
    );

    // A person's follow-up to the finished child binds a new task to the parent's running run.
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("follow-up-long-parent"),
        threadId: childThreadId,
        messageId: MessageId.make("message:long-parent:follow-up"),
        text: "One more thing",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.withSpan("test.followUp"), recordStatements);
    const followedUp = yield* projections.getThreadRecords(parentThreadId, [
      "subagents",
      "turnItems",
    ]);
    const followUp = followedUp.subagents.find((candidate) => candidate.id !== task.id);
    assert.deepEqual(
      [
        followUp?.runId,
        followedUp.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === followUp?.id,
        )?.providerTurnId,
      ],
      [parentRun.id, providerTurnId],
    );

    // SQLite VM steps must stay flat as parent history grows. Exclude the counts that number
    // the task and its wake, which walk one index.
    const copyPath = "file:/delegated-task-reads?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(copyPath);
    yield* sql`VACUUM INTO ${copyPath}`;
    const reads = statements.filter(
      ([query]) => /^\s*(SELECT|WITH)\b/.test(query) && !query.includes("COUNT(*)"),
    );
    const readSteps = () =>
      reads.reduce((steps, [query, params]) => {
        const statement = copy.prepare(query);
        statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
        return steps + statement.stat("vmStep");
      }, 0);
    const shortSteps = readSteps();
    assert.isAbove(shortSteps, 0);
    const addHistory = (table: string, key: string, renamed: ReadonlyArray<string> = []) => {
      const name = `orchestration_v2_projection_${table}`;
      const columns = copy
        .prepare(`SELECT name FROM pragma_table_info('${name}')`)
        .all()
        .map((column) => String(column.name));
      const values = columns.map((column) =>
        column === key || renamed.includes(column)
          ? `CASE WHEN ${column} = '${parentThreadId}' THEN ${column} ELSE ${column} || ':history:' || history.n END`
          : column === "ordinal"
            ? // Spaced so a copy never meets a later run of the parent, such as a queued delegated completion.
              "ordinal + history.n * 1000"
            : column,
      );
      copy.exec(`WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 300)
        INSERT INTO ${name} (${columns.join(", ")})
        SELECT ${values.join(", ")} FROM ${name}, history
        WHERE '${parentThreadId}' IN (${columns.filter((column) => column.endsWith("thread_id")).join(", ")})`);
    };
    addHistory("nodes", "node_id");
    addHistory("turn_items", "turn_item_id", ["node_id"]);
    addHistory("subagents", "subagent_id", ["child_thread_id"]);
    addHistory("context_transfers", "context_transfer_id", [
      "source_thread_id",
      "target_thread_id",
    ]);
    addHistory("runs", "run_id");
    // The history's runs have ended; only the parent's own run is still going.
    copy.exec(`UPDATE orchestration_v2_projection_runs
      SET status = 'completed', completed_at = requested_at WHERE run_id LIKE '%:history:%'`);
    addHistory("run_attempts", "attempt_id", ["run_id"]);
    addHistory("messages", "message_id");
    addHistory("provider_turns", "provider_turn_id", ["run_attempt_id"]);
    assert.isAtMost(readSteps(), shortSteps * 1.1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("replays a thread.create receipt without changing the thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:create-receipt-replay");
    const create = {
      type: "thread.create",
      commandId: CommandId.make("create:receipt-replay"),
      threadId,
      projectId: ProjectId.make("project:duplicate-create"),
      title: "Original",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    } as const;
    const original = yield* orchestrator.dispatch(create);
    const before = yield* projections.getThread(threadId);
    const replayed = yield* orchestrator.dispatch(create);
    assert.equal(replayed.sequence, original.sequence);
    // Marked so client analytics do not count the retry again.
    assert.deepEqual(replayed, { ...original, replayed: true });
    assert.deepEqual(yield* projections.getThread(threadId), before);
    assert.equal(yield* orchestrator.getThreadEventSequence(threadId), original.sequence);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("explicit settle clears snooze atomically and stays idempotent after re-snoozing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:settle-snoozed");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-settle-snoozed"),
      threadId,
      projectId: ProjectId.make("project:settle-snoozed"),
      title: "Snoozed thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const now = yield* DateTime.now;
    const settledAt = DateTime.add(now, { seconds: 1 });
    const snoozedUntil = DateTime.add(now, { hours: 1 });
    for (const round of [1, 2]) {
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`snooze-before-settle-${round}`),
        threadId,
        snoozedUntil: DateTime.formatIso(snoozedUntil),
        snoozeReason: "test: snooze",
      });
      assert.deepInclude(yield* projections.getThread(threadId), {
        snoozedUntil,
        snoozedAt: yield* DateTime.now,
      });
      yield* TestClock.adjust("1 second");
      const commandId = CommandId.make(`settle-snoozed-${round}`);
      yield* orchestrator.dispatch({ type: "thread.settle", commandId, threadId });
      const expected = {
        settledOverride: "settled",
        settledAt,
        snoozedUntil: null,
        snoozedAt: null,
        updatedAt: yield* DateTime.now,
      } as const;
      const committed = yield* events.readByCommandId({ commandId }).pipe(Stream.runCollect);
      assert.lengthOf(committed, 1);
      assert.equal(committed[0]?.event.type, "thread.settled");
      assert.deepInclude(committed[0]?.event.payload, expected);
      const settled = yield* projections.getThreadShell(threadId);
      assert.deepInclude(settled, expected);
      assert.deepInclude((yield* projections.getThreadProjection(threadId)).thread, expected);

      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-again-${round}`),
        threadId,
      });
      assert.deepEqual(yield* projections.getThreadShell(threadId), settled);
    }
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("unsettle-after-snooze"),
      threadId,
      reason: "user",
    });
    const active = {
      settledOverride: "active",
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
    } as const;
    assert.deepInclude(yield* projections.getThreadShell(threadId), active);
    assert.deepInclude((yield* projections.getThreadProjection(threadId)).thread, active);

    // Settling keeps the prior unsettledAt so a settled group origin still holds its Active place,
    // while Undo still restores either the previous anchor or null explicitly.
    for (const restoreUnsettledAt of [DateTime.formatIso(now), null]) {
      const priorUnsettledAt = (yield* projections.getThreadShell(threadId))?.unsettledAt ?? null;
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-before-undo-${restoreUnsettledAt}`),
        threadId,
      });
      assert.deepEqual(
        (yield* projections.getThreadShell(threadId))?.unsettledAt ?? null,
        priorUnsettledAt,
      );
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`undo-settle-${restoreUnsettledAt}`),
        threadId,
        reason: "user",
        restoreUnsettledAt,
      });
      assert.deepInclude(yield* projections.getThreadShell(threadId), {
        ...active,
        unsettledAt: restoreUnsettledAt === null ? null : now,
      });
    }

    // A drag after the reopen places the thread, so settling drops the superseded reopen time.
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-before-reopen"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "thread.unsettle",
      commandId: CommandId.make("reopen-before-drag"),
      threadId,
      reason: "user",
      restoreUnsettledAt: DateTime.formatIso(now),
    });
    yield* orchestrator.dispatch({
      type: "thread.active.reorder",
      commandId: CommandId.make("drag-before-settle"),
      threadId,
      orderKey: "a0",
    });
    assert.deepInclude(yield* projections.getThreadShell(threadId), {
      unsettledAt: now,
      activeOrderKey: "a0",
    });
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-after-drag"),
      threadId,
    });
    assert.deepInclude(yield* projections.getThreadShell(threadId), {
      unsettledAt: null,
      activeOrderKey: null,
    });
  }).pipe(Effect.provide(layerTest)),
);

const finishedThreadToSettle = Effect.fn(function* (threadId: ThreadId, queueWake: boolean) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:settle-long-history"),
    title: "Long history",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const send = (name: string, createdBy: "user" | "agent") =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${name}:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${name}:${threadId}`),
      text: name,
      attachments: [],
      dispatchMode: { type: createdBy === "user" ? "start_immediately" : "queue_after_active" },
      createdBy,
      creationSource: "server",
    });
  yield* send("work", "user");
  if (queueWake) yield* send("wake", "agent");
  const run = (yield* projections.getThreadRecords(threadId, ["runs"])).runs[0]!;
  const completedAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  yield* projections.apply({
    id: EventId.make(`event:finish:${threadId}`),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: completedAt,
    payload: { ...run, status: "completed", startedAt: completedAt, completedAt },
  });
  // Older than the run above; reading either row fails.
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2025-01-01T00:00:00.000Z',
      '2025-01-01T00:00:00.000Z', '{"obsolete":true}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
    (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
    VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
      '2025-01-01T00:00:00.000Z', '{"obsolete":true}')`;
  return run;
});

it.effect.each(["thread.settle", "thread.auto-settle"] as const)(
  "%s does not read finished runs or answered requests",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:settle-long-history");
      yield* finishedThreadToSettle(threadId, false);
      const base = { commandId: CommandId.make("settle-long-history"), threadId };
      yield* orchestrator.dispatch(
        type === "thread.settle"
          ? { type, ...base }
          : { type, ...base, snapshotAt: (yield* projections.getThread(threadId)).updatedAt },
      );
      assert.equal((yield* projections.getThread(threadId)).settledOverride, "settled");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("background work blocks settling when an automatic message is queued after it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:settle-under-queue");
    const run = yield* finishedThreadToSettle(threadId, true);
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:settle-under-queue"),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:settle-under-queue"),
        threadId,
        runId: run.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1000,
        status: "running",
        title: "Background task",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "task",
        input: {},
      },
    });
    const blocked = yield* orchestrator
      .dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-under-queue"),
        threadId,
      })
      .pipe(Effect.flip);
    assert.include(String(blocked.cause), "still running background agents or commands");
    assert.isNull((yield* projections.getThread(threadId)).settledOverride);
  }).pipe(Effect.provide(layerTest)),
);

const checkQueueAndStopReads = (type: "thread.stop" | "run.interrupt") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:long-history-reads");
    const driver = ProviderDriverKind.make("codex");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-long-history-reads"),
      threadId,
      projectId: ProjectId.make("project:long-history-reads"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const providerThreadId = ProviderThreadId.make("provider-thread:long-history-reads");
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 4,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
    const dispatch = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`dispatch:long-history-reads:${name}`),
        threadId,
        messageId: MessageId.make(`message:long-history-reads:${name}`),
        // A compacting target lets promote skip it without a live provider session.
        text: name === "active" ? "/compact" : `Request ${name}`,
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
    const nextOrdinal = Effect.gen(function* () {
      const [row] = yield* sql<{ readonly ordinal: number }>`
        SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
      return row!.ordinal;
    });
    // Settled history: each run leaves completed leaf nodes, tool output and a reply.
    for (const name of ["1", "2", "3", "active"]) {
      yield* dispatch(name);
      const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
      const active = name === "active";
      yield* projections.apply({
        id: EventId.make(`event:long-history-reads:${name}:run`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          providerThreadId,
          status: active ? "running" : "completed",
          queuePosition: null,
          startedAt: now,
          completedAt: active ? null : now,
        },
      });
      if (active) continue;
      for (const kind of ["tool_call", "assistant_message"] as const) {
        const nodeId = NodeId.make(`node:long-history-reads:${name}:${kind}`);
        yield* projections.apply({
          id: EventId.make(`event:${nodeId}`),
          type: "node.updated",
          threadId,
          runId: run.id,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: run.id,
            rootNodeId: run.rootNodeId!,
            parentNodeId: run.rootNodeId,
            kind,
            status: "completed",
            countsForRun: false,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: now,
          },
        });
      }
      const replyId = MessageId.make(`message:long-history-reads:${name}:reply`);
      yield* projections.apply({
        id: EventId.make(`event:${replyId}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: replyId,
          threadId,
          runId: run.id,
          nodeId: NodeId.make(`node:long-history-reads:${name}:assistant_message`),
          createdBy: "agent",
          creationSource: "server",
          role: "assistant",
          text: `Reply ${name}`,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      const itemBase = {
        threadId,
        runId: run.id,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      for (const item of [
        {
          ...itemBase,
          id: TurnItemId.make(`item:long-history-reads:${name}:command`),
          nodeId: NodeId.make(`node:long-history-reads:${name}:tool_call`),
          ordinal: yield* nextOrdinal,
          title: "command",
          type: "command_execution" as const,
          input: "cat build.log",
        },
        {
          ...itemBase,
          id: TurnItemId.make(`item:long-history-reads:${name}:reply`),
          nodeId: NodeId.make(`node:long-history-reads:${name}:assistant_message`),
          ordinal: yield* nextOrdinal,
          title: null,
          type: "assistant_message" as const,
          messageId: replyId,
          text: `Reply ${name}`,
          streaming: false,
        },
      ]) {
        yield* projections.apply({
          id: EventId.make(`event:${item.id}`),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          nodeId: item.nodeId,
          driver,
          occurredAt: now,
          payload: item,
        });
      }
    }
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const oldRun = runs[0]!;
    // Stop disposes the active run's open delegated cohort.
    const activeRun = {
      ...runs.at(-1)!,
      delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
    } satisfies OrchestrationV2Run;
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:open-cohort"),
      type: "run.updated",
      threadId,
      runId: activeRun.id,
      occurredAt: now,
      payload: activeRun,
    });
    // Stop needs a live provider turn to interrupt.
    yield* projections.apply({
      id: EventId.make("event:long-history-reads:active-turn"),
      type: "provider-turn.updated",
      threadId,
      runId: activeRun.id,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:long-history-reads"),
        providerThreadId,
        nodeId: activeRun.rootNodeId!,
        runAttemptId: activeRun.activeAttemptId!,
        nativeTurnRef: { driver, nativeId: "native:long-history-reads", strength: "strong" },
        ordinal: 4,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const stopReads: typeof statements = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      // Row reads and the message-ordering pass; a MAX(ordinal) probe reads one index entry.
      if (/_(nodes|turn_items)\b/.test(compiled[0]) && /payload_json|GROUP BY/.test(compiled[0])) {
        statements.push(compiled);
      }
      if (
        /^\s*SELECT payload_json\s+FROM orchestration_v2_projection_(runs|messages)\b/.test(
          compiled[0],
        )
      ) {
        stopReads.push(compiled);
      }
      return Effect.succeed(statement);
    };
    const historyWalks = Effect.fnUntraced(function* (commandType: string) {
      const walks: Array<string> = [];
      for (const [query, params] of statements.splice(0)) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        for (const { detail } of plan) {
          // A history-sized read: an ordering pass over every message item for a narrowed
          // message read, or a node/turn-item row search bounded by nothing but the thread.
          // Walking only a covering index's ids reads no payloads.
          if (
            (detail.includes("TEMP B-TREE FOR GROUP BY") && query.includes("json_each")) ||
            (/^SEARCH .*(node|turn_item).* \(thread_id=\?\)$/.test(detail) &&
              !detail.includes("USING COVERING INDEX") &&
              // Partial index holding only failed errors, or the full message-ordering pass.
              !detail.includes("failed_error_idx") &&
              !(detail.includes("message_ordinal_idx") && !query.includes("json_each"))) ||
            // Every active run in the environment, not only this thread's.
            /^SEARCH .*runs.* \(status=\?\)$/.test(detail) ||
            // A status-filtered read that fetches every typed row to check its status.
            (/^SEARCH .*turn_items USING INDEX .* \(thread_id=\? AND type=\?\)$/.test(detail) &&
              query.includes("status IN"))
          ) {
            walks.push(`${commandType}: ${detail}\n  in: ${query.replace(/\s+/g, " ").trim()}`);
          }
        }
      }
      return walks;
    });
    const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Statement.CurrentTransformer, observe));

    const expectBoundedReads = Effect.fnUntraced(function* (commandType: string) {
      const unbounded: Array<string> = [];
      for (const [query, params] of stopReads.splice(0)) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        if (
          plan.some(({ detail }) => /^SEARCH .*(runs|messages) .*\(thread_id=\?\)$/.test(detail))
        ) {
          unbounded.push(query.replace(/\s+/g, " ").trim());
        }
      }
      assert.deepEqual(unbounded, [], `${commandType} read every run or user message`);
    });

    yield* observed(dispatch("queued"));
    const walks = yield* historyWalks("message.dispatch");
    const queuedRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(queuedRun.status, "queued");
    stopReads.length = 0;
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit:long-history-reads"),
        threadId,
        runId: queuedRun.id,
        text: "Request queued, edited",
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.edit")));
    yield* expectBoundedReads("queued-run.edit");
    yield* observed(
      orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote:long-history-reads"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: activeRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-message.promote-to-steer")));
    yield* expectBoundedReads("queued-message.promote-to-steer");
    yield* dispatch("cancelled");
    const cancelledRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    assert.equal(cancelledRun.status, "queued");
    statements.splice(0);
    stopReads.length = 0;
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("reorder:long-history-reads"),
        threadId,
        runId: cancelledRun.id,
        beforeRunId: null,
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.reorder")));
    yield* expectBoundedReads("queued-run.reorder");
    yield* observed(
      orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel:long-history-reads"),
        threadId,
        runId: cancelledRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.cancel")));
    yield* expectBoundedReads("queued-run.cancel");
    const commandId = CommandId.make(`${type}:long-history-reads`);
    const result = yield* observed(
      type === "thread.stop"
        ? orchestrator.dispatch({ type, commandId, threadId })
        : orchestrator
            .interruptRunFollowingRestart({
              type,
              commandId,
              threadId,
              runId: activeRun.id,
              holdQueue: true,
            })
            .pipe(Effect.map(({ dispatch }) => dispatch!)),
    );
    assert.isTrue(
      result.storedEvents.some(
        ({ event }) =>
          event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request",
      ),
    );
    for (const [query, params] of stopReads) {
      const rows = yield* sql.unsafe<{ payload_json: string }>(query, params);
      for (const row of rows) {
        const payload = JSON.parse(row.payload_json);
        assert.notInclude([oldRun.id, oldRun.userMessageId], payload.id, type);
      }
    }
    walks.push(...(yield* historyWalks(type)));

    const after = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      after.messages.filter((message) => message.role === "user").map((message) => message.text),
      [
        "Request 1",
        "Request 2",
        "Request 3",
        "/compact",
        "Request cancelled",
        "Request queued, edited",
      ],
    );
    assert.deepEqual(
      after.providerThreads.map((providerThread) => providerThread.id),
      [providerThreadId],
    );
    assert.deepEqual(walks, [], walks.join("\n"));
  }).pipe(Effect.provide(layerTest));

it.effect.each(["run.interrupt"] as const)(
  "queue commands and %s do not walk a long thread's history",
  checkQueueAndStopReads,
);

it.effect(
  "binding a worktree while a run is active does not detach the run's provider session",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:bind-active");
      const now = yield* DateTime.now;
      const sessionId = ProviderSessionId.make("session:bind-active");
      const providerThreadId = ProviderThreadId.make("provider-thread:bind-active");
      const runId = RunId.make("run:bind-active");
      const nodeId = NodeId.make("node:bind-active");
      const attemptId = RunAttemptId.make("attempt:bind-active");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-bind-active"),
        threadId,
        projectId: ProjectId.make("project:bind-active"),
        title: "Bind active",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* projections.apply({
        id: EventId.make("bind-active:session"),
        type: "provider-session.attached",
        threadId,
        occurredAt: now,
        payload: {
          id: sessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          providerSessionId: sessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: adapter.driver,
            nativeId: "native:bind-active",
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:run"),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:bind-active"),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("bind-active:turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:bind-active"),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver: adapter.driver, nativeId: "native:turn", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });

      // Launch-time worktree preparation binds the worktree after a message already started run 1.
      const commandId = CommandId.make("bind-active:workspace");
      yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId,
          threadId,
          worktreePath: "/repo-worktrees/t3-bind-active",
        })
        .pipe(Effect.result);

      const detaches = (yield* outbox.listByCommandId(commandId)).filter(
        (effect) => effect.request.type === "provider-session.detach",
      );
      assert.deepEqual(
        detaches.map((effect) => effect.request),
        [],
        "the running turn's session must not be unloaded mid-turn; its completion would never arrive",
      );
      const run = (yield* projections.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.id === runId,
      );
      assert.equal(run?.status, "running");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message waits for the worktree a launch is still preparing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const threadId = ThreadId.make("thread:send-before-bind");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-send-before-bind"),
      threadId,
      projectId: ProjectId.make("project:send-before-bind"),
      title: "Send before bind",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "mcp",
    });
    const release = yield* tracker.holdWorkspace(threadId);

    const sent = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-before-bind"),
        threadId,
        messageId: MessageId.make("message:send-before-bind"),
        text: "Run pwd",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.deepEqual((yield* projections.getThreadProjection(threadId)).runs, []);

    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("send-before-bind:workspace"),
      threadId,
      worktreePath: "/repo-worktrees/t3-send-before-bind",
    });
    yield* release;
    yield* Fiber.join(sent);

    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.thread.worktreePath, "/repo-worktrees/t3-send-before-bind");
    assert.lengthOf(projection.runs, 1);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);

it.effect("queues a send behind a run whose instance was removed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:removed-instance");
    const providerThreadId = ProviderThreadId.make("provider-thread:removed-instance");
    const removed = ProviderInstanceId.make("removedSeat");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-removed-instance"),
      threadId,
      projectId: ProjectId.make("project:removed-instance"),
      title: "Removed instance",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("removed-instance:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    for (const [ordinal, status, selection] of [
      [1, "running", modelSelection],
      [2, "queued", { instanceId: removed, model: modelSelection.model }],
    ] as const) {
      yield* projections.apply({
        id: EventId.make(`removed-instance:run:${ordinal}`),
        type: "run.created",
        threadId,
        occurredAt: now,
        payload: {
          id: RunId.make(`run:removed-instance:${ordinal}`),
          threadId,
          ordinal,
          providerInstanceId: selection.instanceId,
          modelSelection: selection,
          providerThreadId,
          userMessageId: MessageId.make(`message:removed-instance:${ordinal}`),
          rootNodeId: NodeId.make(`node:removed-instance:${ordinal}`),
          activeAttemptId: RunAttemptId.make(`attempt:removed-instance:${ordinal}`),
          status,
          queuePosition: status === "queued" ? 1 : null,
          requestedAt: now,
          startedAt: status === "running" ? now : null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }

    const messageId = MessageId.make("message:removed-instance:send");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-removed-instance"),
      threadId,
      messageId,
      text: "Report back",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
      createdBy: "agent",
      creationSource: "mcp",
    });

    const sent = (yield* projections.getThreadProjection(threadId)).runs.find(
      (run) => run.userMessageId === messageId,
    );
    assert.equal(sent?.status, "queued");
    assert.equal(sent?.modelSelection.instanceId, instanceId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a live question answer keyed by an unknown question id", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:unknown-answer-key");
    const sessionId = ProviderSessionId.make("session:unknown-answer-key");
    const requestId = RuntimeRequestId.make("request:unknown-answer-key");
    const nodeId = NodeId.make("node:unknown-answer-key");
    const questionId = "To test the fix live, I need to restart Helium. Should I restart Helium?";
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-unknown-answer-key"),
      threadId,
      projectId: ProjectId.make("project:unknown-answer-key"),
      title: "Unknown answer key",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: sessionId },
        createdAt: now,
        resolvedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:node"),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("unknown-answer-key:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:unknown-answer-key"),
        threadId,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [
          {
            id: questionId,
            header: "Helium",
            question: questionId,
            options: [
              { label: "Continue", description: "Continue" },
              { label: "Stop", description: "Stop" },
            ],
            multiSelect: false,
          },
        ],
      },
    });
    const commandId = CommandId.make("respond-unknown-answer-key");
    const result = yield* orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        answers: { [`"${questionId}"`]: "Continue" },
      })
      .pipe(Effect.result);
    assert.isTrue(Result.isFailure(result));
    assert.equal((yield* projections.getRuntimeRequest(threadId, requestId))?.status, "pending");
    assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
  }).pipe(Effect.provide(layerTest)),
);

const seedActiveThread = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make(`session:${threadId}`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const nodeId = NodeId.make(`node:${threadId}`);
    const attemptId = RunAttemptId.make(`attempt:${threadId}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:pending-selection"),
      title: "Pending selection",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make(`${threadId}:session`),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${threadId}:provider-thread`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: adapter.driver,
          nativeId: `native:${threadId}`,
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    const run: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make(`message:${threadId}:1`),
      rootNodeId: nodeId,
      activeAttemptId: attemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    yield* projections.apply({
      id: EventId.make(`${threadId}:run`),
      type: "run.created",
      threadId,
      occurredAt: now,
      payload: run,
    });
    return { run, sessionId, providerThreadId };
  });

it.effect("allows snooze after a rewind discards the input turn", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:rewound-question");
    const { run } = yield* seedActiveThread(threadId, RunId.make("run:rewound-question"));
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const completed = { ...run, status: "completed" as const, completedAt: now };
    yield* store.apply({
      id: EventId.make("rewound-question:completed"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: completed,
    });
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("rewound-question:input"),
      threadId,
      attention: { runId: run.id, sourceRunId: run.id, kind: "input", summary: "Review" },
    });
    yield* store.apply({
      id: EventId.make("rewound-question:rolled-back"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: { ...completed, status: "rolled_back" },
    });
    const shell = yield* store.getThreadShell(threadId);
    assert.equal(shell?.status, "rolled_back");
    assert.equal(shell?.latestRunId, shell?.attention?.runId);
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      threadId,
      commandId: CommandId.make("rewound-question:snooze"),
      snapshotAt: (yield* store.getThread(threadId)).updatedAt,
      snoozedUntil: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
      snoozeReason: "External wait",
    });
    assert.isNotNull((yield* store.getThread(threadId)).snoozedUntil);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["input", "plan", "idle"] as const)(
  "joins a sleeping group with %s and snoozes only the idle thread",
  (state) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const group = { id: "sleeping-group", name: "Sleeping group" };
      const memberId = ThreadId.make("thread:sleeping-member");
      const { run: memberRun } = yield* seedActiveThread(memberId, RunId.make("run:member"));
      const threadId = ThreadId.make("thread:joining-member");
      const { run } = yield* seedActiveThread(threadId, RunId.make("run:joiner"));
      yield* Effect.forEach([run, memberRun], (completed) =>
        store.apply({
          id: EventId.make(`${completed.id}:completed`),
          type: "run.updated",
          threadId: completed.threadId,
          occurredAt: now,
          payload: { ...completed, status: "completed", completedAt: now },
        }),
      );
      yield* orchestrator.dispatch({
        type: "thread.group.set",
        commandId: CommandId.make("sleeping-member:group"),
        threadId: memberId,
        group,
      });
      const wakeAt = DateTime.add(now, { hours: 1 });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        threadId: memberId,
        commandId: CommandId.make("sleeping-member:snooze"),
        snoozedUntil: DateTime.formatIso(wakeAt),
        snoozeReason: "External wait",
      });
      if (state === "input") {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("joining-member:input"),
          threadId,
          attention: { runId: run.id, sourceRunId: run.id, kind: "input", summary: "Review" },
        });
      }
      if (state === "plan") {
        yield* store.apply({
          id: EventId.make("joining-member:plan"),
          type: "plan.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: PlanId.make("joining-member:plan"),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId!,
            kind: "proposed_plan",
            status: "active",
            markdown: "# Plan",
          },
        });
      }
      yield* orchestrator.dispatch({
        type: "thread.group.set",
        commandId: CommandId.make("joining-member:group"),
        threadId,
        group,
      });
      const thread = yield* store.getThread(threadId);
      assert.deepEqual(thread.group, group);
      assert.deepEqual(thread.snoozedUntil ?? null, state === "idle" ? wakeAt : null);
    }).pipe(Effect.provide(makeTestLayerWith({ threadGroupsEnabled: true })())),
);

it.effect("refuses snooze while a proposed plan awaits approval", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:snooze-proposed-plan");
    const { run } = yield* seedActiveThread(threadId, RunId.make("run:snooze-proposed-plan"));
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make("snooze-proposed-plan:run"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* store.apply({
      id: EventId.make("snooze-proposed-plan:plan"),
      type: "plan.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: PlanId.make("plan:snooze-proposed-plan"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        kind: "proposed_plan",
        status: "active",
        markdown: "# Plan",
      },
    });
    const result = yield* Effect.result(
      orchestrator.dispatch({
        type: "thread.snooze",
        threadId,
        commandId: CommandId.make("snooze:proposed-plan"),
        snoozedUntil: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
        snoozeReason: "External wait",
      }),
    );
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.propertyVal(
        result.failure,
        "cause",
        `Thread ${threadId} has a pending request for the user and cannot be snoozed.`,
      );
    }
    assert.isNull((yield* store.getThread(threadId)).snoozedUntil ?? null);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["runtime request", "input attention", "background user action", "idle"] as const)(
  "handles snooze with %s",
  (state) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:snooze:${state}`);
      const { run, providerThreadId } = yield* seedActiveThread(threadId, RunId.make("run:snooze"));
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      yield* store.apply({
        id: EventId.make("snooze:run"),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      if (state === "runtime request") {
        yield* store.apply({
          id: EventId.make("snooze:request"),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("snooze:request"),
            nodeId: run.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "not_resumable", reason: "Process stopped" },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      if (state === "input attention") {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("snooze:attention"),
          threadId,
          attention: { runId: run.id, sourceRunId: run.id, kind: "input", summary: "Review" },
        });
      }
      if (state === "background user action") {
        const provider = (yield* store.getThreadProjection(threadId)).providerThreads.find(
          (candidate) => candidate.id === providerThreadId,
        )!;
        yield* store.apply({
          id: EventId.make("snooze:background"),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...provider,
            pendingBackgroundTasks: [{ taskId: "sign-in", kind: "command", needsUserAction: true }],
          },
        });
      }
      const result = yield* Effect.result(
        orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("snooze:attempt"),
          threadId,
          snoozedUntil: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
          snoozeReason: "External wait",
        }),
      );
      assert.equal(result._tag, state === "idle" ? "Success" : "Failure");
      assert.equal((yield* store.getThread(threadId)).snoozedUntil != null, state === "idle");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a sidebar correction through replay and rejects a late declaration", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:attention");
    const runId = RunId.make("run:attention");
    const { run } = yield* seedActiveThread(threadId, runId);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const command = (id: string) => ({
      type: "thread.metadata.update" as const,
      commandId: CommandId.make(id),
      threadId,
    });
    const attentionDeclaration = { runId, vote: "nothing" as const };
    yield* orchestrator.dispatch({ ...command("declare"), attentionDeclaration });
    const completedAt = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("attention:completed"),
      type: "run.updated",
      threadId,
      runId,
      occurredAt: completedAt,
      payload: { ...run, status: "completed", completedAt },
    });
    const [candidate] = yield* projections.getSettlementCandidates(threadId);
    assert.deepEqual(candidate?.attentionDeclaration, attentionDeclaration);
    assert.equal((yield* projections.getThreadShell(threadId))?.attention?.kind, "unclassified");
    const attention = { runId, sourceRunId: runId, kind: "routine" as const, pattern: "match" };
    yield* orchestrator.dispatch({ ...command("decision"), attention });
    const snapshotAt = (yield* projections.getThread(threadId)).updatedAt;
    const attentionMove = { runId, from: "routine" as const, to: "result" as const };
    yield* orchestrator.dispatch({ ...command("correct"), attentionMove });
    yield* orchestrator.dispatch({ ...command("repeat"), attention });
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          orchestrator.dispatch({
            ...command("late"),
            attentionDeclaration,
          }),
        ),
      ),
    );
    const [corrected] = yield* projections.getSettlementCandidates(threadId);
    assert.deepEqual(corrected?.attentionFeedback, { move: attentionMove, pattern: "match" });
    assert.equal((yield* projections.getThreadShell(threadId))?.attention?.kind, "result");
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("stale-snooze"),
      threadId,
      snapshotAt,
      snoozedUntil: DateTime.formatIso(DateTime.add(completedAt, { hours: 1 })),
      snoozeReason: "signal:job",
    });
    const afterSnooze = yield* projections.getThread(threadId);
    yield* orchestrator.dispatch({
      type: "thread.auto-settle",
      commandId: CommandId.make("stale-settle"),
      threadId,
      snapshotAt,
    });
    const afterSettle = yield* projections.getThread(threadId);
    assert.deepEqual([afterSnooze.snoozedUntil, afterSettle.settledOverride], [null, null]);
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-before-attention-write"),
      threadId,
    });
    const staleAttention = yield* orchestrator
      .dispatch({ ...command("after-delete"), attention })
      .pipe(Effect.flip);
    assert.propertyVal(staleAttention, "cause", ATTENTION_TURN_CHANGED_MESSAGE);
    const ordinaryUpdate = yield* orchestrator
      .dispatch({ ...command("metadata-after-delete"), title: "Deleted thread" })
      .pipe(Effect.flip);
    assert.propertyVal(ordinaryUpdate, "cause", `Thread ${threadId} is deleted.`);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("guarded tending refuses stale and mismatched snoozes at the same clock tick", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:guarded-tending");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-guarded-tending"),
      threadId,
      projectId: ProjectId.make("project:guarded-tending"),
      title: "Guarded tending",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const snooze = {
      type: "thread.snooze",
      threadId,
      snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
      snoozeReason: "signal:job",
    } as const;
    const observe = Effect.gen(function* () {
      const shell = yield* projections.getThreadShell(threadId);
      assert.isNotNull(shell);
      const generation = yield* eventSink.latestSequence({ threadId });
      return tendingObservation(shell!, generation);
    });
    const wake = (id: string, expected: Effect.Success<typeof observe>) => {
      const commandId = CommandId.make(id);
      return orchestrator
        .dispatch({ type: "thread.unsnooze", threadId, commandId, reason: "system" })
        .pipe(Effect.provideService(ThreadTendingGuard, { commandId, expected }));
    };

    yield* orchestrator.dispatch({ ...snooze, commandId: CommandId.make("original-snooze") });
    const original = yield* observe;
    yield* orchestrator.dispatch({ ...snooze, commandId: CommandId.make("replacement-snooze") });
    const replacement = yield* observe;
    assert.deepEqual(original.snooze, replacement.snooze);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(wake("stale-wake", original))));
    assert.deepEqual(yield* observe, replacement);
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          wake("wrong-reason", {
            ...replacement,
            snooze: { ...replacement.snooze!, reason: "wrong" },
          }),
        ),
      ),
    );
    yield* wake("fresh-wake", replacement);
    assert.isNull((yield* observe).snooze);
  }).pipe(Effect.provide(layerTest)),
);

const jobReceiptCommand = (threadId: ThreadId, index: number) => {
  const jobId = "t3job-" + String(index).padStart(12, "0");
  const text = "T3 job " + jobId + " Full output: /logs/" + index;
  return {
    type: "message.dispatch",
    commandId: CommandId.make("command:t3-job:" + jobId),
    threadId,
    messageId: MessageId.make("message:t3-job:" + jobId),
    text,
    attachments: [],
    notification: {
      source: { kind: "command" },
      outcome: index === 2 ? "failed" : "completed",
      summary: jobId,
      detail: text,
    },
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  } as const;
};

it.effect("guarded tending delivers one exact job wake across concurrent retries", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:guarded-job-wake");
    const { run } = yield* seedActiveThread(threadId, RunId.make("run:guarded-job-wake"));
    const jobId = T3JobId.make("t3job-000000000005");
    const now = yield* DateTime.now;
    const command = jobReceiptCommand(threadId, 5);
    const deliver = Effect.gen(function* () {
      const shell = yield* projections.getThreadShell(threadId);
      assert.isNotNull(shell);
      const expected = tendingObservation(shell!, yield* eventSink.latestSequence({ threadId }));
      return orchestrator.dispatch(command).pipe(
        Effect.provideService(ThreadTendingGuard, {
          commandId: command.commandId,
          expected,
          jobId,
        }),
      );
    });
    const guarded = yield* deliver;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guarded)));

    yield* projections.apply({
      id: EventId.make("guarded-job-wake:completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      threadId,
      commandId: CommandId.make("guarded-job-snooze"),
      snoozedUntil: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
      snoozeReason: "signal:job",
    });
    yield* sql`CREATE TABLE t3_jobs (job_id TEXT, thread_id TEXT, label TEXT, state TEXT, wake TEXT, ended_at TEXT)`;
    yield* sql`INSERT INTO t3_jobs VALUES (${jobId}, ${threadId}, NULL, 'exited', 'pending', ${DateTime.formatIso(now)})`;

    const dispatch = yield* deliver;
    const results = yield* Effect.all([dispatch, dispatch], { concurrency: "unbounded" });
    assert.lengthOf(
      results.filter((result) => result.replayed),
      1,
    );
    assert.equal(results[0].sequence, results[1].sequence);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.isNull(projection.thread.snoozedUntil);
    assert.lengthOf(
      projection.messages.filter((message) => message.id === command.messageId),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers queued job receipts without crossing holds or changed settings", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:recover-jobs");
    const { run } = yield* seedActiveThread(threadId, RunId.make("run:recover-jobs"));
    const a = jobReceiptCommand(threadId, 5);
    const b = jobReceiptCommand(threadId, 6);
    yield* orchestrator.dispatch(a);
    yield* orchestrator.dispatch(b);
    const records = yield* projections.getThreadProjection(threadId);
    const head = records.runs.find((r) => r.userMessageId === a.messageId);
    const next = records.runs.find((r) => r.userMessageId === b.messageId);
    const message = records.messages.find((m) => m.id === a.messageId);
    assert.ok(head && next && message);
    const group = (runs: readonly OrchestrationV2Run[]) =>
      queuedJobBatch({ runs, messages: records.messages }, head, message);
    assert.isUndefined(group([head]));
    for (const change of [
      { queueHeld: true },
      { explicitQueue: true as const },
      { freshContext: true },
      { startedAt: run.requestedAt },
      { providerInstanceId: ProviderInstanceId.make("second") },
      { modelSelection: { ...modelSelection, model: "different" } },
      { modelSelection: { ...modelSelection, options: [{ id: "effort", value: "high" }] } },
    ])
      assert.isUndefined(group([head, { ...next, ...change }]));
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("jobs:interrupted"),
      type: "run.updated",
      threadId,
      runId: run.id,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", completedAt: now },
    });
    yield* orchestrator.resumeQueuedRuns;
    yield* orchestrator.resumeQueuedRuns;
    const recovered = yield* projections.getThreadProjection(threadId);
    assert.equal(
      recovered.messages.find((m) => m.id === a.messageId)?.text,
      a.text + "\n\n" + b.text,
    );
    assert.equal(recovered.runs.filter((r) => r.status === "starting").length, 1);
    assert.equal(recovered.runs.find((r) => r.id === next.id)?.status, "cancelled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("card answers precede adjacent successes and keep failures, holds and answer order", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:jobs-and-answers");
    yield* seedActiveThread(threadId, RunId.make("run:jobs-and-answers"));
    const job = (index: number) => jobReceiptCommand(threadId, index);
    const answer = (index: number) =>
      ({
        type: "message.dispatch",
        commandId: CommandId.make("server:info-answer:" + index),
        threadId,
        messageId: MessageId.make("message:info-answer:info:" + index),
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "server",
      }) as const;
    for (const input of [job(2), job(3), answer(1), job(4), answer(2)])
      yield* orchestrator.dispatch(input);
    const records = yield* projections.getThreadProjection(threadId);
    const order = (runs: readonly OrchestrationV2Run[]) =>
      queuedRunsInDeliveryOrder({ runs, messages: records.messages }).map((r) => r.userMessageId);
    assert.deepEqual(order(records.runs), [
      job(2).messageId,
      answer(1).messageId,
      answer(2).messageId,
      job(3).messageId,
      job(4).messageId,
    ]);
    for (const change of [{ queueHeld: true }, { explicitQueue: true as const }]) {
      assert.deepEqual(
        order(
          records.runs.map((r) => (r.userMessageId === job(3).messageId ? { ...r, ...change } : r)),
        ),
        [
          job(2).messageId,
          job(3).messageId,
          answer(1).messageId,
          answer(2).messageId,
          job(4).messageId,
        ],
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("dequeues consecutive job receipts once and stops at a user message", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:jobs");
    const { run } = yield* seedActiveThread(threadId, RunId.make("run:jobs"));
    const job = (index: number) => jobReceiptCommand(threadId, index);
    const handover = {
      ...job(5),
      commandId: CommandId.make("command:t3-handover:t3code-muse-0123abcd.scope"),
      messageId: MessageId.make("message:t3-handover:t3code-muse-0123abcd.scope"),
    };
    yield* orchestrator.dispatch(job(1));
    yield* orchestrator.dispatch(handover);
    yield* orchestrator.dispatch(job(2));
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("user:jobs"),
      threadId,
      messageId: MessageId.make("message:user:jobs"),
      text: "Wait",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch(job(3));
    const afterSequence = yield* eventSink.latestSequence({ threadId });
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("jobs:completed"),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    yield* eventSink.stream({ threadId, afterSequence, eventType: "run.updated" }).pipe(
      Stream.filter(
        ({ event }) => event.type === "run.updated" && event.payload.status === "starting",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
    yield* orchestrator.dispatch(job(2));
    yield* orchestrator.dispatch(job(4));
    const records = yield* projections.getThreadProjection(threadId);
    const first = records.messages.find((m) => m.id === job(1).messageId);
    assert.equal(first?.text, [job(1).text, handover.text, job(2).text].join("\n\n"));
    assert.equal(first?.notification?.outcome, "failed");
    assert.equal(first?.notification?.detail, first?.text);
    assert.equal(records.messages.filter((m) => m.id === job(2).messageId).length, 1);
    assert.deepEqual(
      records.runs.filter((r) => r.status === "queued").map((r) => r.userMessageId),
      ["message:user:jobs", job(3).messageId, job(4).messageId],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "pending model selection replaces, clears, applies after active turn, and yields to explicit message picks",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const claudeInstance = ProviderInstanceId.make("claudeAgent");
      const grokInstance = ProviderInstanceId.make("grok");
      const claudeSelection = { instanceId: claudeInstance, model: "claude-opus-5-5" };
      const grokSelection = { instanceId: grokInstance, model: "grok-4.7" };

      // 1) Busy switch queues pending, second switch replaces it, queued message without model
      //    starts on the new model when the active run completes.
      const t1 = ThreadId.make("thread:pending-apply");
      const r1 = RunId.make("run:pending-apply:1");
      const seeded1 = yield* seedActiveThread(t1, r1);

      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("pending-1"),
        threadId: t1,
        modelSelection: claudeSelection,
      });
      assert.deepEqual(
        (yield* projections.getThreadProjection(t1)).thread.pendingModelSelection,
        claudeSelection,
      );

      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("pending-2"),
        threadId: t1,
        modelSelection: grokSelection,
      });
      assert.deepEqual(
        (yield* projections.getThreadProjection(t1)).thread.pendingModelSelection,
        grokSelection,
      );

      // A queued message without modelSelection picks up the pending selection as queue tail.
      const queuedMessageId = MessageId.make("message:pending-apply:queued");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("pending-queued-send"),
        threadId: t1,
        messageId: queuedMessageId,
        text: "Next turn",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
        createdBy: "user",
        creationSource: "web",
      });
      const queuedBeforeEnd = (yield* projections.getThreadProjection(t1)).runs.find(
        (candidate) => candidate.userMessageId === queuedMessageId,
      );
      assert.equal(queuedBeforeEnd?.status, "queued");
      assert.deepEqual(queuedBeforeEnd?.modelSelection, grokSelection);

      // Complete run 1 through EventSink so handleRunUpdate applies pendingModelSelection
      // and starts the queued run on grokSelection.
      const beforeEnd1 = yield* eventSink.latestSequence({ threadId: t1 });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("pending-apply:run1-complete"),
            type: "run.updated",
            threadId: t1,
            runId: r1,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...seeded1.run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* eventSink
        .stream({ threadId: t1, afterSequence: beforeEnd1, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === queuedMessageId &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const after1 = yield* projections.getThreadProjection(t1);
      assert.deepEqual(after1.thread.modelSelection, grokSelection);
      assert.equal(after1.thread.providerInstanceId, grokInstance);
      assert.isUndefined(after1.thread.pendingModelSelection);
      const startedRun = after1.runs.find(
        (candidate) => candidate.userMessageId === queuedMessageId,
      );
      assert.equal(startedRun?.status, "starting");
      assert.deepEqual(startedRun?.modelSelection, grokSelection);

      // 2) Request equal to current selection clears pendingModelSelection.
      const t2 = ThreadId.make("thread:pending-clear");
      const r2 = RunId.make("run:pending-clear:1");
      yield* seedActiveThread(t2, r2);
      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("pending-clear:set"),
        threadId: t2,
        modelSelection: claudeSelection,
      });
      assert.deepEqual(
        (yield* projections.getThreadProjection(t2)).thread.pendingModelSelection,
        claudeSelection,
      );
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("pending-clear:reset"),
        threadId: t2,
        modelSelection,
      });
      const after2 = yield* projections.getThreadProjection(t2);
      assert.deepEqual(after2.thread.modelSelection, modelSelection);
      assert.isUndefined(after2.thread.pendingModelSelection);

      // 3) A message dispatched with its own modelSelection wins and clears pendingModelSelection.
      const t3 = ThreadId.make("thread:pending-message-wins");
      const r3 = RunId.make("run:pending-message-wins:1");
      const seeded3 = yield* seedActiveThread(t3, r3);
      yield* orchestrator.dispatch({
        type: "provider.switch",
        commandId: CommandId.make("pending-msg-wins:set"),
        threadId: t3,
        modelSelection: claudeSelection,
      });
      assert.deepEqual(
        (yield* projections.getThreadProjection(t3)).thread.pendingModelSelection,
        claudeSelection,
      );
      const explicitMessageId = MessageId.make("message:pending-msg-wins:2");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("pending-msg-wins:send"),
        threadId: t3,
        messageId: explicitMessageId,
        text: "Use Grok instead",
        attachments: [],
        modelSelection: grokSelection,
        dispatchMode: { type: "queue_after_active" },
        explicitQueue: true,
        createdBy: "user",
        creationSource: "web",
      });
      const afterExplicitQueue = yield* projections.getThreadProjection(t3);
      assert.isUndefined(afterExplicitQueue.thread.pendingModelSelection);
      const beforeEnd3 = yield* eventSink.latestSequence({ threadId: t3 });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("pending-msg-wins:run1-complete"),
            type: "run.updated",
            threadId: t3,
            runId: r3,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...seeded3.run, status: "completed", completedAt: now },
          },
        ],
      });
      yield* eventSink
        .stream({ threadId: t3, afterSequence: beforeEnd3, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === explicitMessageId &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const after3 = yield* projections.getThreadProjection(t3);
      assert.deepEqual(after3.thread.modelSelection, grokSelection);
      assert.isUndefined(after3.thread.pendingModelSelection);
      const started3 = after3.runs.find(
        (candidate) => candidate.userMessageId === explicitMessageId,
      );
      assert.deepEqual(started3?.modelSelection, grokSelection);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "pending-selection" },
            ProviderAdapterRegistry.layerFromAdapters([
              adapter,
              {
                ...adapter,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                driver: ProviderDriverKind.make("claudeAgent"),
              },
              {
                ...adapter,
                instanceId: ProviderInstanceId.make("grok"),
                driver: ProviderDriverKind.make("grok"),
              },
            ]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
    ),
);

it.effect("pending model selection deferred for background work applies once work settles", () => {
  let backgroundBusy = true;
  const bgAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
    ...adapter,
    openSession: (input) =>
      Effect.gen(function* () {
        const openedAt = yield* DateTime.now;
        return {
          instanceId,
          driver: adapter.driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready" as const,
            cwd: process.cwd(),
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: openedAt,
            updatedAt: openedAt,
            lastError: null,
          },
          events: Stream.never,
          hasPendingBackgroundWorkForThread: () => Effect.sync(() => backgroundBusy),
          ensureThread: () => Effect.die("unused"),
          resumeThread: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
          startTurn: () => Effect.die("unused"),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.die("unused"),
          respondToRuntimeRequest: () => Effect.die("unused"),
          close: () => Effect.void,
        };
      }),
  };
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:pending-bg-work");
    const sessionId = ProviderSessionId.make("session:pending-bg-work");
    const providerThreadId = ProviderThreadId.make("provider-thread:pending-bg-work");
    const claudeInstance = ProviderInstanceId.make("claudeAgent");
    const claudeSelection = { instanceId: claudeInstance, model: "claude-opus-5-5" };

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:pending-bg-work"),
      threadId,
      projectId: ProjectId.make("project:pending-bg-work"),
      title: "Background work pending switch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const opened = yield* sessionManager.open({
      threadId,
      providerSessionId: sessionId,
      modelSelection,
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      },
    });
    yield* projections.apply({
      id: EventId.make("pending-bg-work:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: opened.providerSession,
    });
    const providerThread = {
      id: providerThreadId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      providerSessionId: sessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: {
        driver: adapter.driver,
        nativeId: "native:pending-bg-work",
        strength: "strong" as const,
      },
      nativeConversationHeadRef: null,
      status: "idle" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [{ taskId: "bg-cmd-1", kind: "command" as const }],
      createdAt: now,
      updatedAt: now,
    };
    yield* projections.apply({
      id: EventId.make("pending-bg-work:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: providerThread,
    });

    // Request provider switch while background work is still running: accepted as pending.
    yield* orchestrator.dispatch({
      type: "provider.switch",
      commandId: CommandId.make("pending-bg-work:switch"),
      threadId,
      modelSelection: claudeSelection,
    });
    const whileBusy = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(whileBusy.thread.modelSelection, modelSelection);
    assert.deepEqual(whileBusy.thread.pendingModelSelection, claudeSelection);

    // A buffered provider continuation stays on the active provider and must keep pendingModelSelection.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("provider-continuation:pending-bg-work:wake"),
      threadId,
      messageId: MessageId.make("pending-bg-work:wake"),
      text: "Background activity updated",
      notification: {
        source: { kind: "background_task" },
        outcome: "updated",
        summary: "Background activity updated",
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "provider",
    });
    const afterWake = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(afterWake.thread.modelSelection, modelSelection);
    assert.deepEqual(afterWake.thread.pendingModelSelection, claudeSelection);
    const wakeRun = afterWake.runs.at(-1)!;
    assert.deepEqual(wakeRun.modelSelection, modelSelection);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("pending-bg-work:wake-done"),
          type: "run.updated",
          threadId,
          runId: wakeRun.id,
          occurredAt: now,
          payload: { ...wakeRun, status: "completed", completedAt: now },
        },
      ],
    });

    // Once background work finishes and provider-thread clears its roster, pending applies.
    const beforeSettle = yield* eventSink.latestSequence({ threadId });
    backgroundBusy = false;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("pending-bg-work:settled"),
          type: "provider-thread.updated",
          threadId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...providerThread, pendingBackgroundTasks: [] },
        },
      ],
    });
    yield* eventSink
      .stream({ threadId, afterSequence: beforeSettle, eventType: "thread.provider-switched" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "thread.provider-switched" &&
            event.payload.providerInstanceId === claudeInstance,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    const afterSettled = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(afterSettled.thread.modelSelection, claudeSelection);
    assert.equal(afterSettled.thread.providerInstanceId, claudeInstance);
    assert.isUndefined(afterSettled.thread.pendingModelSelection);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "pending-bg-work" },
          ProviderAdapterRegistry.layerFromAdapters([
            bgAdapter,
            {
              ...adapter,
              instanceId: ProviderInstanceId.make("claudeAgent"),
              driver: ProviderDriverKind.make("claudeAgent"),
            },
          ]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
  );
});

it.effect("keeps a live question's answer after the provider reports it resolved", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:live-answer-kept");
    const sessionId = ProviderSessionId.make("session:live-answer-kept");
    const requestId = RuntimeRequestId.make("request:live-answer-kept");
    const nodeId = NodeId.make("node:live-answer-kept");
    const itemId = TurnItemId.make("item:live-answer-kept");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-live-answer-kept"),
      threadId,
      projectId: ProjectId.make("project:live-answer-kept"),
      title: "Live answer kept",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: sessionId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const pendingRequest = {
      id: requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      responseCapability: { type: "live" as const, providerSessionId: sessionId },
      createdAt: now,
      resolvedAt: null,
    };
    const pendingItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request" as const,
      requestId,
      questions: [
        {
          id: "colour",
          header: "Colour",
          question: "Which colour should the button be?",
          options: [
            { label: "Red", description: "Red" },
            { label: "Green", description: "Green" },
          ],
          multiSelect: false,
        },
      ],
    };
    yield* projections.apply({
      id: EventId.make("live-answer-kept:request"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: pendingRequest,
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:node"),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("live-answer-kept:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: pendingItem,
    });
    const answers = { colour: "Green" };
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("respond-live-answer-kept"),
      threadId,
      requestId,
      answers,
      createdBy: "user",
      creationSource: "web",
    });

    // A live adapter (Pi) reports the resolution from its own copy of the request and item.
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("live-answer-kept:provider-request-resolved"),
          type: "runtime-request.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: { ...pendingRequest, status: "resolved", resolvedAt: now },
        },
        {
          id: EventId.make("live-answer-kept:provider-item-completed"),
          type: "turn-item.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: { ...pendingItem, status: "completed", completedAt: now, updatedAt: now },
        },
      ],
    });

    assert.deepEqual((yield* projections.getRuntimeRequest(threadId, requestId))?.answers, answers);
    const projection = yield* projections.getThreadProjection(threadId);
    const reply = projection.messages.find((message) => message.role === "user");
    assert.equal(reply?.text, "Which colour should the button be?\nGreen");
    assert.equal(reply?.createdBy, "user");
    assert.equal(reply?.creationSource, "web");
    assert.isTrue(
      projection.turnItems.some(
        (candidate) =>
          candidate.type === "user_message" &&
          candidate.messageId === reply?.id &&
          candidate.createdBy === "user",
      ),
    );
    const item = projection.turnItems.find((candidate) => candidate.id === itemId);
    assert.equal(item?.type, "user_input_request");
    if (item?.type === "user_input_request") {
      assert.deepEqual(item.questionAnswer?.answers, answers);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("deletes a thread without reading its finished runs' history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:delete-long-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-delete-long-history"),
      threadId,
      projectId: ProjectId.make("project:delete-long-history"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // Rows of a long-finished run; reading them fails, so a bounded delete never does.
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'old-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
      VALUES ('obsolete-tool-call', ${threadId}, 'old-run', 'old-node', 'tool_call', 'completed',
        '{"obsolete":true}')`;
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-long-history"),
      threadId,
    });
    assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("snoozes a thread without reading its finished runs or answered requests", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:snooze-long-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-snooze-long-history"),
      threadId,
      projectId: ProjectId.make("project:snooze-long-history"),
      title: "Long history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-snooze-long-history"),
      threadId,
      messageId: MessageId.make("message:snooze-long-history"),
      text: "Work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const [run] = (yield* projections.getThreadRecords(threadId, ["runs"])).runs;
    assert.isDefined(run);
    // Older than the run above; reading either row fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
        '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    const snooze = {
      type: "thread.snooze",
      commandId: CommandId.make("snooze-long-history"),
      threadId,
      snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
      snoozeReason: "test: snooze",
    } as const;
    const refused = yield* orchestrator
      .dispatch({ ...snooze, commandId: CommandId.make("snooze-running") })
      .pipe(Effect.flip);
    assert.equal(refused._tag, "OrchestratorDispatchError");
    assert.equal(refused.cause, `Thread ${threadId} has a running turn and cannot be snoozed.`);
    const now = yield* DateTime.now;
    const snapshotAt = (yield* projections.getThread(threadId)).updatedAt;
    yield* projections.apply({
      id: EventId.make("snooze-queued"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "queued" },
    });
    yield* orchestrator.dispatch({
      ...snooze,
      commandId: CommandId.make("snooze-queued-snapshot"),
      snapshotAt,
    });
    assert.isNull((yield* projections.getThread(threadId)).snoozedUntil);
    const queued = yield* orchestrator
      .dispatch({ ...snooze, commandId: CommandId.make("snooze-queued-manual") })
      .pipe(Effect.flip);
    assert.equal(queued._tag, "OrchestratorDispatchError");
    assert.equal(queued.cause, `Thread ${threadId} has a queued run and cannot be snoozed.`);
    const remaining = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    assert.equal(remaining.runs[0]?.userMessageId, run.userMessageId);
    yield* projections.apply({
      id: EventId.make("snooze-completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch(snooze);
    assert.isNotNull((yield* projections.getThread(threadId)).snoozedUntil);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("control and workspace commands do not read finished runs or answered requests", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const sourceProjectId = ProjectId.make("project:control-guards-source");
    const targetProjectId = ProjectId.make("project:control-guards-target");
    const otherInstanceId = ProviderInstanceId.make("codex-other");
    const threadId = ThreadId.make("thread:control-guards-history");
    const workspaceRoot = process.cwd();

    for (const projectId of [sourceProjectId, targetProjectId]) {
      yield* sql`INSERT INTO projection_projects (
          project_id, title, has_custom_title, workspace_root, default_model_selection_json,
          default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
          tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
        ) VALUES (
          ${projectId}, ${projectId}, 0, ${workspaceRoot}, NULL,
          'local', 0, NULL, NULL, '[]',
          '[]', NULL, NULL, ${nowIso}, ${nowIso}, NULL
        )`;
    }

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-control-guards-history"),
      threadId,
      projectId: sourceProjectId,
      title: "Control guards",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* projections.apply({
      id: EventId.make("control-guards-session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderSessionId.make("session:control-guards"),
        driver: adapter.driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: workspaceRoot,
        model: modelSelection.model,
        capabilities: {
          ...CodexProviderCapabilities,
          sessions: {
            ...CodexProviderCapabilities.sessions,
            supportsRuntimeModeSwitchInSession: false,
          },
        },
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    // Unfiltered reads decode these rows and fail.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('obsolete-request', ${threadId}, 'old-node', 'command', 'resolved',
          '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;

    yield* orchestrator.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("runtime-mode-control-guards"),
      threadId,
      runtimeMode: "approval-required",
    });
    yield* orchestrator.dispatch({
      type: "thread.tool-overrides.set",
      commandId: CommandId.make("tool-overrides-control-guards"),
      threadId,
      toolOverrides: { mcpServers: { github: true } },
    });
    assert.deepEqual((yield* projections.getThread(threadId)).toolOverrides, {
      mcpServers: { github: true },
    });
    yield* orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("model-switch-control-guards"),
      threadId,
      modelSelection: { instanceId: otherInstanceId, model: modelSelection.model },
    });
    yield* orchestrator.dispatch({
      type: "thread.workspace.move",
      commandId: CommandId.make("workspace-move-control-guards"),
      threadId,
      projectId: targetProjectId,
      worktreePath: null,
      expectedProjectId: sourceProjectId,
      expectedWorktreePath: null,
    });
    yield* orchestrator.dispatch({
      type: "thread.project.adopt-folder",
      commandId: CommandId.make("adopt-folder-control-guards"),
      threadId,
      projectId: sourceProjectId,
    });

    yield* orchestrator.dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make("handoff-control-guards"),
      threadId,
      expected: null,
      handoff: {
        state: "departing",
        handoffId: "handoff-control-guards",
        environmentId: EnvironmentId.make("environment:control-guards"),
        label: "Laptop",
      },
    });

    const updated = yield* projections.getThread(threadId);
    assert.equal(updated.runtimeMode, "approval-required");
    assert.equal(updated.handoff?.state, "departing");
    assert.equal(updated.providerInstanceId, otherInstanceId);
    assert.equal(updated.projectId, sourceProjectId);
  }).pipe(
    Effect.provide(
      makeTestLayer(undefined, adapter, {
        ...adapter,
        instanceId: ProviderInstanceId.make("codex-other"),
      }),
    ),
  ),
);

it.effect("a send to a thread with an unused fork does not read its finished runs' history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:unused-fork-source");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-unused-fork-source"),
      threadId,
      projectId: ProjectId.make("project:unused-fork"),
      title: "Fork source",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send-${name}`),
        threadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    yield* send("before-fork");
    const run = (yield* projections.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("unused-fork-source:completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork-unused"),
      sourceThreadId: threadId,
      targetThreadId: ThreadId.make("thread:unused-fork"),
      sourcePoint: { type: "run", runId: run.id },
      createdBy: "user",
      creationSource: "web",
    });
    // An attempt of a long-finished run; reading it fails, so a bounded send never does.
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'old-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}')`;
    const exit = yield* Effect.exit(send("after-fork"));
    assert.isTrue(Exit.isSuccess(exit), String(exit));
  }).pipe(Effect.provide(layerTest)),
);

/** A thread whose stable run sits below 25 failed ones. */
const forkSourceThread = Effect.fn(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const threadId = ThreadId.make("thread:fork-source");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-fork-source"),
    threadId,
    projectId: ProjectId.make("project:fork-source"),
    title: "Fork source",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("send-fork-source"),
    threadId,
    messageId: MessageId.make("message:fork-source"),
    text: "Work",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const { runs, attempts, providerThreads } = yield* projections.getThreadRecords(threadId, [
    "runs",
    "attempts",
    "providerThreads",
  ]);
  const now = yield* DateTime.now;
  const run = {
    ...runs[0]!,
    status: "completed" as const,
    checkpointId: CheckpointId.make("checkpoint:fork-source"),
    startedAt: now,
    completedAt: now,
  };
  const attempt = attempts[0]!;
  const turnId = ProviderTurnId.make("provider-turn:fork-source");
  yield* projections.apply({
    id: EventId.make("fork-source:run"),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: run,
  });
  yield* projections.apply({
    id: EventId.make("fork-source:attempt"),
    type: "run-attempt.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: { ...attempt, providerTurnId: turnId },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      ...providerThreads[0]!,
      nativeThreadRef: { driver: adapter.driver, nativeId: "native:fork", strength: "strong" },
    },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:turn"),
    type: "provider-turn.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: turnId,
      providerThreadId: attempt.providerThreadId,
      nodeId: attempt.rootNodeId,
      runAttemptId: attempt.id,
      nativeTurnRef: { driver: adapter.driver, nativeId: "native:fork-turn", strength: "strong" },
      ordinal: 3,
      status: "completed",
      startedAt: now,
      completedAt: now,
      tokenUsage: { usedTokens: 1234, updatedAt: DateTime.formatIso(now) },
    },
  });
  yield* projections.apply({
    id: EventId.make("fork-source:checkpoint"),
    type: "checkpoint.captured",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: run.checkpointId,
      threadId,
      scopeId: CheckpointScopeId.make("checkpoint-scope:fork-source"),
      runId: run.id,
      nodeId: attempt.rootNodeId,
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: run.ordinal,
      ref: CheckpointRef.make("refs/t3/fork-source"),
      status: "ready",
      files: [],
      capturedAt: now,
    },
  });
  yield* sql`WITH RECURSIVE copies(i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM copies WHERE i < 25
    )
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    SELECT 'failed-' || i, thread_id, ordinal + i, provider, 'failed', requested_at, completed_at,
      json_set(payload_json, '$.id', 'failed-' || i, '$.ordinal', ordinal + i, '$.status', 'failed')
    FROM copies, orchestration_v2_projection_runs WHERE run_id = ${run.id}`;
  return { threadId, run };
});

it.effect.each<{
  readonly from: "run" | "checkpoint" | "latest_stable";
  readonly sideChat?: boolean;
}>([{ from: "run" }, { from: "checkpoint" }, { from: "latest_stable", sideChat: true }])(
  "forks a long thread from its source run: %j",
  (scenario) => {
    const providerCalls: Array<unknown> = [];
    // The session manager returns one runtime per session id, and a slow native copy is
    // resumed on the same session object; wrapping per open would break that identity.
    const wrappedSessions = new Map<string, ProviderAdapter.ProviderAdapterSessionRuntime>();
    const layer = makeTestLayer(undefined, {
      ...liveSessionAdapter,
      openSession: (input) =>
        liveSessionAdapter.openSession(input).pipe(
          Effect.map((session) => {
            const key = String(input.providerSessionId);
            const cached = wrappedSessions.get(key);
            if (cached !== undefined) return cached;
            const wrapped: ProviderAdapter.ProviderAdapterSessionRuntime = {
              ...session,
              forkThread: (fork) =>
                Effect.sync(() => {
                  providerCalls.push({
                    forkedFromTurnId: fork.providerTurnId,
                    sourceTurnIds: fork.sourceProviderTurns?.map((turn) => turn.id),
                  });
                  return {
                    ...fork.sourceProviderThread,
                    id: ProviderThreadId.make("provider-thread:forked"),
                    appThreadId: fork.targetThreadId,
                    providerSessionId: input.providerSessionId,
                    nativeThreadRef: {
                      driver: adapter.driver,
                      nativeId: "native:forked",
                      strength: "strong" as const,
                    },
                  };
                  // A slow copy must not cost the start its idle session, nor keep other turns on the
                  // checkout from starting.
                }).pipe(
                  // Past the fork pickup's 5s wait, inside the start's overall 120s bound.
                  Effect.tap(() => TestClock.adjust("30 seconds")),
                  Effect.tap(() =>
                    withTurnStartLease("/repo", Effect.succeed("checkout free")).pipe(
                      Effect.timeoutOption("3 seconds"),
                      TestClock.withLive,
                      Effect.map((lease) => providerCalls.push(Option.getOrNull(lease))),
                    ),
                  ),
                ),
              startTurn: (turn) =>
                Effect.sync(() => {
                  providerCalls.push({
                    startedText: turn.message.text.split("\n").at(-1),
                    nativeThreadId: turn.providerThread.nativeThreadRef?.nativeId,
                  });
                }),
            };
            wrappedSessions.set(key, wrapped);
            return wrapped;
          }),
        ),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { threadId, run } = yield* forkSourceThread();
      yield* sql`INSERT INTO projection_projects (
          project_id, title, has_custom_title, workspace_root, default_thread_env_mode, auto_pull,
          scripts_json, tracked_folders_json, created_at, updated_at
        ) VALUES (
          'project:fork-source', 'Fork source', 0, '/repo', 'local', 0,
          '[]', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
      SELECT 'before-source', thread_id, provider_thread_id, node_id, 1, status,
        json_set(payload_json, '$.id', 'before-source', '$.ordinal', 1, '$.runAttemptId', NULL)
      FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${threadId}`;
      // Older than every run a fork needs, or rolled back; reading any of these fails.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('obsolete-run', ${threadId}, 0, 'codex', 'completed', '1969-01-01T00:00:00.000Z',
        '1969-01-01T00:00:00.000Z', '{"obsolete":true}'),
        ('rolled-back-run', ${threadId}, -1, 'codex', 'rolled_back', '1969-01-01T00:00:00.000Z',
        '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, status, payload_json)
      VALUES ('obsolete-attempt', ${threadId}, 'obsolete-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'completed', '{"obsolete":true}'),
        ('rolled-back-attempt', ${threadId}, 'rolled-back-run', 1, 'old-node', 'codex',
        'old-provider-thread', 'rolled_back', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
        payload_json)
      VALUES ('obsolete-turn', ${threadId}, ${run.providerThreadId}, 'old-node',
        'obsolete-attempt', 0, 'completed', '{"obsolete":true}'),
        ('rolled-back-turn', ${threadId}, ${run.providerThreadId}, 'old-node',
        'rolled-back-attempt', 2, 'completed', '{"obsolete":true}')`;
      const targetThreadId = ThreadId.make("thread:fork-target");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork-long-thread"),
        sourceThreadId: threadId,
        targetThreadId,
        sourcePoint:
          scenario.from === "run"
            ? { type: "run", runId: run.id }
            : scenario.from === "checkpoint"
              ? { type: "checkpoint", checkpointId: run.checkpointId }
              : { type: "latest_stable" },
        ...(scenario.sideChat ? { sideChat: true } : {}),
        createdBy: "user",
        creationSource: "web",
      });
      const { contextTransfers } = yield* projections.getThreadRecords(targetThreadId, [
        "contextTransfers",
      ]);
      assert.lengthOf(contextTransfers, 1);
      assert.deepInclude(contextTransfers[0]?.sourcePoint, {
        threadId,
        runId: run.id,
        checkpointId: run.checkpointId,
        providerTurnRef: {
          driver: adapter.driver,
          nativeId: "native:fork-turn",
          strength: "strong",
        },
      });
      assert.equal(contextTransfers[0]?.sourceTokenUsage?.usedTokens, 1234);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-long-fork"),
        threadId: targetThreadId,
        messageId: MessageId.make("message:long-fork"),
        text: "What changed?",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      // The source's own start is still queued; only the fork's first turn is under test.
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}`;
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      assert.deepEqual(providerCalls, [
        {
          forkedFromTurnId: "provider-turn:fork-source",
          sourceTurnIds: ["before-source", "provider-turn:fork-source"],
        },
        "checkout free",
        { startedText: "What changed?", nativeThreadId: "native:forked" },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("starts an agent pull request watch without reading runs Stop cannot have reached", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:agent-watch-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-agent-watch-history"),
      threadId,
      projectId: ProjectId.make("project:agent-watch-history"),
      title: "Agent watch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // A run cancelled before it started is never the latest executed run; reading it fails.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json,
        provider_instance_id)
      VALUES ('never-started', ${threadId}, 1, 'codex', 'cancelled', '2026-12-01T00:00:00.000Z',
        '{"obsolete":true}', 'codex')`;
    const exit = yield* Effect.exit(
      orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("agent-watch-history"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      }),
    );
    assert.isTrue(Exit.isSuccess(exit), String(exit));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "checks steering once per running attempt and tolerates nested subagents without projections",
  () => {
    const warnings: Array<unknown> = [];
    const quiescence = Quiescence.makeController();
    const markerThreadId = ThreadId.make("thread:no-projection-marker");
    const endThreadId = ThreadId.make("thread:after-usage");
    const endRead = Deferred.makeUnsafe<void>();
    let markerReads = 0;
    const layer = makeTestLayer((store) => ({
      ...store,
      getThreadRecords: (threadId, fields, filter) =>
        store.getThreadRecords(threadId, fields, filter).pipe(
          Effect.ensuring(
            threadId === endThreadId
              ? Deferred.succeed(endRead, undefined)
              : Effect.sync(() => {
                  if (threadId === markerThreadId) markerReads++;
                }),
          ),
        ),
    })).pipe(
      Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
      Layer.provideMerge(
        Logger.layer(
          [
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(message);
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-no-projection-marker"),
        threadId: markerThreadId,
        projectId: ProjectId.make("project:no-projection"),
        title: "Marker",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const runningTurn = (threadId: ThreadId, name: string) =>
        ({
          id: EventId.make(`event:no-projection:${name}`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(`provider-turn:no-projection:${name}`),
            providerThreadId: ProviderThreadId.make(`provider-thread:no-projection:${name}`),
            nodeId: NodeId.make(`node:no-projection:${name}`),
            runAttemptId: RunAttemptId.make(`attempt:no-projection:${name}`),
            nativeTurnRef: {
              driver: adapter.driver,
              nativeId: `native:${name}`,
              strength: "strong",
            },
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        }) satisfies OrchestrationV2DomainEvent;
      // Provider-run subagents started by another subagent get no thread projection.
      yield* eventSink.write({
        events: [runningTurn(ThreadId.make("thread:subagent:nested"), "nested")],
      });
      // A running turn checks for parked messages once. Repeated usage does not
      // need another queue read, but a different attempt on the same thread does.
      const marker = runningTurn(markerThreadId, "marker");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:no-projection:run"),
            type: "run.created",
            threadId: markerThreadId,
            occurredAt: now,
            payload: {
              id: RunId.make("run:marker"),
              threadId: markerThreadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: marker.payload.providerThreadId,
              userMessageId: MessageId.make("message:marker"),
              rootNodeId: marker.payload.nodeId,
              activeAttemptId: marker.payload.runAttemptId,
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          marker,
          {
            ...marker,
            id: EventId.make("event:usage"),
            payload: {
              ...marker.payload,
              tokenUsage: { usedTokens: 123, maxTokens: 1000, updatedAt: DateTime.formatIso(now) },
            },
          },
          runningTurn(markerThreadId, "replacement"),
          runningTurn(endThreadId, "end"),
        ],
      });
      yield* Deferred.await(endRead);
      yield* quiescence.awaitIdle;
      assert.equal(markerReads, 2);
      assert.deepEqual(warnings, []);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each(["cancels", "settles"] as const)(
  "keeps a parent run completed while its delivery %s",
  (step) => {
    const quiescence = Quiescence.makeController();
    const parentRead = Deferred.makeUnsafe<void>();
    const releaseRead = Deferred.makeUnsafe<void>();
    const threadId = ThreadId.make("thread:delivery-settlement-race");
    let deliveryRunId: RunId | undefined;
    const layer = makeTestLayer((store) => ({
      ...store,
      getThreadRecords: (id, fields, filter) =>
        store
          .getThreadRecords(id, fields, filter)
          .pipe(
            Effect.tap(() =>
              deliveryRunId !== undefined &&
              (step === "cancels"
                ? filter?.subagentRunIds !== undefined
                : filter?.runIds?.includes(deliveryRunId)) &&
              fields.some((field) => field === "subagents")
                ? Deferred.succeed(parentRead, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseRead)),
                  )
                : Effect.void,
            ),
          ),
    })).pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const completedAt = DateTime.add(now, { seconds: 5 });
      const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const user = { createdBy: "user", creationSource: "web" } as const;
      const message = { type: "message.dispatch", threadId, attachments: [] } as const;
      const runFor = (messageId: MessageId) =>
        projections
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === messageId)!));

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:delivery-settlement-race"),
        threadId,
        projectId: ProjectId.make("project:delivery-settlement-race"),
        title: "Parent",
        modelSelection,
        branch: null,
        worktreePath: null,
        ...modes,
        ...user,
      });
      const parentMessageId = MessageId.make("message:delivery-settlement-race:parent");
      yield* orchestrator.dispatch({
        ...message,
        ...user,
        commandId: CommandId.make("send:delivery-settlement-race:parent"),
        messageId: parentMessageId,
        text: "Delegate this",
        dispatchMode: { type: "start_immediately" },
      });
      const parent = yield* runFor(parentMessageId);
      // The second task keeps the cohort open after the first one's wake is cancelled.
      for (const name of ["finished", "running"]) {
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`delegate:delivery-settlement-race:${name}`),
          parentThreadId: threadId,
          parentRunId: parent.id,
          parentNodeId: parent.rootNodeId!,
          task: name,
          modelSelection,
          createdBy: "agent",
          creationSource: "mcp",
          ...modes,
        });
      }
      const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"]);
      const task = subagents.find((candidate) => candidate.prompt === "finished")!;
      const deliveryMessageId = MessageId.make("message:delivery-settlement-race:delivery");
      const cohort = {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: deliveryMessageId, taskIds: [task.id] },
      } as const;
      const { delegatedCompletion: _, ...parentLifecycle } = parent;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:delivery-settlement-race:running"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: now,
            payload: {
              ...parentLifecycle,
              status: "running",
              startedAt: now,
              delegatedCompletion: cohort,
            },
          },
          {
            id: EventId.make("event:delivery-settlement-race:task"),
            type: "subagent.updated",
            threadId,
            runId: parent.id,
            nodeId: task.id,
            driver: task.driver,
            occurredAt: now,
            payload: {
              ...task,
              status: "completed",
              result: "Done",
              completedAt: now,
              completionDelivery: { state: "claimed", observedByRunId: null },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        ...message,
        commandId: CommandId.make("send:delivery-settlement-race:delivery"),
        messageId: deliveryMessageId,
        text: "Task finished",
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [task.id] },
      });
      deliveryRunId = (yield* runFor(deliveryMessageId)).id;
      const cancel = yield* orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel:delivery-settlement-race"),
          threadId,
          runId: deliveryRunId,
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(parentRead);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:delivery-settlement-race:completed"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: completedAt,
            payload: { ...parentLifecycle, status: "completed", startedAt: now, completedAt },
          },
        ],
      });
      yield* Deferred.succeed(releaseRead, undefined);
      yield* Fiber.join(cancel);
      yield* quiescence.awaitIdle;

      const settled = yield* runFor(parentMessageId);
      assert.equal(settled.status, "completed");
      assert.deepEqual(settled.completedAt, completedAt);
      assert.deepEqual(settled.delegatedCompletion, { ...cohort, delivery: null });

      const nextMessageId = MessageId.make("message:delivery-settlement-race:next");
      yield* orchestrator.dispatch({
        ...message,
        ...user,
        commandId: CommandId.make("send:delivery-settlement-race:next"),
        messageId: nextMessageId,
        text: "Next message",
        dispatchMode: { type: "queue_after_active" },
      });
      assert.notEqual((yield* runFor(nextMessageId)).status, "queued");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("keeps a used side chat without reading its history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:close-used-side-chat");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-used-side-chat"),
      threadId,
      projectId: ProjectId.make("project:close-used-side-chat"),
      title: "Side chat",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // Decoding this row fails, so the used check must not read it.
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('undecodable-message', ${threadId}, 'user', 0, '2026-01-01', '2026-01-01',
        '{"obsolete":true}')`;
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("close-used-side-chat"),
      threadId,
      onlyIfUnused: true,
    });
    assert.isNull((yield* projections.getThread(threadId)).deletedAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a wake reads a delegated child's history only to join an open follow-up", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:wake-parent");
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-wake-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:wake"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-wake-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:wake-parent"),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate-wake"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Do the work",
      completionWake: "always",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const tasks = projections
      .getThreadRecords(parentThreadId, ["subagents"])
      .pipe(Effect.map(({ subagents }) => subagents));
    const original = (yield* tasks)[0]!;
    const childThreadId = original.childThreadId!;
    const closeTask = (task: typeof original) =>
      eventSink.write({
        events: [
          {
            id: EventId.make(`event:wake:close:${task.id}`),
            type: "subagent.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: { ...task, status: "completed", result: "Done", completedAt: now },
          },
        ],
      });
    // The run listener skips reconcile commands, so the run's task stays open.
    const complete = (run: OrchestrationV2Run) =>
      eventSink.write({
        commandId: CommandId.make(`command:runtime-reconcile:${run.id}`),
        events: [
          {
            id: EventId.make(`event:wake:complete:${run.id}`),
            type: "run.updated",
            threadId: childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
    const send = Effect.fnUntraced(function* (name: string, sender: "user" | "wake") {
      const { storedEvents } = yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send-${name}`),
        threadId: childThreadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(sender === "user"
          ? { createdBy: "user", creationSource: "web" }
          : {
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: "Command finished",
              },
            }),
      });
      return storedEvents
        .flatMap(({ event }) =>
          (event.type === "run.created" || event.type === "run.updated") &&
          event.threadId === childThreadId
            ? [event.payload]
            : [],
        )
        .at(-1)!;
    });
    const child = yield* projections.getThreadRecords(childThreadId, ["runs", "providerThreads"]);
    yield* complete(child.runs[0]!);
    // An old finished run; reading it fails, so a wake with nothing to join never does.
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('obsolete-run', ${childThreadId}, 0, 'codex', 'completed',
        '1969-01-01T00:00:00.000Z', '1969-01-01T00:00:00.000Z', '{"obsolete":true}')`;

    const duringOriginal = yield* send("during-original", "wake");
    assert.isUndefined(duringOriginal.delegatedTaskId);
    assert.lengthOf(yield* tasks, 1);

    yield* complete(duringOriginal);
    yield* closeTask(original);
    const first = yield* send("after-original", "wake");
    assert.isDefined(first.delegatedTaskId);
    assert.notEqual(first.delegatedTaskId, original.id);

    yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'obsolete-run'`;
    // A user send interrupts a wake still waiting to start. The command owner is already running.
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:wake:owner-running"),
          type: "run.updated",
          threadId: childThreadId,
          runId: first.id,
          occurredAt: now,
          payload: { ...first, status: "running", startedAt: now },
        },
      ],
    });
    const second = yield* send("user-follow-up", "user");
    yield* closeTask((yield* tasks).find((task) => task.id === second.delegatedTaskId)!);
    // The latest follow-up is closed, so the older open one is not joined.
    const third = yield* send("after-closed-follow-up", "wake");
    assert.lengthOf(yield* tasks, 4);
    assert.notInclude([first.delegatedTaskId, second.delegatedTaskId], third.delegatedTaskId);
    assert.equal((yield* send("joins-latest", "wake")).delegatedTaskId, third.delegatedTaskId);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:wake:held-work"),
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.providerThreads[0]!,
            pendingBackgroundTasks: [
              { taskId: "command", kind: "command", awaited: true, runId: first.id },
            ],
          },
        },
      ],
    });
    assert.equal((yield* send("joins-owner", "wake")).delegatedTaskId, first.delegatedTaskId);
    assert.lengthOf(yield* tasks, 4);
  }).pipe(Effect.provide(layerTest)),
);
it.effect.each(["thread.model-selection.set", "provider.switch"] as const)(
  "a %s pick replaces an imported session's recorded model",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`thread:imported-pick:${type}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create-imported-pick:${type}`),
        threadId,
        projectId: ProjectId.make("project:imported-pick"),
        title: "Imported session",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "system",
        creationSource: "server",
      });
      const created = yield* projections.getThreadProjection(threadId);
      yield* projections.apply({
        id: EventId.make(`imported-pick:${type}:recorded`),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: created.thread.updatedAt,
        payload: { ...created.thread, importedModelSelection: true },
      });
      assert.equal(
        (yield* projections.getThreadProjection(threadId)).thread.importedModelSelection,
        true,
      );
      // The UI and t3_thread_configure send one of these; the recorded model itself is a pick too.
      yield* orchestrator.dispatch({
        type,
        commandId: CommandId.make(`pick-imported:${type}`),
        threadId,
        modelSelection,
      });
      const picked = yield* projections.getThreadProjection(threadId);
      assert.isUndefined(picked.thread.importedModelSelection);
      assert.deepEqual(picked.thread.modelSelection, modelSelection);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("drops a steer follow-up when the message already owns its run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:steer-follow-up-already-owns-run");
    const wakeMessageId = MessageId.make("message:steer-follow-up-wake");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-steer-follow-up-owner"),
      threadId,
      projectId: ProjectId.make("project:steer-follow-up-owner"),
      title: "Steer follow-up owner",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("dispatch-wake-own-run"),
      threadId,
      messageId: wakeMessageId,
      text: "STEER_RACE_RESULT",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    const afterWake = yield* projections.getThreadProjection(threadId);
    assert.equal(afterWake.runs.length, 1);
    const wakeRun = afterWake.runs[0]!;
    assert.equal(wakeRun.userMessageId, wakeMessageId);

    // Late steer refusal after redelivery already gave the message its own run must not queue it again.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:steer-follow-up:late-refusal"),
      threadId,
      messageId: wakeMessageId,
      steerFollowUpOfRunId: wakeRun.id,
      text: "STEER_RACE_RESULT",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    const afterFollowUp = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      afterFollowUp.runs.map((run) => run.id),
      [wakeRun.id],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "redelivers a never-started failed run's message once, and not when already answered",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const createThread = (suffix: string) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-failed-start-recovery-${suffix}`),
          threadId: ThreadId.make(`thread:failed-start-recovery-${suffix}`),
          projectId: ProjectId.make(`project:failed-start-recovery-${suffix}`),
          title: "Failed start recovery",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      // The human message of a run that failed before starting is redelivered exactly once.
      const recoverThreadId = ThreadId.make("thread:failed-start-recovery-redeliver");
      yield* createThread("redeliver");
      const recoverMessageId = MessageId.make("message:failed-start-recovery-redeliver");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-failed-start-recovery-redeliver"),
        threadId: recoverThreadId,
        messageId: recoverMessageId,
        text: "Held by the breaker",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const startFailureEvent = (
        threadId: ThreadId,
        run: {
          id: RunId;
          rootNodeId: NodeId | null;
          providerInstanceId: ProviderInstanceId;
          providerThreadId: ProviderThreadId | null;
          ordinal: number;
        },
        suffix: string,
      ) => ({
        id: EventId.make(`failed-start-recovery-start-failure:${suffix}`),
        type: "turn-item.updated" as const,
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`failed-start-recovery-start-failure:${suffix}`),
          type: "error" as const,
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: run.ordinal * 100 + 50,
          status: "failed" as const,
          title: "Turn failed to start",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          failure: {
            class: "provider_error" as const,
            message: "start circuit breaker open: host red",
            code: null,
            retryable: null,
          },
        },
      });
      const recoverRun = (yield* projections.getThreadProjection(recoverThreadId)).runs.find(
        (run) => run.userMessageId === recoverMessageId,
      )!;
      assert.isNull(recoverRun.startedAt);
      const recoverAfterSeq = yield* eventSink.latestSequence({ threadId: recoverThreadId });
      yield* eventSink
        .write({
          events: [
            startFailureEvent(recoverThreadId, recoverRun, "redeliver"),
            {
              id: EventId.make("failed-start-recovery-redeliver:failed"),
              type: "run.updated",
              threadId: recoverThreadId,
              runId: recoverRun.id,
              providerInstanceId: recoverRun.providerInstanceId,
              occurredAt: now,
              payload: { ...recoverRun, status: "failed", completedAt: now },
            },
          ],
        })
        .pipe(Effect.asVoid);
      yield* eventSink.stream({ threadId: recoverThreadId, afterSequence: recoverAfterSeq }).pipe(
        Stream.filter(
          ({ event }) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.payload.userMessageId === recoverMessageId &&
            event.payload.id !== recoverRun.id,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const recovered = (yield* projections.getThreadProjection(recoverThreadId)).runs.filter(
        (run) => run.userMessageId === recoverMessageId,
      );
      assert.equal(
        recovered.length,
        2,
        `runs: ${recovered.map((run) => `${run.ordinal}:${run.status}`).join(",")}`,
      );
      assert.isTrue(recovered.some((run) => run.id !== recoverRun.id && run.status !== "failed"));

      // Already answered by a separate relay: a later started run carries identical text,
      // so the failed run's message is not replayed.
      const answeredThreadId = ThreadId.make("thread:failed-start-recovery-answered");
      yield* createThread("answered");
      const answeredMessageId = MessageId.make("message:failed-start-recovery-answered");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-failed-start-recovery-answered-first"),
        threadId: answeredThreadId,
        messageId: answeredMessageId,
        text: "Same request twice",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const relayMessageId = MessageId.make("message:failed-start-recovery-answered-relay");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-failed-start-recovery-answered-relay"),
        threadId: answeredThreadId,
        messageId: relayMessageId,
        text: "Same request twice",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const beforeAnswer = yield* projections.getThreadProjection(answeredThreadId);
      const answeredRun = beforeAnswer.runs.find((run) => run.userMessageId === answeredMessageId)!;
      const relayRun = beforeAnswer.runs.find((run) => run.userMessageId === relayMessageId)!;
      // The relay run is the one that answered: it started before the first run failed.
      yield* eventSink
        .write({
          events: [
            {
              id: EventId.make("failed-start-recovery-answered:relay-started"),
              type: "run.updated",
              threadId: answeredThreadId,
              runId: relayRun.id,
              providerInstanceId: relayRun.providerInstanceId,
              occurredAt: now,
              payload: { ...relayRun, startedAt: now },
            },
          ],
        })
        .pipe(Effect.asVoid);
      const answeredAfterSeq = yield* eventSink.latestSequence({ threadId: answeredThreadId });
      yield* eventSink
        .write({
          events: [
            startFailureEvent(answeredThreadId, answeredRun, "answered"),
            {
              id: EventId.make("failed-start-recovery-answered:failed"),
              type: "run.updated",
              threadId: answeredThreadId,
              runId: answeredRun.id,
              providerInstanceId: answeredRun.providerInstanceId,
              occurredAt: now,
              payload: { ...answeredRun, status: "failed", completedAt: now },
            },
          ],
        })
        .pipe(Effect.asVoid);
      // The settle re-decides the queued relay run (hold or start) after the recovery
      // decision; draining on its next update means that decision has been made.
      yield* eventSink
        .stream({
          threadId: answeredThreadId,
          afterSequence: answeredAfterSeq,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.id === relayRun.id,
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      const afterAnswer = yield* projections.getThreadProjection(answeredThreadId);
      assert.deepEqual(
        afterAnswer.runs
          .filter((run) => run.userMessageId === answeredMessageId)
          .map((run) => run.id),
        [answeredRun.id],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "releases a held followsThreadSelection run behind an oversized prompt when the thread moves instances",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const claudeInstance = ProviderInstanceId.make("claudeAgent");
      const claudeSelection = { instanceId: claudeInstance, model: "claude-opus-5-5" };
      const now = yield* DateTime.now;

      const setupOversizedHeld = Effect.fn("setupOversizedHeld")(function* (suffix: string) {
        const threadId = ThreadId.make(`thread:oversized-release:${suffix}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create-oversized-${suffix}`),
          threadId,
          projectId: ProjectId.make(`project:oversized-release:${suffix}`),
          title: `Oversized release ${suffix}`,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`dispatch-oversized-active-${suffix}`),
          threadId,
          messageId: MessageId.make(`message:oversized-active:${suffix}`),
          text: "First turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const queuedMessageId = MessageId.make(`message:oversized-queued:${suffix}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`dispatch-oversized-queued-${suffix}`),
          threadId,
          messageId: queuedMessageId,
          text: "Queued follow-up",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const beforeFail = yield* projections.getThreadProjection(threadId);
        const activeRun = beforeFail.runs.find((run) => run.status === "starting")!;
        const queuedMessage = beforeFail.messages.find((msg) => msg.id === queuedMessageId)!;
        assert.isTrue(queuedMessage.followsThreadSelection);

        const afterSeq = yield* eventSink.latestSequence({ threadId });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`oversized-error:${suffix}`),
              type: "turn-item.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId!,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`oversized-error:${suffix}`),
                type: "error",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: activeRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: activeRun.ordinal * 100 + 50,
                status: "failed",
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "provider_error",
                  message: "Request too large.",
                  code: "api_error_413",
                  retryable: null,
                },
              },
            },
            {
              id: EventId.make(`oversized-failed:${suffix}`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: { ...activeRun, status: "failed", completedAt: now },
            },
          ],
        });
        yield* eventSink
          .stream({ threadId, afterSequence: afterSeq, eventType: "run.updated" })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === queuedMessageId &&
                event.payload.queueHeld === true,
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        return { threadId, queuedMessageId };
      });

      // Thread 1 stays on the oversized instance; a buffered wake completing must leave its queued run held.
      const same = yield* setupOversizedHeld("same");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("provider-continuation:oversized-same-wake"),
        threadId: same.threadId,
        messageId: MessageId.make("message:oversized-same-wake"),
        text: "Background wake",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Background wake",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
      const sameWakeRun = (yield* projections.getThreadProjection(same.threadId)).runs.find(
        (run) => run.status === "starting",
      )!;

      // Thread 2 moves to another instance; a completed run there releases its following run
      // without releasing a run explicitly pinned to the oversized instance.
      const switched = yield* setupOversizedHeld("switched");
      const pinnedMessageId = MessageId.make("message:oversized-switched-pinned");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-oversized-switched-pinned"),
        threadId: switched.threadId,
        messageId: pinnedMessageId,
        text: "Pinned follow-up",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-oversized-switched-move"),
        threadId: switched.threadId,
        messageId: MessageId.make("message:oversized-switched-move"),
        text: "Move to another instance",
        attachments: [],
        modelSelection: claudeSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const switchedBeforeComplete = yield* projections.getThreadProjection(switched.threadId);
      const switchedActiveRun = switchedBeforeComplete.runs.find(
        (run) => run.status === "starting",
      )!;
      assert.deepEqual(switchedActiveRun.modelSelection, claudeSelection);
      assert.isTrue(
        switchedBeforeComplete.runs.find((run) => run.userMessageId === switched.queuedMessageId)
          ?.queueHeld,
      );
      assert.isTrue(
        switchedBeforeComplete.runs.find((run) => run.userMessageId === pinnedMessageId)?.queueHeld,
      );

      // Complete same-instance wake first; the single sequential completion listener processes it
      // before switchedActiveRun's completion below.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("oversized-same-wake-done"),
            type: "run.updated",
            threadId: same.threadId,
            runId: sameWakeRun.id,
            providerInstanceId: sameWakeRun.providerInstanceId,
            occurredAt: now,
            payload: { ...sameWakeRun, status: "completed", completedAt: now },
          },
        ],
      });

      const beforeSwitchedComplete = yield* eventSink.latestSequence({
        threadId: switched.threadId,
      });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("oversized-switched-move-done"),
            type: "run.updated",
            threadId: switched.threadId,
            runId: switchedActiveRun.id,
            providerInstanceId: switchedActiveRun.providerInstanceId,
            occurredAt: now,
            payload: { ...switchedActiveRun, status: "completed", completedAt: now },
          },
        ],
      });
      yield* eventSink
        .stream({
          threadId: switched.threadId,
          afterSequence: beforeSwitchedComplete,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === switched.queuedMessageId &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );

      const switchedAfter = yield* projections.getThreadProjection(switched.threadId);
      const releasedRun = switchedAfter.runs.find(
        (run) => run.userMessageId === switched.queuedMessageId,
      )!;
      assert.equal(releasedRun.status, "starting");
      assert.deepEqual(releasedRun.modelSelection, claudeSelection);
      const pinnedRun = switchedAfter.runs.find((run) => run.userMessageId === pinnedMessageId)!;
      assert.equal(pinnedRun.status, "queued");
      assert.isTrue(pinnedRun.queueHeld);

      const sameAfter = yield* projections.getThreadProjection(same.threadId);
      const sameQueuedRun = sameAfter.runs.find(
        (run) => run.userMessageId === same.queuedMessageId,
      )!;
      assert.equal(sameQueuedRun.status, "queued");
      assert.isTrue(sameQueuedRun.queueHeld);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "oversized-release" },
            ProviderAdapterRegistry.layerFromAdapters([
              adapter,
              {
                ...adapter,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                driver: ProviderDriverKind.make("claudeAgent"),
              },
            ]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
    ),
);

// state:agent.session=idle,running
it.effect(
  "reconciles stale provider-native subagents on later run completion while preserving live background waits",
  () => {
    let backgroundBusy = true;
    const observedProbeOptions: Array<{ readonly includeSubagents?: boolean } | undefined> = [];
    const probeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
          const openedAt = yield* DateTime.now;
          return {
            instanceId,
            driver: adapter.driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver: adapter.driver,
              providerInstanceId: instanceId,
              status: "ready" as const,
              cwd: process.cwd(),
              model: modelSelection.model,
              capabilities: CodexProviderCapabilities,
              createdAt: openedAt,
              updatedAt: openedAt,
              lastError: null,
            },
            events: Stream.never,
            hasPendingBackgroundWorkForThread: (_providerThread, options) =>
              Effect.sync(() => {
                observedProbeOptions.push(options);
                return backgroundBusy;
              }),
            ensureThread: () => Effect.die("unused"),
            resumeThread: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
            startTurn: () => Effect.die("unused"),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.die("unused"),
            respondToRuntimeRequest: () => Effect.die("unused"),
            close: () => Effect.void,
          };
        }),
    };
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const earlier = DateTime.subtract(now, { minutes: 5 });
      const threadId = ThreadId.make("thread:stale-native-reconcile");
      const childThreadId = ThreadId.make("thread:stale-native-child");
      const sessionId = ProviderSessionId.make("session:stale-native-reconcile");
      const providerThreadId = ProviderThreadId.make("provider-thread:stale-native-reconcile");
      const run1Id = RunId.make("run:stale-native:1");
      const run2Id = RunId.make("run:stale-native:2");
      const run1NodeId = NodeId.make("node:stale-native:root:1");
      const staleNativeId = NodeId.make("node:stale-native:subagent:1");
      const appOwnedId = NodeId.make("node:stale-native:app-owned:1");
      const currentRunNativeId = NodeId.make("node:stale-native:current-run:3");
      const importedRunlessId = NodeId.make("node:stale-native:runless:0");
      const childRootNodeId = NodeId.make("node:stale-native:child-root");
      const childTurnId = ProviderTurnId.make("provider-turn:stale-native:child");
      const run1TurnId = ProviderTurnId.make("provider-turn:stale-native:1");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:stale-native-parent"),
        threadId,
        projectId: ProjectId.make("project:stale-native"),
        title: "Stale native parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:stale-native-child"),
        threadId: childThreadId,
        projectId: ProjectId.make("project:stale-native"),
        title: "Stale native child",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "provider",
      });

      const opened = yield* sessionManager.open({
        threadId,
        providerSessionId: sessionId,
        modelSelection,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        },
      });
      const providerThread = {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver: adapter.driver,
          nativeId: "native:stale-native-reconcile",
          strength: "strong" as const,
        },
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: earlier,
        updatedAt: earlier,
      };
      const baseRun = {
        threadId,
        providerInstanceId: instanceId,
        providerThreadId,
        modelSelection,
        activeAttemptId: null,
        requestedAt: earlier,
        startedAt: earlier,
        completedAt: earlier,
        checkpointId: null,
        contextHandoffId: null,
      };
      const run2 = {
        ...baseRun,
        id: run2Id,
        ordinal: 2,
        userMessageId: MessageId.make("msg:stale-native:2"),
        rootNodeId: NodeId.make("node:stale-native:root:2"),
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("stale-native:session"),
            type: "provider-session.attached",
            threadId,
            occurredAt: earlier,
            payload: opened.providerSession,
          },
          {
            id: EventId.make("stale-native:pt"),
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: instanceId,
            occurredAt: earlier,
            payload: providerThread,
          },
          {
            id: EventId.make("stale-native:run1"),
            type: "run.updated",
            threadId,
            runId: run1Id,
            providerInstanceId: instanceId,
            occurredAt: earlier,
            payload: {
              ...baseRun,
              id: run1Id,
              ordinal: 1,
              userMessageId: MessageId.make("msg:stale-native:1"),
              rootNodeId: run1NodeId,
              status: "completed",
            },
          },
          {
            id: EventId.make("stale-native:run2"),
            type: "run.updated",
            threadId,
            runId: run2Id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: run2,
          },
          {
            id: EventId.make("stale-native:node:1"),
            type: "node.updated",
            threadId,
            runId: run1Id,
            nodeId: staleNativeId,
            providerInstanceId: instanceId,
            occurredAt: earlier,
            payload: {
              id: staleNativeId,
              threadId,
              runId: run1Id,
              parentNodeId: run1NodeId,
              rootNodeId: run1NodeId,
              kind: "subagent",
              status: "running",
              countsForRun: false,
              providerThreadId,
              providerTurnId: run1TurnId,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: earlier,
              completedAt: null,
            },
          },
          {
            id: EventId.make("stale-native:subagent:1"),
            type: "subagent.updated",
            threadId,
            runId: run1Id,
            nodeId: staleNativeId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            occurredAt: earlier,
            payload: {
              id: staleNativeId,
              threadId,
              runId: run1Id,
              parentNodeId: run1NodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: adapter.driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: null,
              prompt: "check cause c1",
              title: "Cause c1",
              model: null,
              status: "running",
              result: null,
              startedAt: earlier,
              completedAt: null,
              updatedAt: earlier,
            },
          },
          {
            id: EventId.make("stale-native:item:1"),
            type: "turn-item.updated",
            threadId,
            runId: run1Id,
            nodeId: staleNativeId,
            providerInstanceId: instanceId,
            occurredAt: earlier,
            payload: {
              id: TurnItemId.make("turn-item:stale-native:1"),
              type: "subagent",
              threadId,
              runId: run1Id,
              nodeId: staleNativeId,
              subagentId: staleNativeId,
              origin: "provider_native",
              driver: adapter.driver,
              providerInstanceId: instanceId,
              providerThreadId,
              providerTurnId: run1TurnId,
              childThreadId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              prompt: "check cause c1",
              title: "Cause c1",
              status: "running",
              result: null,
              startedAt: earlier,
              completedAt: null,
              updatedAt: earlier,
            },
          },
          {
            id: EventId.make("stale-native:child-root-node"),
            type: "node.updated",
            threadId: childThreadId,
            nodeId: childRootNodeId,
            providerInstanceId: instanceId,
            occurredAt: earlier,
            payload: {
              id: childRootNodeId,
              threadId: childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: childRootNodeId,
              kind: "root_turn",
              status: "running",
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: childTurnId,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: earlier,
              completedAt: null,
            },
          },
          {
            id: EventId.make("stale-native:app-owned:1"),
            type: "subagent.updated",
            threadId,
            runId: run1Id,
            nodeId: appOwnedId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            occurredAt: earlier,
            payload: {
              id: appOwnedId,
              threadId,
              runId: run1Id,
              parentNodeId: run1NodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver: adapter.driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "delegated child",
              title: "Delegated",
              model: null,
              status: "running",
              result: null,
              startedAt: earlier,
              completedAt: null,
              updatedAt: earlier,
            },
          },
          {
            id: EventId.make("stale-native:runless:0"),
            type: "subagent.updated",
            threadId,
            nodeId: importedRunlessId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            occurredAt: earlier,
            payload: {
              id: importedRunlessId,
              threadId,
              runId: null,
              parentNodeId: run1NodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: adapter.driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "imported native",
              title: "Cause c4",
              model: null,
              status: "running",
              result: null,
              startedAt: earlier,
              completedAt: null,
              updatedAt: earlier,
            },
          },
        ],
      });

      // Queue turn 3 behind turn 2 so its transition to starting proves run 2's handler finished.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("stale-native:queue-3"),
        threadId,
        messageId: MessageId.make("msg:stale-native:3"),
        text: "turn 3",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const queuedRun3 = (yield* projections.getThreadProjection(threadId)).runs.find(
        (r) => r.status === "queued",
      )!;
      const run3Id = queuedRun3.id;

      // Turn 2 completes while the live session still reports background subagent work: preserve.
      const beforeRun2End = yield* eventSink.latestSequence({ threadId });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("stale-native:run2-done"),
            type: "run.updated",
            threadId,
            runId: run2Id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run2, status: "completed", completedAt: now },
          },
        ],
      });
      yield* eventSink
        .stream({ threadId, afterSequence: beforeRun2End, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === run3Id &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      assert.isTrue(observedProbeOptions.some((opts) => opts?.includeSubagents === true));
      const whileBusy = yield* projections.getThreadProjection(threadId);
      assert.equal(whileBusy.subagents.find((s) => s.id === staleNativeId)?.status, "running");
      assert.equal(whileBusy.subagents.find((s) => s.id === importedRunlessId)?.status, "running");

      // Attach a native subagent owned by run 3 itself, then finish run 3 with no live work.
      const run3Started = whileBusy.runs.find((r) => r.id === run3Id)!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("stale-native:current-run:3"),
            type: "subagent.updated",
            threadId,
            runId: run3Id,
            nodeId: currentRunNativeId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: currentRunNativeId,
              threadId,
              runId: run3Id,
              parentNodeId: run3Started.rootNodeId!,
              origin: "provider_native",
              createdBy: "agent",
              driver: adapter.driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "just launched in run 3",
              title: "Current run task",
              model: null,
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
        ],
      });

      backgroundBusy = false;
      const beforeRun3End = yield* eventSink.latestSequence({ threadId });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("stale-native:run3-done"),
            type: "run.updated",
            threadId,
            runId: run3Id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run3Started, status: "completed", completedAt: now },
          },
        ],
      });
      yield* eventSink
        .stream({ threadId, afterSequence: beforeRun3End, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === staleNativeId &&
              event.payload.status === "interrupted",
          ),
          Stream.take(1),
          Stream.runDrain,
        );

      const afterClear = yield* projections.getThreadProjection(threadId);
      assert.equal(afterClear.subagents.find((s) => s.id === staleNativeId)?.status, "interrupted");
      assert.equal(afterClear.nodes.find((n) => n.id === staleNativeId)?.status, "interrupted");
      assert.equal(
        afterClear.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === staleNativeId,
        )?.status,
        "interrupted",
      );
      assert.equal(
        afterClear.subagents.find((s) => s.id === importedRunlessId)?.status,
        "interrupted",
      );
      assert.equal(afterClear.subagents.find((s) => s.id === appOwnedId)?.status, "running");
      assert.equal(
        afterClear.subagents.find((s) => s.id === currentRunNativeId)?.status,
        "running",
      );

      const childAfter = yield* projections.getThreadProjection(childThreadId);
      assert.equal(childAfter.nodes.find((n) => n.id === childRootNodeId)?.status, "interrupted");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "stale-native-reconcile" },
            ProviderAdapterRegistry.layerFromAdapters([probeAdapter]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
    );
  },
);
