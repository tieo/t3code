import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ModelChainEntry } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { hydrateCachedProvider } from "../provider/providerStatusCache.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
} from "./Orchestrator.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import { delegateLimitHold } from "./DelegatedLimitWait.ts";
import { seatFailureCommands, seatMoveCommands } from "./UsageLimitRecoveryWorker.ts";

const stubNoticeDeps = Layer.mergeAll(
  Layer.mock(EventSink.EventSinkV2)({}),
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
);

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
      modelChain: [],
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ProviderRegistry.layerEmpty,
      ServerSettings.layerTest(settings),
      IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate & {
    readonly latestRunModel: string;
  } = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunModel: "test-model",
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(Scheduler.Scheduler, {
                  register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                    Effect.gen(function* () {
                      const context = yield* Effect.context<R>();
                      sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                    }),
                }),
                IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
              ),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(
                    DateTime.add(now, { minutes: cancel === "never" ? 3 : 1 }),
                  ),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            // state:agent.session=queued,resumed
            yield* TestClock.adjust("120 seconds");
            yield* Fiber.join(start);
            const waiting = siblings.find((item) => item.id !== task.id)!;
            const pending = yield* orchestrator.getThreadProjection(waiting.childThreadId!);
            assert.equal(pending.runs[0]?.status, "starting");
            assert.equal(pending.runs[0]?.startDeferral?.reason, "concurrency_cap");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* TestClock.adjust("1 minute");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

describe("seatMoveCommands", () => {
  const failedOn = ProviderInstanceId.make("claude-a");
  const window = (usedPercent: number, extra: Partial<ServerProviderUsageWindow> = {}) =>
    ({
      id: `w-${usedPercent}-${extra.windowDurationMins ?? 300}`,
      kind: "session",
      label: "Session",
      usedPercent,
      windowDurationMins: 300,
      ...extra,
    }) satisfies ServerProviderUsageWindow;
  const provider = (
    instanceId: string,
    windows: ReadonlyArray<ServerProviderUsageWindow> | null,
    extra: Partial<ServerProvider> = {},
  ) =>
    ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [
        { slug: "claude-opus", name: "Opus", isCustom: false },
        { slug: "claude-haiku", name: "Haiku", isCustom: false, isDefault: true },
      ],
      ...(windows === null
        ? {}
        : { usageLimits: { checkedAt: "2026-10-19T11:59:00.000Z", windows } }),
      ...extra,
    }) as unknown as ServerProvider;
  // Failed an hour ago; its reset is three hours ahead, past the default wait window.
  const thread = failedThread(HOUR_MS, -3 * HOUR_MS);
  const moveOn = { move: true, waitForResetMs: HOUR_MS };
  const context = (
    extra: Partial<ProjectionStore.ProjectionSeatMoveContext> = {},
  ): ProjectionStore.ProjectionSeatMoveContext => ({
    failedInstanceId: failedOn,
    currentModelSelection: { instanceId: failedOn, model: "claude-opus" },
    limitedInstances: [{ instanceId: failedOn, resetAt: thread.usageLimitResetAt! }],
    ...extra,
  });
  const source = provider("claude-a", [window(100)]);
  const groups: ReadonlyMap<string, string> = new Map(
    ["claude-a", "claude-b", "claude-c", "claude-d"].map((id) => [id, "personal"] as const),
  );
  const switchTarget = (commands: ReadonlyArray<OrchestrationV2Command> | null) => {
    const command = commands?.[0];
    return command?.type === "provider.switch" ? command.modelSelection : undefined;
  };

  it("never moves to a seat that cannot run, and waits when none of the others can", () => {
    const refused = {
      status: "error" as const,
      availability: "unavailable" as const,
      unavailableReason: "Access is disabled for this account.",
    };
    const unavailable = provider("claude-b", [window(10)], refused);
    assert.deepStrictEqual(
      switchTarget(
        seatMoveCommands(
          thread,
          context(),
          [source, unavailable, provider("claude-c", [window(50)])],
          nowMs,
          groups,
          moveOn,
        ),
      ),
      { instanceId: ProviderInstanceId.make("claude-c"), model: "claude-opus" },
    );
    assert.isNull(
      seatMoveCommands(
        thread,
        context(),
        [source, unavailable, provider("claude-c", [window(10)], { status: "error" })],
        nowMs,
        groups,
        moveOn,
      ),
    );
  });

  it("stays put without another instance", () => {
    assert.isNull(seatMoveCommands(thread, context(), [source], nowMs, groups, moveOn));
  });

  it("pauses an Astra thread out of quota instead of walking the chain", () => {
    const astra = { ...source.models[0]!, slug: "gpt-6.3-astra" };
    const codex = ProviderDriverKind.make("codex");
    const failedSeat = provider("astra-primary", [window(100)], { driver: codex, models: [astra] });
    const otherSeat = provider("astra-other", [window(10)], { driver: codex, models: [astra] });
    const providers = [failedSeat, otherSeat, provider("claude-b", [window(10)])];
    const personal = new Map(providers.map((seat) => [seat.instanceId, "personal"]));
    const astraContext = context({
      failedInstanceId: failedSeat.instanceId,
      failedModel: astra.slug,
      currentModelSelection: { instanceId: failedSeat.instanceId, model: astra.slug },
      limitedInstances: [
        {
          instanceId: failedSeat.instanceId,
          model: astra.slug,
          resetAt: thread.usageLimitResetAt!,
        },
      ],
    });
    const rule = {
      ...moveOn,
      chain: [
        { driver: codex, model: astra.slug, seatGroup: "personal" },
        {
          driver: ProviderDriverKind.make("claudeAgent"),
          model: "claude-opus",
          seatGroup: "personal",
        },
      ],
      tryOtherSeats: true,
    };
    // Out of quota on Astra: no seat move and no chain walk; it waits for its reset.
    assert.isNull(seatMoveCommands(thread, astraContext, providers, nowMs, personal, rule));
    // Control: the reset passed and its own seat has room, so it continues
    // on Astra itself (a continue, never a switch).
    const freed = provider("astra-primary", [window(10)], { driver: codex, models: [astra] });
    const passedThread = { ...thread, usageLimitResetAt: "2026-10-19T11:00:00.000Z" };
    const commands = seatMoveCommands(
      passedThread,
      { ...astraContext, limitedInstances: [] },
      [freed, ...providers.slice(1)],
      nowMs,
      personal,
      rule,
    );
    assert.isNotNull(commands);
    assert.isUndefined(switchTarget(commands));
  });

  it("only sends configured models to a restricted gateway after a seat fails", () => {
    const opus = { ...source.models[0]!, slug: "claude-opus-5-5" };
    const gemini = { ...source.models[1]!, slug: "gemini-web-auto", isCustom: true };
    const gateway = provider("gemini-claude", null, { models: [opus, gemini] });
    const configuredGateway = { ...gateway, models: [gemini], modelAllowlist: [gemini.slug] };
    const cachedGateway = hydrateCachedProvider({
      cachedProvider: gateway,
      fallbackProvider: configuredGateway,
    });
    const refreshedGateway = ProviderRegistry.mergeProviderSnapshot(gateway, {
      ...configuredGateway,
      modelsIncomplete: true,
    });
    const failed = { ...thread, lastErrorClass: "seat_unavailable" as const };
    const current = context({
      currentModelSelection: { instanceId: failedOn, model: opus.slug },
      failedModel: opus.slug,
    });
    const sameGroup = new Map([...groups, [gateway.instanceId, "personal"]]);
    for (const snapshot of [cachedGateway, refreshedGateway]) {
      const providers = [{ ...source, models: [opus] }, snapshot];
      assert.deepStrictEqual(
        seatFailureCommands(failed, current, providers, nowMs, sameGroup, moveOn),
        { type: "exhausted" },
      );
      const plan = seatFailureCommands(failed, current, providers, nowMs, sameGroup, {
        ...moveOn,
        chain: [{ driver: gateway.driver, model: gemini.slug, seatGroup: "personal" }],
      });
      assert.deepStrictEqual(plan?.type === "continue" && switchTarget(plan.commands), {
        instanceId: gateway.instanceId,
        model: gemini.slug,
      });
    }
  });

  it("can pick the gateway outside the model order when both Sol seats are limited", () => {
    const sol = { ...source.models[0]!, slug: "gpt-6.2-sol" };
    const gemini = { ...source.models[0]!, slug: "gemini-web-auto", isCustom: true };
    const codex = ProviderDriverKind.make("codex");
    const failedSeat = provider("sol-primary", [window(100)], { driver: codex, models: [sol] });
    const otherSol = provider("sol-alternate", [window(20)], { driver: codex, models: [sol] });
    const gateway = provider("gateway", null, { models: [gemini], modelAllowlist: [gemini.slug] });
    const providers = [failedSeat, otherSol, gateway];
    const personal = new Map(providers.map((seat) => [seat.instanceId, "personal"]));
    const limitContext = context({
      failedInstanceId: failedSeat.instanceId,
      failedModel: sol.slug,
      currentModelSelection: { instanceId: failedSeat.instanceId, model: sol.slug },
      limitedInstances: [
        { instanceId: otherSol.instanceId, model: sol.slug, resetAt: thread.usageLimitResetAt! },
      ],
      runtimeMode: "full-access",
    });
    const rule = {
      ...moveOn,
      chain: [
        {
          driver: ProviderDriverKind.make("claudeAgent"),
          model: "claude-opus-5-5",
          seatGroup: "personal",
        },
        {
          driver: ProviderDriverKind.make("antigravity"),
          model: "claude-opus-5-5",
          seatGroup: "personal",
        },
        { driver: codex, model: sol.slug, seatGroup: "personal" },
        {
          driver: ProviderDriverKind.make("antigravity"),
          model: "gemini-4-neon",
          seatGroup: "personal",
        },
      ],
      tryOtherSeats: true,
    };
    assert.deepStrictEqual(
      switchTarget(seatMoveCommands(thread, limitContext, providers, nowMs, personal, rule)),
      { instanceId: gateway.instanceId, model: gemini.slug },
    );
    assert.isNull(
      seatMoveCommands(thread, limitContext, providers, nowMs, personal, {
        ...rule,
        tryOtherSeats: false,
      }),
    );
    assert.deepStrictEqual(
      switchTarget(
        seatMoveCommands(
          thread,
          { ...limitContext, limitedInstances: [] },
          providers,
          nowMs,
          personal,
          rule,
        ),
      ),
      { instanceId: otherSol.instanceId, model: sol.slug },
    );
  });

  it("moves only between instances of the failed instance's group", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    // A seat without a group never moves, nor takes a thread.
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, new Map(), moveOn));
    assert.isNull(
      seatMoveCommands(
        thread,
        context(),
        providers,
        nowMs,
        new Map([["claude-a", "personal"]]),
        moveOn,
      ),
    );
    // A work seat with room never takes a personal thread.
    assert.isNull(
      seatMoveCommands(
        thread,
        context(),
        providers,
        nowMs,
        new Map([
          ["claude-a", "personal"],
          ["claude-b", "work"],
        ]),
        moveOn,
      ),
    );
    assert.isNotNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("keeps a thread of a seat without a group on that seat, down the chain and when it dies", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    const chainOn = {
      ...moveOn,
      chain: [{ driver: source.driver, model: "claude-haiku" }],
      tryOtherSeats: true,
    };
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, new Map(), chainOn));
    const failed = { ...thread, lastErrorClass: "seat_unavailable" as const };
    assert.deepStrictEqual(
      seatFailureCommands(failed, context(), providers, nowMs, new Map(), chainOn),
      { type: "exhausted" },
    );
    // Its own other model, on its own seat, is no seat move.
    const roomOnHaiku = context({
      failedModel: "claude-opus",
      limitedInstances: [
        { instanceId: failedOn, model: "claude-opus", resetAt: thread.usageLimitResetAt! },
      ],
    });
    const haikuFree = provider("claude-a", [
      window(100, { modelIds: ["claude-opus"] }),
      window(5, { modelIds: ["claude-haiku"] }),
    ]);
    assert.deepStrictEqual(
      switchTarget(
        seatMoveCommands(
          thread,
          roomOnHaiku,
          [haikuFree, providers[1]!],
          nowMs,
          new Map(),
          chainOn,
        ),
      ),
      { instanceId: ProviderInstanceId.make("claude-a"), model: "claude-haiku" },
    );
  });

  it("never moves to an instance that is itself limited", () => {
    const providers = [
      source,
      provider("claude-b", [
        window(40),
        window(100, { kind: "weekly", windowDurationMins: 10080 }),
      ]),
    ];
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("takes a seat whose readings cannot tell only when no seat's readings show room", () => {
    const unknowns = [
      provider("claude-b", null),
      provider("claude-b", []),
      provider("claude-b", [window(10)], {
        usageLimits: {
          checkedAt: "2026-10-19T11:59:00.000Z",
          windows: [window(10)],
          unavailable: { reason: "probeFailed" },
        },
      }),
      // Readings older than 15 minutes may predate a reset or a cap raise.
      provider("claude-b", [window(10)], {
        usageLimits: { checkedAt: "2026-10-19T11:00:00.000Z", windows: [window(10)] },
      }),
      // Readings taken before a window reset that has since passed.
      provider("claude-b", [window(10, { resetsAt: "2026-10-19T11:58:00.000Z" })]),
    ];
    for (const unknown of unknowns) {
      assert.equal(
        switchTarget(seatMoveCommands(thread, context(), [source, unknown], nowMs, groups, moveOn))
          ?.instanceId,
        "claude-b",
      );
      assert.equal(
        switchTarget(
          seatMoveCommands(
            thread,
            context(),
            [source, unknown, provider("claude-c", [window(95)])],
            nowMs,
            groups,
            moveOn,
          ),
        )?.instanceId,
        "claude-c",
      );
    }
  });

  it("picks the instance with the most room in its fullest window, same model", () => {
    const providers = [
      source,
      // Little used weekly, but its session window is nearly full.
      provider("claude-b", [window(90), window(5, { kind: "weekly", windowDurationMins: 10080 })]),
      provider("claude-c", [window(30), window(80, { kind: "weekly", windowDurationMins: 10080 })]),
    ];
    const commands = seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn);
    assert.deepStrictEqual(switchTarget(commands), {
      instanceId: ProviderInstanceId.make("claude-c"),
      model: "claude-opus",
    });
    // Planned from the failed selection: a pick the user made since refuses it.
    const move = commands?.[0];
    assert.deepStrictEqual(
      move?.type === "provider.switch" ? move.expectedModelSelection : undefined,
      context().currentModelSelection,
    );
    const resume = commands?.[1];
    assert.equal(resume?.type, "message.dispatch");
    if (resume?.type === "message.dispatch") {
      assert.equal(resume.manualContinuationOfRunId, thread.latestRunId);
      assert.equal(resume.text, "Continue where you left off.");
      assert.equal(resume.createdBy, "agent");
      assert.equal(resume.creationSource, "server");
    }
    // A re-sweep of the same failure issues the same command ids.
    assert.deepStrictEqual(
      seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn),
      commands,
    );
  });

  it("reads a window of unnamed models as metering every model, and providerIds as scoping", () => {
    // An aggregate of per-model spend at 100 % may be the one model the thread uses.
    const aggregate = provider("claude-b", [window(10), window(100, { id: "agg", modelIds: [] })]);
    assert.isNull(seatMoveCommands(thread, context(), [source, aggregate], nowMs, groups, moveOn));
    // A full window for another upstream provider's models leaves this model room.
    const otherProvider = provider("claude-b", [
      window(10),
      window(100, { id: "other", providerIds: ["openai"] }),
    ]);
    assert.equal(
      switchTarget(
        seatMoveCommands(thread, context(), [source, otherProvider], nowMs, groups, moveOn),
      )?.instanceId,
      "claude-b",
    );
  });

  it("skips an instance the thread already hit its limit on until that reset", () => {
    const providers = [
      source,
      provider("claude-b", [window(10)]),
      provider("claude-c", [window(50)]),
    ];
    const limitedOnB = context({
      limitedInstances: [
        { instanceId: failedOn, resetAt: thread.usageLimitResetAt! },
        { instanceId: ProviderInstanceId.make("claude-b"), resetAt: thread.usageLimitResetAt! },
      ],
    });
    assert.equal(
      switchTarget(seatMoveCommands(thread, limitedOnB, providers, nowMs, groups, moveOn))
        ?.instanceId,
      "claude-c",
    );
    const passedOnB = context({
      limitedInstances: [
        { instanceId: ProviderInstanceId.make("claude-b"), resetAt: "2026-10-19T11:00:00.000Z" },
      ],
    });
    assert.equal(
      switchTarget(seatMoveCommands(thread, passedOnB, providers, nowMs, groups, moveOn))
        ?.instanceId,
      "claude-b",
    );
  });

  it("never chooses another driver or a disabled instance", () => {
    const providers = [
      source,
      provider("codex", [window(0)], { driver: ProviderDriverKind.make("codex") }),
      provider("claude-off", [window(0)], { enabled: false }),
    ];
    assert.isNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
  });

  it("only continues once the thread already sits on a seat with room", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    const moved = context({
      currentModelSelection: {
        instanceId: ProviderInstanceId.make("claude-b"),
        model: "claude-opus",
      },
    });
    const commands = seatMoveCommands(thread, moved, providers, nowMs, groups, moveOn);
    assert.deepStrictEqual(
      commands?.map((command) => command.type),
      ["message.dispatch"],
    );
  });

  it("does not resume onto a preselected seat that already rejected this thread", () => {
    const selected = ProviderInstanceId.make("claude-b");
    const moved = context({
      currentModelSelection: { instanceId: selected, model: "claude-opus" },
      deadInstances: [selected],
    });
    assert.isNull(
      seatMoveCommands(
        thread,
        moved,
        [source, provider(selected, [window(10)])],
        nowMs,
        groups,
        moveOn,
      ),
    );
  });

  it("waits on its own seat while the reset is within the wait window", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    for (const resetInMs of [HOUR_MS / 2, HOUR_MS]) {
      const soon = failedThread(HOUR_MS, -resetInMs);
      const soonContext = context({
        limitedInstances: [{ instanceId: failedOn, resetAt: soon.usageLimitResetAt! }],
      });
      assert.isNull(seatMoveCommands(soon, soonContext, providers, nowMs, groups, moveOn));
      // A window of 0 never waits.
      assert.equal(
        switchTarget(
          seatMoveCommands(soon, soonContext, providers, nowMs, groups, {
            move: true,
            waitForResetMs: 0,
          }),
        )?.instanceId,
        "claude-b",
      );
    }
  });

  it("waits past the window too while seat moves are off", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    assert.isNull(
      seatMoveCommands(thread, context(), providers, nowMs, groups, {
        move: false,
        waitForResetMs: HOUR_MS,
      }),
    );
  });

  describe("a seat the user picked", () => {
    const picked = (instanceId: string) =>
      context({
        currentModelSelection: {
          instanceId: ProviderInstanceId.make(instanceId),
          model: "gpt-5",
        },
      });
    // Reset within the window, seat moves off, and the picked seat in no group of the failed one.
    const soon = failedThread(HOUR_MS, -HOUR_MS / 2);
    const moveOff = { move: false, waitForResetMs: HOUR_MS };
    const codex = (windows: ReadonlyArray<ServerProviderUsageWindow> | null, extra = {}) =>
      provider("codex-work", windows, { driver: ProviderDriverKind.make("codex"), ...extra });

    it("continues there at once in any group and driver", () => {
      const commands = seatMoveCommands(
        soon,
        picked("codex-work"),
        [source, codex([window(10)])],
        nowMs,
        groups,
        moveOff,
      );
      assert.deepStrictEqual(
        commands?.map((command) => command.type),
        ["message.dispatch"],
      );
    });

    it("continues on a seat that reports no usage readings", () => {
      for (const unread of [
        codex(null),
        codex([]),
        codex([window(10)], {
          usageLimits: {
            checkedAt: "2026-10-19T11:59:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed" },
          },
        }),
      ]) {
        assert.isNotNull(
          seatMoveCommands(soon, picked("codex-work"), [source, unread], nowMs, groups, moveOff),
        );
      }
    });

    it("waits when the picked seat is full, limited, disabled or not ready", () => {
      const limitedOnPicked = context({
        currentModelSelection: {
          instanceId: ProviderInstanceId.make("codex-work"),
          model: "gpt-5",
        },
        limitedInstances: [
          { instanceId: failedOn, resetAt: soon.usageLimitResetAt! },
          { instanceId: ProviderInstanceId.make("codex-work"), resetAt: soon.usageLimitResetAt! },
        ],
      });
      assert.isNull(
        seatMoveCommands(
          soon,
          limitedOnPicked,
          [source, codex([window(10)])],
          nowMs,
          groups,
          moveOff,
        ),
      );
      for (const blocked of [
        codex([window(100)]),
        codex([window(10), window(100, { kind: "weekly", windowDurationMins: 10080 })]),
        codex([window(10)], { enabled: false }),
        codex([window(10)], { status: "error" }),
        codex([window(10)], { availability: "unavailable" }),
      ]) {
        assert.isNull(
          seatMoveCommands(soon, picked("codex-work"), [source, blocked], nowMs, groups, moveOff),
        );
      }
      // A picked seat missing from the registry is not known to be ready.
      assert.isNull(seatMoveCommands(soon, picked("codex-work"), [source], nowMs, groups, moveOff));
    });
  });

  describe("the model chain", () => {
    // One Antigravity seat meters Gemini and Claude apart; the thread hit the Gemini quota.
    const agy = ProviderInstanceId.make("agy-a");
    const gemini = (usedPercent: number, extra: Partial<ServerProviderUsageWindow> = {}) =>
      window(usedPercent, { id: `gemini-${usedPercent}`, modelIds: ["gemini-neon"], ...extra });
    const claude = (usedPercent: number, extra: Partial<ServerProviderUsageWindow> = {}) =>
      window(usedPercent, { id: `claude-${usedPercent}`, modelIds: ["claude-opus"], ...extra });
    const agySeat = (
      instanceId: string,
      windows: ReadonlyArray<ServerProviderUsageWindow>,
      extra: Partial<ServerProvider> = {},
    ) =>
      provider(instanceId, windows, {
        driver: ProviderDriverKind.make("antigravity"),
        models: [
          { slug: "gemini-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
          { slug: "claude-opus", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        ],
        ...extra,
      });
    const onGemini = context({
      failedInstanceId: agy,
      failedModel: "gemini-neon",
      currentModelSelection: { instanceId: agy, model: "gemini-neon" },
      limitedInstances: [
        { instanceId: agy, resetAt: thread.usageLimitResetAt!, model: "gemini-neon" },
      ],
    });
    const antigravity = ProviderDriverKind.make("antigravity");
    const claudeAgent = ProviderDriverKind.make("claudeAgent");
    // The user's chain: Gemini and Claude on Antigravity, then Claude on a Claude account.
    const chain = [
      { driver: antigravity, model: "gemini-neon", seatGroup: "personal" },
      { driver: antigravity, model: "claude-opus", seatGroup: "personal" },
      {
        driver: claudeAgent,
        model: "claude-opus",
        options: [{ id: "effort", value: "high" }],
        seatGroup: "personal",
      },
    ];
    const chainOn = { move: false, waitForResetMs: HOUR_MS, chain };
    const toClaude = { instanceId: agy, model: "claude-opus" };
    const seats: ReadonlyMap<string, string> = new Map([
      ["agy-a", "personal"],
      ["agy-b", "personal"],
      ["claude-a", "personal"],
      ["claude-b", "personal"],
      ["claude-work", "work"],
    ]);
    const walk = (
      providers: ReadonlyArray<ServerProvider>,
      overrides: Partial<{
        readonly context: ProjectionStore.ProjectionSeatMoveContext;
        readonly groups: ReadonlyMap<string, string>;
        readonly rule: Parameters<typeof seatMoveCommands>[5];
        readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
      }> = {},
    ) =>
      seatMoveCommands(
        overrides.thread ?? thread,
        overrides.context ?? onGemini,
        providers,
        nowMs,
        overrides.groups ?? seats,
        overrides.rule ?? chainOn,
      );

    it("goes nowhere with a chain of one model, as without a chain", () => {
      const providers = [agySeat("agy-a", [gemini(100), claude(20)])];
      for (const rule of [
        { move: true, waitForResetMs: HOUR_MS },
        { move: true, waitForResetMs: HOUR_MS, chain: chain.slice(0, 1) },
      ]) {
        assert.isNull(walk(providers, { rule }));
      }
    });

    it("moves a thread limited on the list's last entry up to the first entry with room", () => {
      // The user's list: Claude, Claude on Antigravity, Codex, then Gemini on Antigravity last.
      const live = [
        { driver: claudeAgent, model: "claude-opus", seatGroup: "personal" },
        { driver: antigravity, model: "claude-opus", seatGroup: "personal" },
        { driver: ProviderDriverKind.make("codex"), model: "gpt-sol", seatGroup: "personal" },
        { driver: antigravity, model: "gemini-neon", seatGroup: "personal" },
      ];
      for (const move of [false, true]) {
        const rule = { move, waitForResetMs: HOUR_MS, chain: live };
        // Known room on a Claude seat wins over a Claude seat whose readings cannot tell.
        assert.deepStrictEqual(
          switchTarget(
            walk(
              [
                agySeat("agy-a", [gemini(100), claude(100)]),
                provider("claude-a", null),
                provider("claude-b", [window(30)]),
              ],
              { rule },
            ),
          ),
          { instanceId: ProviderInstanceId.make("claude-b"), model: "claude-opus" },
        );
        // With no reading showing room it takes the first seat that cannot tell, never a full one.
        assert.deepStrictEqual(
          switchTarget(
            walk(
              [
                agySeat("agy-a", [gemini(100), claude(100)]),
                provider("claude-a", null),
                provider("claude-b", [window(100)]),
              ],
              { rule },
            ),
          ),
          { instanceId: ProviderInstanceId.make("claude-a"), model: "claude-opus" },
        );
      }
    });

    it("moves a thread limited on Gemini to Claude on the same seat, whose bucket has room", () => {
      // Antigravity's live readings name no models; the window ids say which bucket meters what.
      const bucket = (id: string, usedPercent: number) =>
        window(usedPercent, { id, resetsAt: thread.usageLimitResetAt! });
      const providers = [
        agySeat("agy-a", [bucket("3p-weekly", 78.5), bucket("gemini-weekly", 100)]),
      ];
      assert.deepStrictEqual(switchTarget(walk(providers)), toClaude);
    });

    it("takes the next model on the same seat while its own quota has room", () => {
      const providers = [agySeat("agy-a", [gemini(100), claude(20)])];
      const commands = walk(providers);
      assert.deepStrictEqual(switchTarget(commands), toClaude);
      assert.deepStrictEqual(
        commands?.map((command) => command.type),
        ["provider.switch", "message.dispatch"],
      );
      assert.deepStrictEqual(walk(providers), commands);
    });

    it("skips a full entry and crosses providers to the seat of its group with most room", () => {
      const providers = [
        agySeat("agy-a", [gemini(100), claude(100)]),
        provider("claude-a", [window(97)]),
        provider("claude-b", [window(40)]),
        provider("claude-work", [window(0)]),
      ];
      assert.deepStrictEqual(switchTarget(walk(providers)), {
        instanceId: ProviderInstanceId.make("claude-b"),
        model: "claude-opus",
        options: [{ id: "effort", value: "high" }],
      });
    });

    it("finds the thread's own entry by its group and takes an entry above it with room", () => {
      const agyWork = ProviderInstanceId.make("agy-work");
      const onWorkGemini = context({
        failedInstanceId: agyWork,
        failedModel: "gemini-neon",
        currentModelSelection: { instanceId: agyWork, model: "gemini-neon" },
        limitedInstances: [
          { instanceId: agyWork, resetAt: thread.usageLimitResetAt!, model: "gemini-neon" },
        ],
      });
      const byGroup = [
        { driver: antigravity, model: "gemini-neon", seatGroup: "personal" },
        { driver: claudeAgent, model: "claude-opus", seatGroup: "work" },
        { driver: antigravity, model: "gemini-neon", seatGroup: "work" },
      ];
      assert.deepStrictEqual(
        switchTarget(
          walk([agySeat("agy-work", [gemini(100)]), provider("claude-work", [window(0)])], {
            context: onWorkGemini,
            groups: new Map([...seats, ["agy-work", "work"]]),
            rule: { ...chainOn, chain: byGroup },
          }),
        ),
        { instanceId: ProviderInstanceId.make("claude-work"), model: "claude-opus" },
      );
    });

    it("never takes a seat turned off for the thread's project", () => {
      const providers = [
        agySeat("agy-a", [gemini(100), claude(100)]),
        provider("claude-a", [window(97)]),
        provider("claude-b", [window(40)]),
      ];
      const inProject = context({ ...onGemini, projectId: ProjectId.make("project-a") });
      const rule = {
        ...chainOn,
        enabledInProject: (projectId: ProjectId | undefined, instanceId: string) =>
          !(projectId === "project-a" && instanceId === "claude-b"),
      };
      assert.equal(
        switchTarget(walk(providers, { context: inProject, rule }))?.instanceId,
        "claude-a",
      );
    });

    it("walks the whole chain from the top, entries above the thread's model included", () => {
      // On Claude of Antigravity: Gemini above it has room on its own quota.
      const onAgyClaude = context({
        failedInstanceId: agy,
        failedModel: "claude-opus",
        currentModelSelection: toClaude,
        limitedInstances: [
          { instanceId: agy, resetAt: thread.usageLimitResetAt!, model: "claude-opus" },
        ],
      });
      const providers = [
        agySeat("agy-a", [gemini(20), claude(100)]),
        provider("claude-b", [window(40)]),
      ];
      assert.deepStrictEqual(switchTarget(walk(providers, { context: onAgyClaude })), {
        instanceId: agy,
        model: "gemini-neon",
      });
      // A model the chain does not list walks from the top.
      const onHaiku = context({
        failedInstanceId: ProviderInstanceId.make("claude-a"),
        failedModel: "claude-haiku",
        currentModelSelection: {
          instanceId: ProviderInstanceId.make("claude-a"),
          model: "claude-haiku",
        },
        limitedInstances: [
          {
            instanceId: ProviderInstanceId.make("claude-a"),
            resetAt: thread.usageLimitResetAt!,
            model: "claude-haiku",
          },
        ],
      });
      assert.deepStrictEqual(
        switchTarget(
          walk([agySeat("agy-a", [gemini(20), claude(20)]), provider("claude-a", [window(100)])], {
            context: onHaiku,
          }),
        ),
        { instanceId: agy, model: "gemini-neon" },
      );
    });

    it("moves onto a seat added to the entry's group after the list was saved", () => {
      const providers = [
        agySeat("agy-a", [gemini(100), claude(100)]),
        provider("claude-a", [window(100)]),
        provider("claude-new", [window(10)]),
      ];
      assert.equal(
        switchTarget(walk(providers, { groups: new Map([...seats, ["claude-new", "personal"]]) }))
          ?.instanceId,
        "claude-new",
      );
    });

    it("takes only the seat an entry is pinned to", () => {
      const pinned = [
        chain[0]!,
        {
          driver: claudeAgent,
          model: "claude-opus",
          instanceId: ProviderInstanceId.make("claude-a"),
        },
      ];
      const providers = [
        agySeat("agy-a", [gemini(100), claude(100)]),
        provider("claude-a", [window(90)]),
        provider("claude-b", [window(10)]),
      ];
      assert.equal(
        switchTarget(walk(providers, { rule: { ...chainOn, chain: pinned } }))?.instanceId,
        "claude-a",
      );
      assert.isNull(
        walk([providers[0]!, provider("claude-a", [window(100)]), providers[2]!], {
          rule: { ...chainOn, chain: pinned },
        }),
      );
    });

    it("never takes a seat of another group", () => {
      const providers = [
        agySeat("agy-a", [gemini(100), claude(100)]),
        provider("claude-work", [window(0)]),
      ];
      assert.isNull(walk(providers));
    });

    it("waits when every entry is full", () => {
      const providers = [
        agySeat("agy-a", [gemini(100), claude(100)]),
        agySeat("agy-b", [gemini(100), claude(100)]),
        provider("claude-a", [window(100)]),
        provider("claude-b", [
          window(30),
          window(100, { kind: "weekly", windowDurationMins: 10080 }),
        ]),
      ];
      assert.isNull(walk(providers));
    });

    it("moves to another seat of the same model before walking the chain", () => {
      const providers = [
        agySeat("agy-a", [gemini(100), claude(20)]),
        agySeat("agy-b", [gemini(30), claude(100)]),
      ];
      assert.deepStrictEqual(switchTarget(walk(providers, { rule: { ...chainOn, move: true } })), {
        instanceId: ProviderInstanceId.make("agy-b"),
        model: "gemini-neon",
      });
    });

    it("waits while the reset is within the wait window", () => {
      const soon = failedThread(HOUR_MS, -HOUR_MS / 2);
      assert.isNull(walk([agySeat("agy-a", [gemini(100), claude(20)])], { thread: soon }));
    });

    it("treats a limited model no window names as sharing every window of its seat", () => {
      // gpt-oss hit the Claude and GPT quota, whose model list does not name it.
      const onGptOss = context({
        failedInstanceId: agy,
        failedModel: "gpt-oss",
        currentModelSelection: { instanceId: agy, model: "gpt-oss" },
        limitedInstances: [
          { instanceId: agy, resetAt: thread.usageLimitResetAt!, model: "gpt-oss" },
        ],
      });
      const providers = [agySeat("agy-a", [gemini(30), claude(20)])];
      assert.isNull(walk(providers, { context: onGptOss }));
      // A model picked on that seat since continues once the fresh readings taken after
      // the failure show it room; a stale resetAt from the limited model no longer pins it.
      const pickedClaude = context({ ...onGptOss, currentModelSelection: toClaude });
      assert.deepStrictEqual(
        walk(providers, {
          context: pickedClaude,
          rule: { move: false, waitForResetMs: HOUR_MS },
        })?.map((command) => command.type),
        ["message.dispatch"],
      );
    });

    it("waits on a seat that is not ready or lacks the model, takes one whose readings cannot tell", () => {
      const agyOut = agySeat("agy-a", [gemini(100), claude(100)]);
      for (const blocked of [
        provider("claude-b", [window(10)], { enabled: false }),
        provider("claude-b", [window(10)], { status: "error" }),
        provider("claude-b", [window(10)], {
          models: [{ slug: "claude-haiku", name: "Haiku", isCustom: false, capabilities: null }],
        }),
      ]) {
        assert.isNull(walk([agyOut, blocked]));
      }
      assert.equal(
        switchTarget(walk([agyOut, provider("claude-b", null)]))?.instanceId,
        "claude-b",
      );
      // A quota shared with the limited model may be spent past its reading.
      assert.isNull(walk([agySeat("agy-a", [gemini(100), window(20)])]));
    });

    it("walks on from a model the chain moved it to whose continue did not land", () => {
      // The chain put it on Claude of Antigravity, whose quota filled before it continued.
      const movedOn = context({
        ...onGemini,
        currentModelSelection: toClaude,
        movedByServer: true,
      });
      const providers = [
        agySeat("agy-a", [gemini(100), claude(100)]),
        provider("claude-b", [window(40)]),
      ];
      assert.equal(switchTarget(walk(providers, { context: movedOn }))?.instanceId, "claude-b");
      // The same state after the user's own pick waits for that model.
      assert.isNull(walk(providers, { context: { ...movedOn, movedByServer: false } }));
    });

    it("moves a thread started on a model its parent chose only within its group", () => {
      // A delegated child on Antigravity; the work Claude seat has the most room.
      const providers = [
        agySeat("agy-a", [gemini(100), claude(100)]),
        provider("claude-a", [window(70)]),
        provider("claude-work", [window(0)]),
      ];
      assert.equal(switchTarget(walk(providers))?.instanceId, "claude-a");
    });

    it("continues once the thread sits on the chain's next model or one the user picked", () => {
      const providers = [agySeat("agy-a", [gemini(100), claude(20)])];
      const onClaude = context({ ...onGemini, currentModelSelection: toClaude });
      assert.deepStrictEqual(
        walk(providers, { context: onClaude })?.map((command) => command.type),
        ["message.dispatch"],
      );
      // A model the user picked whose readings cannot tell continues as a picked seat does.
      const pickedOther = context({
        ...onGemini,
        currentModelSelection: { instanceId: agy, model: "gemini-carbon" },
      });
      assert.deepStrictEqual(
        walk(providers, { context: pickedOther })?.map((command) => command.type),
        ["message.dispatch"],
      );
    });

    describe("one Antigravity seat with a pool per model family", () => {
      const onAgyClaude = context({
        failedInstanceId: agy,
        failedModel: "claude-opus",
        currentModelSelection: toClaude,
        limitedInstances: [
          { instanceId: agy, resetAt: thread.usageLimitResetAt!, model: "claude-opus" },
        ],
      });
      const geminiFirst = {
        ...chainOn,
        chain: [
          { driver: antigravity, model: "claude-opus", seatGroup: "personal" },
          { driver: antigravity, model: "gemini-neon", seatGroup: "personal" },
        ],
      };
      const toGemini = { instanceId: agy, model: "gemini-neon" };
      const bucket = (id: string, usedPercent: number) =>
        window(usedPercent, { id, resetsAt: thread.usageLimitResetAt! });

      it("keeps the thread on the seat for the sibling pool that has room", () => {
        const providers = [
          agySeat("agy-a", [bucket("3p-5h", 100), bucket("gemini-5h", 20)]),
          provider("claude-a", [window(10)]),
        ];
        assert.deepStrictEqual(
          switchTarget(walk(providers, { context: onAgyClaude, rule: geminiFirst })),
          toGemini,
        );
      });

      it("treats the sibling pool as unknown, not full, while the seat's readings are missing", () => {
        for (const readings of [[], null] as const) {
          assert.deepStrictEqual(
            switchTarget(
              walk(
                [
                  agySeat(
                    "agy-a",
                    readings ?? [],
                    readings === null ? { usageLimits: undefined } : {},
                  ),
                ],
                {
                  context: onAgyClaude,
                  rule: geminiFirst,
                },
              ),
            ),
            toGemini,
          );
        }
      });
    });
  });

  it("leaves a failure whose reset passed to the plain resume while seat moves are off", () => {
    const passed = failedThread(2 * HOUR_MS, HOUR_MS);
    const providers = [source, provider("claude-b", [window(10)])];
    assert.isNull(
      seatMoveCommands(passed, context(), providers, nowMs, groups, { ...moveOn, move: false }),
    );
    // With moves on, its own seat still reads full past the reset, so a seat with room takes it.
    assert.deepStrictEqual(
      switchTarget(seatMoveCommands(passed, context(), providers, nowMs, groups, moveOn)),
      { instanceId: ProviderInstanceId.make("claude-b"), model: "claude-opus" },
    );
  });

  describe("a limit that reports no reset time", () => {
    // Cursor rate limits, ACP -32003 errors and Antigravity QUOTA_EXHAUSTED without a retry delay.
    const noReset = (failedAgoMs: number) => ({
      ...failedThread(failedAgoMs, 0),
      usageLimitResetAt: null,
    });
    const noResetContext = context({ limitedInstances: [] });

    it("moves to another seat with room: moving needs no timestamp", () => {
      const providers = [source, provider("claude-b", [window(10)])];
      assert.deepStrictEqual(
        switchTarget(
          seatMoveCommands(noReset(5 * 60_000), noResetContext, providers, nowMs, groups, moveOn),
        ),
        { instanceId: ProviderInstanceId.make("claude-b"), model: "claude-opus" },
      );
    });

    it("stays put when no seat has room, and once the failure is old", () => {
      assert.isNull(
        seatMoveCommands(noReset(5 * 60_000), noResetContext, [source], nowMs, groups, moveOn),
      );
      // A failure from hours ago says nothing about the seat now.
      assert.isNull(
        seatMoveCommands(
          noReset(5 * HOUR_MS),
          noResetContext,
          [source, provider("claude-b", [window(10)])],
          nowMs,
          groups,
          moveOn,
        ),
      );
    });
  });

  describe("a thread the user snoozed by hand", () => {
    const providers = [source, provider("claude-b", [window(10)])];
    const snoozed = (snooze: boolean | null) => ({
      ...thread,
      snoozedUntil: DateTime.makeUnsafe(nowMs + 2 * HOUR_MS),
      limitRecovery:
        snooze === null
          ? null
          : {
              runId: thread.latestRunId!,
              resetAt: thread.usageLimitResetAt!,
              autoResume: false,
              snooze,
            },
    });

    it("is never woken to move; a snooze the limit set itself moves with the thread", () => {
      assert.isNull(seatMoveCommands(snoozed(null), context(), providers, nowMs, groups, moveOn));
      assert.isNull(seatMoveCommands(snoozed(false), context(), providers, nowMs, groups, moveOn));
      assert.deepStrictEqual(
        switchTarget(seatMoveCommands(snoozed(true), context(), providers, nowMs, groups, moveOn)),
        { instanceId: ProviderInstanceId.make("claude-b"), model: "claude-opus" },
      );
      assert.isNotNull(seatMoveCommands(thread, context(), providers, nowMs, groups, moveOn));
    });
  });

  describe("a thread whose runtime mode the target seat lacks", () => {
    const withModes = (id: string, modes: ServerProvider["supportedRuntimeModes"]) =>
      provider(id, [window(10)], modes === undefined ? {} : { supportedRuntimeModes: modes });
    const unattended = context({ runtimeMode: "auto-accept-edits" });

    it("takes only a seat that runs the thread's mode, never one that would clamp it", () => {
      const clamps = withModes("claude-b", ["approval-required", "full-access"]);
      const fits = withModes("claude-c", ["approval-required", "auto-accept-edits"]);
      assert.deepStrictEqual(
        switchTarget(
          seatMoveCommands(thread, unattended, [source, clamps, fits], nowMs, groups, moveOn),
        ),
        { instanceId: ProviderInstanceId.make("claude-c"), model: "claude-opus" },
      );
      assert.isNull(seatMoveCommands(thread, unattended, [source, clamps], nowMs, groups, moveOn));
    });

    it("treats a seat that lists no modes as running any, and an approval thread fits anywhere", () => {
      for (const unlisted of [undefined, [] as const]) {
        assert.equal(
          switchTarget(
            seatMoveCommands(
              thread,
              unattended,
              [source, withModes("claude-b", unlisted)],
              nowMs,
              groups,
              moveOn,
            ),
          )?.instanceId,
          "claude-b",
        );
      }
      assert.equal(
        switchTarget(
          seatMoveCommands(
            thread,
            context({ runtimeMode: "approval-required" }),
            [source, withModes("claude-b", ["approval-required"])],
            nowMs,
            groups,
            moveOn,
          ),
        )?.instanceId,
        "claude-b",
      );
    });
  });
});

it.effect("a sweep with moveLimitedThreads off never reads seats and arms as before", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = failedThread(HOUR_MS, -HOUR_MS);
    const armed: Array<string> = [];
    let seatReads = 0;
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
              work.pipe(Effect.orDie),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([thread]),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
            getSeatMoveContext: () => {
              seatReads++;
              return Effect.succeed(null);
            },
          }),
          stubNoticeDeps,
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            autoArmLimitRecovery: (input) =>
              Effect.sync(() => {
                armed.push(input.commandId);
              }) as never,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.sync(() => {
              seatReads++;
              return [];
            }),
            streamChanges: Stream.never,
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
              modelChain: [],
              moveLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Layer.build(layer).pipe(Effect.scoped);
    assert.equal(seatReads, 0);
    assert.deepStrictEqual(armed, [
      `limit-arm:${thread.id}:${thread.latestRunId}:${Date.parse(thread.usageLimitResetAt!)}`,
    ]);
  }),
);

it.effect("a thread already limited moves once the list or a seat's readings give it room", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = failedThread(HOUR_MS, -3 * HOUR_MS);
    const agy = ProviderInstanceId.make("agy-a");
    const claudeSeat = ProviderInstanceId.make("claude-a");
    const antigravity = ProviderDriverKind.make("antigravity");
    const claudeAgent = ProviderDriverKind.make("claudeAgent");
    const live: ReadonlyArray<ModelChainEntry> = [
      { driver: claudeAgent, model: "claude-opus", seatGroup: "personal" },
      { driver: antigravity, model: "gemini-neon", seatGroup: "personal" },
    ];
    const usage = (id: string, usedPercent: number, model: string) => ({
      id,
      kind: "session",
      label: id,
      usedPercent,
      modelIds: [model],
    });
    const providers = (claudeUsed: number) =>
      [
        {
          instanceId: agy,
          driver: antigravity,
          enabled: true,
          status: "ready",
          models: [{ slug: "gemini-neon", name: "Gemini 4 Neon", isCustom: false }],
          usageLimits: {
            checkedAt: "2026-10-19T11:59:00.000Z",
            windows: [usage("gemini", 100, "gemini-neon")],
          },
        },
        {
          instanceId: claudeSeat,
          driver: claudeAgent,
          enabled: true,
          status: "ready",
          models: [{ slug: "claude-opus", name: "Opus", isCustom: false }],
          usageLimits: {
            checkedAt: "2026-10-19T11:59:00.000Z",
            windows: [usage("claude", claudeUsed, "claude-opus")],
          },
        },
      ] as unknown as ReadonlyArray<ServerProvider>;
    const chain = yield* Ref.make<ReadonlyArray<ModelChainEntry>>(live.slice(1));
    const readings = yield* Ref.make(providers(100));
    const settingsChanged = yield* Queue.unbounded<void>();
    const readingsChanged = yield* Queue.unbounded<void>();
    const moved = yield* Queue.unbounded<unknown>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([thread]),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
            getSeatMoveContext: () =>
              Effect.succeed({
                failedInstanceId: agy,
                failedModel: "gemini-neon",
                currentModelSelection: { instanceId: agy, model: "gemini-neon" },
                limitedInstances: [],
              }),
          }),
          stubNoticeDeps,
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              (command.type === "provider.switch"
                ? Queue.offer(moved, command.modelSelection)
                : Effect.void) as never,
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Ref.get(readings),
            streamChanges: Stream.fromQueue(readingsChanged) as never,
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.map(
              Ref.get(chain),
              (modelChain) =>
                ({
                  autoResumeLimitedThreads: false,
                  snoozeLimitedThreads: false,
                  moveLimitedThreads: true,
                  limitWaitForResetMinutes: 60,
                  modelChain,
                  continueLimitedThreadsDownModelChain: true,
                  providerInstances: {
                    [agy]: { driver: antigravity, seatGroup: "personal" },
                    [claudeSeat]: { driver: claudeAgent, seatGroup: "personal" },
                  },
                  projectSettingsOverrides: {},
                }) as never,
            ),
            streamChanges: Stream.fromQueue(settingsChanged) as never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("10 seconds");
      // The list now holds Claude above the thread's model, but every Claude seat is full.
      yield* Ref.set(chain, live);
      yield* Queue.offer(settingsChanged, undefined);
      yield* TestClock.adjust("10 seconds");
      assert.equal(yield* Queue.size(moved), 0);
      // Claude's readings show room again: the thread moves without a new message.
      yield* Ref.set(readings, providers(30));
      yield* Queue.offer(readingsChanged, undefined);
      yield* TestClock.adjust("10 seconds");
      assert.deepStrictEqual(
        yield* Queue.poll(moved),
        Option.some({ instanceId: claudeSeat, model: "claude-opus" }),
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a sweep uses other compatible models only when automatic fallback is enabled", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = failedThread(HOUR_MS, -3 * HOUR_MS);
    const agy = ProviderInstanceId.make("agy-a");
    const antigravity = ProviderDriverKind.make("antigravity");
    const chain: ReadonlyArray<ModelChainEntry> = [
      { driver: antigravity, model: "gemini-neon" },
      { driver: antigravity, model: "claude-opus" },
    ];
    const run = (
      modelChain: typeof chain,
      continueLimitedThreadsDownModelChain = true,
      providerRecoveryOwner: "t3" | "external" = "t3",
    ) =>
      Effect.gen(function* () {
        const dispatched: Array<unknown> = [];
        const moveFlags: Array<boolean | undefined> = [];
        const seatFailureFlags: Array<boolean | undefined> = [];
        const armed: Array<RunId> = [];
        const recoveryThread =
          providerRecoveryOwner === "external" ? { ...thread, limitRecovery: null } : thread;
        const layer = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                  work.pipe(Effect.orDie),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: (options) => {
                  moveFlags.push(options.move);
                  seatFailureFlags.push(options.includeSeatFailures);
                  return Effect.succeed([recoveryThread]);
                },
                getLimitRecoveryWakeAt: () => Effect.succeed(null),
                getSeatMoveContext: () =>
                  Effect.succeed({
                    failedInstanceId: agy,
                    failedModel: "gemini-neon",
                    currentModelSelection: { instanceId: agy, model: "gemini-neon" },
                    limitedInstances: [],
                  }),
              }),
              stubNoticeDeps,
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Effect.sync(() => {
                    dispatched.push(
                      command.type === "provider.switch" ? command.modelSelection : command.type,
                    );
                  }) as never,
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.never,
                autoArmLimitRecovery: ({ limitRecovery }) =>
                  Effect.sync(() => {
                    armed.push(limitRecovery.runId);
                  }) as never,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  {
                    instanceId: agy,
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                    status: "ready",
                    models: [
                      { slug: "gemini-neon", name: "Gemini 4 Neon", isCustom: false },
                      { slug: "claude-opus", name: "Claude Opus 5.5", isCustom: false },
                    ],
                    usageLimits: {
                      checkedAt: "2026-10-19T11:59:00.000Z",
                      windows: [
                        {
                          id: "gemini",
                          kind: "session",
                          label: "Gemini",
                          usedPercent: 100,
                          modelIds: ["gemini-neon"],
                        },
                        {
                          id: "claude",
                          kind: "session",
                          label: "Claude",
                          usedPercent: 10,
                          modelIds: ["claude-opus"],
                        },
                      ],
                    },
                  } as unknown as ServerProvider,
                ]),
                streamChanges: Stream.never,
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({
                  autoResumeLimitedThreads: providerRecoveryOwner === "external",
                  snoozeLimitedThreads: false,
                  moveLimitedThreads: providerRecoveryOwner === "external",
                  providerRecoveryOwner,
                  limitWaitForResetMinutes: 60,
                  modelChain,
                  continueLimitedThreadsDownModelChain,
                  providerInstances: {},
                } as never),
                streamChanges: Stream.never,
              }),
            ),
          ),
        );
        yield* Layer.build(layer).pipe(Effect.scoped);
        return { dispatched, moveFlags, seatFailureFlags, armed };
      });
    // A chain alone, as migration builds from a default and a fallback model, moves nothing.
    const settingOff = yield* run(chain, false);
    assert.deepStrictEqual(settingOff.dispatched, []);
    assert.deepStrictEqual(settingOff.moveFlags, [false]);
    for (const modelChain of [[], chain.slice(0, 1), chain]) {
      const on = yield* run(modelChain);
      assert.deepStrictEqual(on.moveFlags, [true]);
      assert.deepStrictEqual(on.dispatched, [
        { instanceId: agy, model: "claude-opus" },
        "message.dispatch",
      ]);
    }
    const external = yield* run(chain, true, "external");
    assert.deepStrictEqual(external.moveFlags, [false]);
    assert.deepStrictEqual(external.seatFailureFlags, [false]);
    assert.deepStrictEqual(external.dispatched, []);
    assert.deepStrictEqual(external.armed, [thread.latestRunId]);
  }),
);

it.effect(
  "a sweep with moveLimitedThreads off continues a thread the user moved to a seat with room",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const thread = { ...failedThread(HOUR_MS, -HOUR_MS / 2), seatChanged: true };
      const dispatched: Array<string> = [];
      const armed: Array<string> = [];
      const picked = ProviderInstanceId.make("codex-work");
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                work.pipe(Effect.orDie),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Effect.succeed([thread]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
              getSeatMoveContext: () =>
                Effect.succeed({
                  failedInstanceId: ProviderInstanceId.make("claude-a"),
                  currentModelSelection: { instanceId: picked, model: "gpt-5" },
                  limitedInstances: [],
                }),
            }),
            stubNoticeDeps,
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command.commandId);
                }) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              autoArmLimitRecovery: (input) =>
                Effect.sync(() => {
                  armed.push(input.commandId);
                }) as never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: picked,
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  status: "ready",
                  models: [],
                } as unknown as ServerProvider,
              ]),
              streamChanges: Stream.never,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: true,
                snoozeLimitedThreads: false,
                modelChain: [],
                moveLimitedThreads: false,
                limitWaitForResetMinutes: 60,
                providerInstances: {},
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      yield* Layer.build(layer).pipe(Effect.scoped);
      assert.deepStrictEqual(armed, []);
      assert.deepStrictEqual(dispatched, [`seat-move-resume:${thread.id}:${thread.latestRunId}`]);
    }),
);

const delegateSweep = (input: {
  readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
  readonly autoResume: boolean;
  readonly providers?: ReadonlyArray<ServerProvider>;
  /** The parent runs a turn a waiting notice can reach; true unless said otherwise. */
  readonly parentRunning?: boolean;
  readonly seatMoveContext?: ProjectionStore.ProjectionSeatMoveContext;
  /** Hold items already shown to the user. */
}) =>
  Effect.gen(function* () {
    const armed: Array<{ readonly commandId: string; readonly autoResume: boolean | undefined }> =
      [];
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const ended: Array<string> = [];
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
              work.pipe(Effect.orDie),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Effect.succeed([{ ...input.thread, latestRunModel: "test-model" }]),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
            getSeatMoveContext: () => Effect.succeed(input.seatMoveContext ?? null),
            getThreadRecords: (threadId: string) =>
              Effect.succeed(
                (threadId === "thread:parent"
                  ? {
                      thread: { id: threadId },
                      runs:
                        input.parentRunning === false
                          ? []
                          : [{ id: "run:parent", status: "running" }],
                      messages: [],
                      subagents: [{ id: "node:task", result: null }],
                    }
                  : {
                      thread: {
                        lineage: { parentThreadId: ThreadId.make("thread:parent") },
                        forkedFrom: { type: "node", nodeId: "node:task" },
                      },
                      runs: [{ id: input.thread.latestRunId, providerInstanceId: "seat-a" }],
                    }) as never,
              ),
          }),
          stubNoticeDeps,
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
              }) as never,
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.never,
            autoArmLimitRecovery: (arm) =>
              Effect.sync(() => {
                armed.push({ commandId: arm.commandId, autoResume: arm.limitRecovery.autoResume });
              }) as never,
            recoverDelegatedTask: (threadId) =>
              Effect.sync(() => {
                ended.push(threadId);
              }),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(input.providers ?? []),
            streamChanges: Stream.never,
          }),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:test")),
          } as never),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: input.autoResume,
              snoozeLimitedThreads: false,
              moveLimitedThreads: input.seatMoveContext !== undefined,
              limitWaitForResetMinutes: 60,
              providerInstances: {},
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Layer.build(layer).pipe(Effect.scoped);
    return { armed, dispatched, ended };
  });

const parentNotices = (dispatched: ReadonlyArray<OrchestrationV2ServerCommand>) =>
  dispatched.flatMap((command) =>
    command.type === "message.dispatch" && command.threadId === "thread:parent"
      ? [command.text]
      : [],
  );

it.effect("a delegate resumes at its reset and its parent hears the limit", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = { ...failedThread(HOUR_MS, -2 * HOUR_MS), delegate: true };
    const resetAt = thread.usageLimitResetAt!;
    const { armed, dispatched } = yield* delegateSweep({
      thread,
      autoResume: true,
      providers: [
        {
          instanceId: ProviderInstanceId.make("seat-a"),
          displayName: "Claude (work)",
          usageLimits: {
            windows: [
              { id: "week", kind: "weekly", label: "Weekly", usedPercent: 40 },
              {
                id: "five",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: resetAt,
              },
            ],
          },
        } as unknown as ServerProvider,
      ],
    });
    assert.deepStrictEqual(armed, [
      {
        commandId: `limit-arm:${thread.id}:${thread.latestRunId}:${Date.parse(resetAt)}`,
        autoResume: true,
      },
    ]);
    const [notice] = parentNotices(dispatched);
    assert.include(notice, `its "Session" usage limit on Claude (work)`);
    assert.include(notice, `resets at ${resetAt}. T3 resumes it then.`);
  }),
);

it.effect("a delegate holds with auto-resume off and its parent hears it holds", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = { ...failedThread(HOUR_MS, -2 * HOUR_MS), delegate: true };
    const { armed, dispatched } = yield* delegateSweep({ thread, autoResume: false });
    assert.deepStrictEqual(armed, []);
    const notices = parentNotices(dispatched);
    assert.lengthOf(notices, 1);
    assert.include(
      notices[0],
      `resets at ${thread.usageLimitResetAt}. Resuming limited threads is turned off, so it holds until you resume it`,
    );
  }),
);

it.effect("a delegate the provider refused past its reported reset retries after a pause", () =>
  Effect.gen(function* () {
    // The provider reported a reset an hour ago, yet refused the run 20 minutes ago.
    yield* TestClock.setTime(nowMs);
    const thread = { ...failedThread(20 * 60_000, HOUR_MS), delegate: true };
    const { armed, dispatched } = yield* delegateSweep({ thread, autoResume: true });
    assert.deepStrictEqual(armed, []);
    assert.deepStrictEqual(
      dispatched.map((command) => command.commandId),
      [`limit-retry:${thread.id}:${thread.latestRunId}`],
    );

    const early = { ...failedThread(5 * 60_000, HOUR_MS), delegate: true };
    const waiting = yield* delegateSweep({ thread: early, autoResume: true });
    assert.isFalse(
      waiting.dispatched.some((command) => "threadId" in command && command.threadId === early.id),
    );
    assert.include(
      parentNotices(waiting.dispatched)[0],
      `T3 retries it every 15 minutes, next at ${DateTime.formatIso(DateTime.makeUnsafe(nowMs + 10 * 60_000))}`,
    );
  }),
);

it.effect("a thread that is no delegate still needs the auto-resume setting", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const { armed, dispatched } = yield* delegateSweep({
      thread: failedThread(HOUR_MS, -2 * HOUR_MS),
      autoResume: false,
    });
    assert.deepStrictEqual(armed, []);
    assert.deepStrictEqual(dispatched, []);
  }),
);

describe("delegateLimitHold", () => {
  const runId = RunId.make("run:limited");
  const resetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const hold = (overrides: Partial<Parameters<typeof delegateLimitHold>[0]>) =>
    delegateLimitHold({
      runId,
      endedMs: nowMs - HOUR_MS,
      resetAt,
      limitRecovery: null,
      autoResume: false,
      nowMs,
      ...overrides,
    });

  it("waits for the reset, then holds by hand for a day with auto-resume off", () => {
    assert.isTrue(hold({ nowMs: nowMs - HOUR_MS }).holds);
    assert.isTrue(hold({ nowMs: nowMs + 23 * HOUR_MS }).holds);
    const ended = hold({ nowMs: nowMs + 25 * HOUR_MS });
    assert.isFalse(ended.holds);
    assert(!ended.holds);
    assert.include(ended.reason, "nobody resumed it");
  });

  it("ends at the reset when auto-resume is on but nothing was armed", () => {
    const armedRecovery = { runId, resetAt, autoResume: true, snooze: false };
    assert.isTrue(
      hold({ autoResume: true, limitRecovery: armedRecovery, nowMs: nowMs + HOUR_MS }).holds,
    );
    const unarmed = hold({ autoResume: true, nowMs: nowMs + HOUR_MS });
    assert(!unarmed.holds);
    assert.include(unarmed.reason, "could not resume it");
    const armedLong = hold({
      autoResume: true,
      limitRecovery: armedRecovery,
      nowMs: nowMs + 25 * HOUR_MS,
    });
    assert(!armedLong.holds);
    assert.isDefined(armedLong.reason);
  });

  it("ends without a reason of its own once Stop turned the resume off", () => {
    const stopped = hold({ limitRecovery: { runId, resetAt, autoResume: false, snooze: false } });
    assert(!stopped.holds);
    assert.isUndefined(stopped.reason);
  });
});

it.effect("a delegate held past a day after its reset has its task ended", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = { ...failedThread(26 * HOUR_MS, 25 * HOUR_MS), delegate: true };
    const { ended, dispatched } = yield* delegateSweep({ thread, autoResume: false });
    assert.deepStrictEqual(ended, [thread.id]);
    assert.deepStrictEqual(parentNotices(dispatched), []);
  }),
);

it.effect("a resume notice reaches a running parent as a steer and never wakes an idle one", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const thread = { ...failedThread(HOUR_MS, -2 * HOUR_MS), delegate: true };
    const idle = yield* delegateSweep({ thread, autoResume: true, parentRunning: false });
    assert.deepStrictEqual(parentNotices(idle.dispatched), []);
    const running = yield* delegateSweep({ thread, autoResume: true });
    const [notice] = running.dispatched.filter(
      (command) => command.type === "message.dispatch" && command.threadId === "thread:parent",
    );
    assert(notice?.type === "message.dispatch");
    assert.deepStrictEqual(notice.dispatchMode, {
      type: "steer_active",
      targetRunId: RunId.make("run:parent"),
    });
    assert.include(notice.messageId, ":resume_at_reset");
    // The server takes a notification only on a queued message.
    assert.isUndefined(notice.notification);
  }),
);

it.effect("each plan of a delegate's notice has its own id", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const resumed = yield* delegateSweep({
      thread: { ...failedThread(HOUR_MS, -2 * HOUR_MS), delegate: true },
      autoResume: true,
    });
    const refused = yield* delegateSweep({
      thread: { ...failedThread(5 * 60_000, HOUR_MS), delegate: true },
      autoResume: true,
    });
    const ids = [...resumed.dispatched, ...refused.dispatched].flatMap((command) =>
      command.type === "message.dispatch" && command.threadId === "thread:parent"
        ? [command.messageId.split(":").at(-1)]
        : [],
    );
    assert.deepStrictEqual(ids, ["resume_at_reset", "retry"]);
  }),
);

it.effect("a delegate that already sits on another seat continues without a moved notice", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const picked = ProviderInstanceId.make("seat-b");
    const thread = { ...failedThread(HOUR_MS, -2 * HOUR_MS), delegate: true };
    const { dispatched } = yield* delegateSweep({
      thread,
      autoResume: true,
      seatMoveContext: {
        failedInstanceId: ProviderInstanceId.make("seat-a"),
        currentModelSelection: { instanceId: picked, model: "gpt-5" },
        limitedInstances: [],
      } as unknown as ProjectionStore.ProjectionSeatMoveContext,
      providers: [
        {
          instanceId: picked,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          status: "ready",
          models: [],
        } as unknown as ServerProvider,
      ],
    });
    assert.deepStrictEqual(
      dispatched.map((command) => command.commandId),
      [`seat-move-resume:${thread.id}:${thread.latestRunId}`],
    );
  }),
);

it.effect("a delegate held for the user wakes its parent once", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    // A delegate's thread id is long and percent-encoded, unlike what an item key may hold.
    const thread = {
      ...failedThread(HOUR_MS, -2 * HOUR_MS),
      id: ThreadId.make(
        "thread:delegated-task:command%3Amcp%3A048a47fa-0226-447f-995e-8a5f3098fcfe%3Adelegate-task%3A2826a91b-7261-4cd2-8283-654e5dd08073",
      ),
      delegate: true,
    };
    const { dispatched } = yield* delegateSweep({
      thread,
      autoResume: false,
      parentRunning: false,
    });
    const notices = dispatched.filter(
      (command) => command.type === "message.dispatch" && command.threadId === "thread:parent",
    );
    assert.lengthOf(notices, 1);
    assert(notices[0]?.type === "message.dispatch");
    assert.deepStrictEqual(notices[0].dispatchMode, { type: "queue_after_active" });
  }),
);

describe("a seat move the orchestrator refused", () => {
  const claudeAgent = ProviderDriverKind.make("claudeAgent");
  const seatA = ProviderInstanceId.make("claude-a");
  const seatB = ProviderInstanceId.make("claude-b");
  const seat = (instanceId: ProviderInstanceId, usedPercent: number) =>
    ({
      instanceId,
      driver: claudeAgent,
      enabled: true,
      status: "ready",
      models: [{ slug: "claude-opus", name: "Opus", isCustom: false }],
      usageLimits: {
        checkedAt: "2026-10-19T11:59:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent }],
      },
    }) as unknown as ServerProvider;
  const sweepTwice = (input: {
    readonly current: ProviderInstanceId;
    readonly refuse: (
      command: OrchestrationV2ServerCommand,
    ) => OrchestratorDispatchError | OrchestratorCommandPreviouslyRejectedError | undefined;
  }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const thread = failedThread(HOUR_MS, -3 * HOUR_MS);
      const sent: Array<string> = [];
      const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn" || logLevel === "Info") logs.push({ level: logLevel, message });
      });
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Effect.succeed([thread]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
              getSeatMoveContext: () =>
                Effect.succeed({
                  failedInstanceId: seatA,
                  failedModel: "claude-opus",
                  currentModelSelection: { instanceId: input.current, model: "claude-opus" },
                  limitedInstances: [],
                }),
            }),
            stubNoticeDeps,
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.suspend(() => {
                  sent.push(command.commandId);
                  const refusal = input.refuse(command);
                  return refusal === undefined ? Effect.void : Effect.fail(refusal);
                }) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
              autoArmLimitRecovery: () => Effect.void as never,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([seat(seatA, 100), seat(seatB, 10)]),
              streamChanges: Stream.never,
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: false,
                snoozeLimitedThreads: false,
                moveLimitedThreads: true,
                limitWaitForResetMinutes: 60,
                modelChain: [],
                continueLimitedThreadsDownModelChain: false,
                providerInstances: {
                  [seatA]: { driver: claudeAgent, seatGroup: "personal" },
                  [seatB]: { driver: claudeAgent, seatGroup: "personal" },
                },
                projectSettingsOverrides: {},
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      );
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        // The thread's failure is still its latest: a run event wakes the next sweep.
        yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
        yield* TestClock.adjust("10 seconds");
      }).pipe(Effect.provide(layer));
      const refusals = logs.filter((log) =>
        String(log.message).includes("limit-recovery.plan-refused"),
      );
      return {
        sent,
        refusals: refusals.map((log) => log.level),
        warnings: logs.filter((log) => log.level === "Warn"),
      };
    });
  const stale = (command: OrchestrationV2ServerCommand) =>
    new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "Thread thread:limited started work since this switch was planned.",
    });

  it.effect("drops a switch the guard refused as stale and never sends it again", () =>
    Effect.gen(function* () {
      const result = yield* sweepTwice({
        current: seatA,
        refuse: (command) => (command.type === "provider.switch" ? stale(command) : undefined),
      });
      assert.deepStrictEqual(result.sent, [
        `${ProjectionStore.SEAT_MOVE_COMMAND_PREFIX}thread:limited:run:limited:claude-b`,
      ]);
      assert.deepStrictEqual(result.refusals, ["Info"]);
      assert.deepStrictEqual(result.warnings, []);
    }),
  );

  it.effect("drops a command id the orchestrator rejected before, as after a restart", () =>
    Effect.gen(function* () {
      const result = yield* sweepTwice({
        current: seatA,
        refuse: (command) =>
          new OrchestratorCommandPreviouslyRejectedError({
            commandId: command.commandId,
            commandType: command.type,
            detail: "Thread thread:limited started work since this switch was planned.",
          }),
      });
      assert.strictEqual(result.sent.length, 1);
      assert.deepStrictEqual(result.refusals, ["Info"]);
      assert.deepStrictEqual(result.warnings, []);
    }),
  );

  it.effect("drops a refused continue on the seat the thread already moved to", () =>
    Effect.gen(function* () {
      const result = yield* sweepTwice({ current: seatB, refuse: stale });
      assert.deepStrictEqual(result.sent, ["seat-move-resume:thread:limited:run:limited"]);
      assert.deepStrictEqual(result.refusals, ["Info"]);
      assert.deepStrictEqual(result.warnings, []);
    }),
  );
});

describe("a thread whose seat cannot run it", () => {
  const claudeAgent = ProviderDriverKind.make("claudeAgent");
  const codex = ProviderDriverKind.make("codex");
  const seatA = ProviderInstanceId.make("seat-a");
  const seatB = ProviderInstanceId.make("seat-b");
  const seatWork = ProviderInstanceId.make("seat-work");
  const seatCodex = ProviderInstanceId.make("seat-codex");
  const seat = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind = claudeAgent,
    extra: Partial<ServerProvider> = {},
  ) =>
    ({
      instanceId,
      driver,
      enabled: true,
      status: "ready",
      models: [{ slug: driver === codex ? "gpt-5" : "claude-opus", name: "M", isCustom: false }],
      ...extra,
    }) as unknown as ServerProvider;
  const groups: ReadonlyMap<string, string> = new Map(
    [seatA, seatB, seatCodex].map((id) => [id, "personal"] as const),
  );
  const failed = {
    ...failedThread(5 * 60_000, 0),
    lastErrorClass: "seat_unavailable" as const,
    usageLimitResetAt: null,
  } satisfies ProjectionStore.ProjectionLimitRecoveryCandidate;
  const context = (
    extra: Partial<ProjectionStore.ProjectionSeatMoveContext> = {},
  ): ProjectionStore.ProjectionSeatMoveContext => ({
    failedInstanceId: seatA,
    currentModelSelection: { instanceId: seatA, model: "claude-opus" },
    limitedInstances: [],
    ...extra,
  });
  const noChain = { move: false, waitForResetMs: 0 };
  const targets = (plan: ReturnType<typeof seatFailureCommands>) =>
    plan?.type === "continue"
      ? plan.commands.map((command) =>
          command.type === "provider.switch"
            ? `${command.commandId}=>${command.modelSelection.instanceId}`
            : command.commandId,
        )
      : plan;

  it("continues on the next ready seat of its group while the dead seat still reads ready", () => {
    // A billing refusal leaves the seat's own readings ready: only the failure names it dead.
    const plan = seatFailureCommands(
      failed,
      context(),
      [seat(seatA), seat(seatB)],
      nowMs,
      groups,
      noChain,
    );
    assert.deepStrictEqual(targets(plan), [
      "seat-failure:thread:limited:run:limited:seat-b:claude-opus=>seat-b",
      "seat-failure-resume:thread:limited:run:limited",
    ]);
  });

  it("moves a thread whose instance was removed, in the group its other seats name", () => {
    const plan = seatFailureCommands(
      failed,
      context({ threadInstances: [seatA, seatB] }),
      // The removed seat is no longer listed at all.
      [seat(seatB)],
      nowMs,
      new Map([[seatB, "personal"]]),
      noChain,
    );
    assert.deepStrictEqual(targets(plan), [
      "seat-failure:thread:limited:run:limited:seat-b:claude-opus=>seat-b",
      "seat-failure-resume:thread:limited:run:limited",
    ]);
  });

  it("does not turn unknown or conflicting group history into an ungrouped move", () => {
    const chain = [{ driver: codex, model: "gpt-5" }];
    for (const threadInstances of [[seatA], [seatA, seatB, seatWork]]) {
      const plan = seatFailureCommands(
        failed,
        context({ threadInstances }),
        [seat(seatCodex, codex)],
        nowMs,
        new Map([
          [seatB, "personal"],
          [seatWork, "work"],
        ]),
        { ...noChain, chain },
      );
      assert.deepStrictEqual(plan, { type: "unknown-group" });
    }
  });

  it("keeps a listed ungrouped seat out of a previous work group", () => {
    const plan = seatFailureCommands(
      failed,
      context({ threadInstances: [seatA, seatWork] }),
      [seat(seatA), seat(seatWork)],
      nowMs,
      new Map([[seatWork, "work"]]),
      noChain,
    );
    assert.deepStrictEqual(plan, { type: "exhausted" });
  });

  it("walks down the chain across drivers, skipping a seat that failed earlier", () => {
    const chain: ReadonlyArray<ModelChainEntry> = [
      { driver: claudeAgent, model: "claude-opus", seatGroup: "personal" },
      { driver: codex, model: "gpt-5", seatGroup: "personal" },
    ];
    const plan = seatFailureCommands(
      failed,
      context({ deadInstances: [seatB] }),
      [seat(seatA), seat(seatB), seat(seatCodex, codex)],
      nowMs,
      groups,
      { move: false, waitForResetMs: 0, chain },
    );
    assert.deepStrictEqual(targets(plan), [
      "seat-failure:thread:limited:run:limited:seat-codex:gpt-5=>seat-codex",
      "seat-failure-resume:thread:limited:run:limited",
    ]);
  });

  it("tries a ready driver outside the configured chain before giving up", () => {
    const otherDriver = ProviderDriverKind.make("future-driver");
    const otherSeat = ProviderInstanceId.make("seat-other");
    const signedOut = ProviderInstanceId.make("seat-signed-out");
    const scopedGroups = new Map([
      ...groups,
      [otherSeat, "personal"],
      [signedOut, "personal"],
      [seatWork, "work"],
    ]);
    const catalog = [
      { ...seat(seatA).models[0]!, slug: "secondary" },
      { ...seat(seatA).models[0]!, slug: "primary", isDefault: true },
    ];
    const gateway = (
      id: ProviderInstanceId,
      auth: ServerProvider["auth"] = { status: "authenticated" },
    ) => seat(id, otherDriver, { models: catalog, installed: true, auth });
    const providers = [
      seat(seatA),
      seat(seatCodex, codex, { status: "error" }),
      gateway(seatWork),
      gateway(signedOut, { status: "unauthenticated" }),
      gateway(otherSeat),
    ];
    const rule = {
      ...noChain,
      chain: [{ driver: codex, model: "gpt-5", seatGroup: "personal" }],
      tryOtherSeats: true,
    };
    const plan = seatFailureCommands(failed, context(), providers, nowMs, scopedGroups, rule);
    assert.deepStrictEqual(targets(plan), [
      "seat-failure:thread:limited:run:limited:seat-other:primary=>seat-other",
      "seat-failure-resume:thread:limited:run:limited",
    ]);
    assert.deepStrictEqual(
      seatFailureCommands(failed, context(), providers, nowMs, scopedGroups, {
        ...rule,
        enabledInProject: (_project, instanceId) => instanceId !== otherSeat,
      }),
      { type: "exhausted" },
    );
    assert.deepStrictEqual(
      seatFailureCommands(failed, context(), providers, nowMs, scopedGroups, {
        ...rule,
        tryOtherSeats: false,
      }),
      { type: "exhausted" },
    );
  });

  it("uses a compatible fallback when the only configured model is limited", () => {
    const limited = failedThread(HOUR_MS, -3 * HOUR_MS);
    const providers = [
      seat(seatA),
      seat(seatCodex, codex, { installed: true, auth: { status: "authenticated" } }),
    ];
    const rule = {
      ...noChain,
      chain: [{ driver: claudeAgent, model: "claude-opus", seatGroup: "personal" }],
      tryOtherSeats: true,
    };
    const commands = seatMoveCommands(limited, context(), providers, nowMs, groups, rule);
    assert.deepStrictEqual(
      commands?.[0]?.type === "provider.switch" && commands[0].modelSelection,
      {
        instanceId: seatCodex,
        model: "gpt-5",
      },
    );
  });

  it("says so when every seat is dead, and plans nothing to retry", () => {
    const plan = seatFailureCommands(
      failed,
      context({ deadInstances: [seatB] }),
      [seat(seatA), seat(seatB), seat(seatCodex, codex, { status: "error" })],
      nowMs,
      groups,
      {
        move: false,
        waitForResetMs: 0,
        chain: [{ driver: codex, model: "gpt-5", seatGroup: "personal" }],
      },
    );
    assert.deepStrictEqual(plan, { type: "exhausted" });
  });

  it("never picks a work seat for a personal thread", () => {
    const plan = seatFailureCommands(
      failed,
      context(),
      [seat(seatA), seat(seatWork)],
      nowMs,
      new Map([
        [seatA, "personal"],
        [seatWork, "work"],
      ]),
      noChain,
    );
    assert.deepStrictEqual(plan, { type: "exhausted" });
  });

  it("continues once on another model the user picked on the failed seat", () => {
    const sonnet = seat(seatA, claudeAgent, {
      models: [
        { slug: "claude-opus", name: "O", isCustom: false, capabilities: null },
        { slug: "claude-sonnet", name: "S", isCustom: false, capabilities: null },
      ],
    });
    const picked = context({
      failedModel: "claude-opus",
      currentModelSelection: { instanceId: seatA, model: "claude-sonnet" },
    });
    assert.deepStrictEqual(
      targets(seatFailureCommands(failed, picked, [sonnet], nowMs, groups, noChain)),
      ["seat-failure-resume:thread:limited:run:limited"],
    );
    // The server's own move down the chain is no pick of the user's.
    assert.deepStrictEqual(
      seatFailureCommands(
        failed,
        { ...picked, movedByServer: true },
        [sonnet],
        nowMs,
        groups,
        noChain,
      ),
      { type: "exhausted" },
    );
  });

  it("continues on the seat the user already moved it to, and never moves it again", () => {
    const plan = seatFailureCommands(
      failed,
      context({ currentModelSelection: { instanceId: seatB, model: "claude-opus" } }),
      [seat(seatA), seat(seatB)],
      nowMs,
      groups,
      noChain,
    );
    assert.deepStrictEqual(targets(plan), ["seat-failure-resume:thread:limited:run:limited"]);
  });

  it("leaves a usage-limited thread to the limit rules and a snoozed one alone", () => {
    const limited = failedThread(HOUR_MS, -3 * HOUR_MS);
    assert.isNull(
      seatFailureCommands(limited, context(), [seat(seatA), seat(seatB)], nowMs, groups, noChain),
    );
    assert.isNull(
      seatMoveCommands(failed, context(), [seat(seatA), seat(seatB)], nowMs, groups, {
        move: true,
        waitForResetMs: HOUR_MS,
      }),
    );
    assert.isNull(
      seatFailureCommands(
        { ...failed, snoozedUntil: DateTime.makeUnsafe(nowMs + HOUR_MS) },
        context(),
        [seat(seatA), seat(seatB)],
        nowMs,
        groups,
        noChain,
      ),
    );
  });

  const sweepSeatFailure = (input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    /** Seat readings that arrive once the sweeps found the thread stuck. */
    readonly laterProviders?: ReadonlyArray<ServerProvider>;
  }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const sent: Array<string> = [];
      const notices: Array<{ id: string; runId: string; text: string }> = [];
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const failedRun = {
        id: failed.latestRunId,
        rootNodeId: null,
        providerThreadId: null,
        providerInstanceId: seatA,
      };
      const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      let providers = input.providers;
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              // The continue starts a new run, so the thread stops being a candidate once sent.
              getLimitRecoveryCandidates: () =>
                Effect.sync(() => (sent.length > 0 ? [] : [failed])),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
              getSeatMoveContext: () => Effect.succeed(context()),
              getThreadRecords: () =>
                Effect.sync(
                  () =>
                    ({
                      thread: { title: "Dealer" },
                      runs: [failedRun],
                      turnItems: notices.map((notice) => ({ id: notice.id })),
                    }) as never,
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) => Effect.sync(() => void sent.push(command.commandId)) as never,
            }),
            Layer.mock(EventSink.EventSinkV2)({
              write: (input) =>
                Effect.sync(() => {
                  for (const event of input.events)
                    if (
                      event.type === "turn-item.updated" &&
                      event.payload.type === "system_notice"
                    )
                      notices.push({
                        id: event.payload.id,
                        runId: event.payload.runId ?? "",
                        text: event.payload.message,
                      });
                }) as never,
            }),
            Layer.mock(IdAllocator.IdAllocatorV2)({
              derive: {
                runSignalTurnItem: ({ runId, signal }: { runId: string; signal: string }) =>
                  TurnItemId.make(`${runId}:${signal}`),
              } as never,
              allocate: { event: () => Effect.succeed("event:notice") } as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.sync(() => providers),
              streamChanges: Stream.fromQueue(providerChanges),
            }),
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:test")),
            } as never),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: false,
                snoozeLimitedThreads: false,
                moveLimitedThreads: false,
                limitWaitForResetMinutes: 60,
                modelChain: [],
                continueLimitedThreadsDownModelChain: false,
                providerInstances: {
                  [seatA]: { driver: claudeAgent, seatGroup: "personal" },
                  [seatB]: { driver: claudeAgent, seatGroup: "personal" },
                },
                projectSettingsOverrides: {},
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        // The failure is still the thread's latest: a run event wakes the next sweep.
        yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
        yield* TestClock.adjust("10 seconds");
        if (input.laterProviders === undefined) return;
        providers = input.laterProviders;
        yield* Queue.offer(providerChanges, providers);
        yield* TestClock.adjust("10 seconds");
      }).pipe(Effect.provide(layer));
      return { sent, notices };
    });

  it.effect("moves the thread and continues it once, not again on the next sweep", () =>
    Effect.gen(function* () {
      const { sent, notices } = yield* sweepSeatFailure({ providers: [seat(seatA), seat(seatB)] });
      assert.deepStrictEqual(sent, [
        "seat-failure:thread:limited:run:limited:seat-b:claude-opus",
        "seat-failure-resume:thread:limited:run:limited",
      ]);
      assert.deepStrictEqual(notices, []);
    }),
  );

  it.effect("tells the user once when every seat is dead, across sweeps", () =>
    Effect.gen(function* () {
      const { sent, notices } = yield* sweepSeatFailure({
        providers: [seat(seatA), seat(seatB, claudeAgent, { status: "error" })],
      });
      // A notice, never a message: a message would start a turn on the dead seat.
      assert.deepStrictEqual(sent, []);
      assert.lengthOf(notices, 1);
      assert.strictEqual(notices[0]?.id, "run:limited:seat-failure-stop");
      assert.strictEqual(notices[0]?.runId, "run:limited");
      assert.include(notices[0]?.text ?? "", 'Thread "Dealer" stopped');
      assert.include(notices[0]?.text ?? "", "Fix or add a seat, then send it a message.");
    }),
  );

  it.effect("continues a stuck thread once new seat readings show a live seat", () =>
    Effect.gen(function* () {
      const { sent, notices } = yield* sweepSeatFailure({
        providers: [seat(seatA), seat(seatB, claudeAgent, { status: "error" })],
        laterProviders: [seat(seatA), seat(seatB)],
      });
      assert.deepStrictEqual(sent, [
        "seat-failure:thread:limited:run:limited:seat-b:claude-opus",
        "seat-failure-resume:thread:limited:run:limited",
      ]);
      assert.deepStrictEqual(
        notices.map((notice) => notice.id),
        ["run:limited:seat-failure-stop"],
      );
    }),
  );
});

describe("a thread whose every seat is full", () => {
  // The work laptop on 2026-12-17: both Codex seats spent until 21 December, Claude Work
  // spent until 16:00 the same day, the chain Claude Opus first, then Codex Sol, both in "work".
  const claudeReset = "2026-12-17T16:00:00.000Z";
  const codex1Reset = "2026-12-21T22:50:40.000Z";
  const codex2Reset = "2026-12-21T23:09:17.000Z";
  const morning = Date.parse("2026-12-17T09:42:00.000Z");
  const afterClaudeReset = Date.parse("2026-12-17T16:01:00.000Z");
  const seat = (
    instanceId: string,
    driver: string,
    model: string,
    resetsAt: string,
    checkedAt: string,
  ) =>
    ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      status: "ready",
      models: [{ slug: model, name: model, isCustom: false, isDefault: true }],
      usageLimits: {
        checkedAt,
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 100, resetsAt }],
      },
    }) as unknown as ServerProvider;
  const seats = (checkedAt: string) => [
    seat("claudeAgent", "claudeAgent", "claude-opus-5-5", claudeReset, checkedAt),
    seat("codex-work-1", "codex", "gpt-6.2-sol", codex1Reset, checkedAt),
    seat("codex-work-2", "codex", "gpt-6.2-sol", codex2Reset, checkedAt),
  ];
  const groups: ReadonlyMap<string, string> = new Map(
    ["claudeAgent", "codex-work-1", "codex-work-2"].map((id) => [id, "work"] as const),
  );
  const chain: ReadonlyArray<ModelChainEntry> = [
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      model: "claude-opus-5-5",
      seatGroup: "work",
      instanceId: ProviderInstanceId.make("claudeAgent"),
    },
    { driver: ProviderDriverKind.make("codex"), model: "gpt-6.2-sol", seatGroup: "work" },
  ];
  // The laptop's settings: the chain is walked, seats of one driver are not swapped.
  const rule = { move: false, waitForResetMs: HOUR_MS, chain, tryOtherSeats: true };
  const limitedOn = (instanceId: string, model: string, resetAt: string, failedAtMs: number) => {
    const failedAt = DateTime.makeUnsafe(failedAtMs);
    const thread: ProjectionStore.ProjectionLimitRecoveryCandidate = {
      id: ThreadId.make(`thread:${instanceId}`),
      providerInstanceId: ProviderInstanceId.make(instanceId),
      status: "failed",
      lastErrorClass: "usage_limit",
      usageLimitResetAt: resetAt,
      latestRunId: RunId.make(`run:${instanceId}`),
      latestRunCompletedAt: failedAt,
      updatedAt: failedAt,
      archivedAt: null,
      settledOverride: null,
      pendingRuntimeRequest: null,
      limitRecovery: null,
      snoozedUntil: null,
    };
    const context: ProjectionStore.ProjectionSeatMoveContext = {
      failedInstanceId: ProviderInstanceId.make(instanceId),
      failedModel: model,
      currentModelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
      limitedInstances: [{ instanceId: ProviderInstanceId.make(instanceId), resetAt, model }],
    };
    return { thread, context };
  };
  // dotfiles: limited on the second Codex seat until 21 December.
  const dotfiles = limitedOn("codex-work-2", "gpt-6.2-sol", codex2Reset, morning - 60_000);
  // l3code: the user's pick of Claude Work, limited until 16:00.
  const l3code = limitedOn("claudeAgent", "claude-opus-5-5", claudeReset, morning - 60_000);

  it("waits for the first seat of its group or chain that frees, not only its own", () => {
    const readings = seats("2026-12-17T09:40:00.000Z");
    for (const { thread, context } of [dotfiles, l3code]) {
      assert.isNull(seatMoveCommands(thread, context, readings, morning, groups, rule));
      assert.deepStrictEqual(
        UsageLimitRecoveryWorker.limitedThreadContinuation(
          thread,
          context,
          readings,
          morning,
          groups,
          rule,
        ),
        { at: claudeReset, instanceId: ProviderInstanceId.make("claudeAgent") },
      );
    }
  });

  it("continues by itself on the first seat that frees, its own seat included", () => {
    // The readings were taken before Claude's reset, so they cannot tell any more.
    const readings = seats("2026-12-17T15:55:00.000Z");
    const moved = seatMoveCommands(
      dotfiles.thread,
      dotfiles.context,
      readings,
      afterClaudeReset,
      groups,
      rule,
    );
    assert.deepStrictEqual(
      moved?.map((command) => command.type),
      ["provider.switch", "message.dispatch"],
    );
    assert.deepStrictEqual(moved?.[0]?.type === "provider.switch" && moved[0].modelSelection, {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    });
    const resumed = seatMoveCommands(
      l3code.thread,
      l3code.context,
      readings,
      afterClaudeReset,
      groups,
      rule,
    );
    assert.deepStrictEqual(
      resumed?.map((command) => command.type),
      ["message.dispatch"],
    );
  });

  it("reuses a seat after a fresh quota epoch supersedes its earlier thread failure", () => {
    const now = Date.parse("2026-12-19T23:25:00.000Z");
    const { thread, context } = limitedOn(
      "claudeAgent",
      "claude-opus-5-5",
      "2026-12-24T16:00:00.000Z",
      Date.parse("2026-12-19T22:30:00.000Z"),
    );
    const previousCodexLimit = {
      instanceId: ProviderInstanceId.make("codex-work-1"),
      model: "gpt-6.2-sol",
      resetAt: "2026-12-21T22:50:40.000Z",
      failedAt: "2026-12-19T08:15:18.915Z",
    };
    const limits = {
      ...context,
      limitedInstances: [...context.limitedInstances, previousCodexLimit],
    };
    const checkedAt = "2026-12-19T23:24:56.095Z";
    const full = seats(checkedAt);
    const fresh = full.map((provider) =>
      provider.instanceId === previousCodexLimit.instanceId
        ? {
            ...provider,
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "primary",
                  kind: "weekly" as const,
                  label: "Weekly",
                  usedPercent: 1,
                  resetsAt: "2026-12-26T22:07:19.000Z",
                  windowDurationMins: 10_080,
                },
              ],
            },
          }
        : provider,
    );

    const commands = seatMoveCommands(thread, limits, fresh, now, groups, rule);
    assert.deepStrictEqual(
      commands?.map((command) => command.type),
      ["provider.switch", "message.dispatch"],
    );
    assert.deepStrictEqual(
      commands?.[0]?.type === "provider.switch" && commands[0].modelSelection,
      {
        instanceId: previousCodexLimit.instanceId,
        model: previousCodexLimit.model,
      },
    );
    assert.isNull(seatMoveCommands(thread, limits, full, now, groups, rule));
    const stale = fresh.map((provider) =>
      provider.instanceId === previousCodexLimit.instanceId
        ? {
            ...provider,
            usageLimits: { ...provider.usageLimits!, checkedAt: "2026-12-19T23:08:00.000Z" },
          }
        : provider,
    );
    assert.isNull(seatMoveCommands(thread, limits, stale, now, groups, rule));
    // A failure on that seat recorded after the fresh reading was taken blocks reuse.
    assert.isNull(
      seatMoveCommands(
        thread,
        {
          ...limits,
          limitedInstances: [
            ...limits.limitedInstances,
            { ...previousCodexLimit, failedAt: "2026-12-19T23:24:59.000Z" },
          ],
        },
        fresh,
        now,
        groups,
        rule,
      ),
    );
  });

  it("never waits for its own seat once that seat cannot run", () => {
    const readings = seats("2026-12-17T09:40:00.000Z").map((provider) =>
      provider.instanceId === "claudeAgent"
        ? ({ ...provider, status: "error", availability: "unavailable" } as ServerProvider)
        : provider,
    );
    assert.deepStrictEqual(
      UsageLimitRecoveryWorker.limitedThreadContinuation(
        l3code.thread,
        l3code.context,
        readings,
        morning,
        groups,
        rule,
      ),
      { at: codex1Reset, instanceId: ProviderInstanceId.make("codex-work-1") },
    );
  });

  it("keeps waiting on its own seat while fresh readings still show it full past the reset", () => {
    const stillFull = seats("2026-12-17T16:00:30.000Z").map((provider) =>
      provider.instanceId === "claudeAgent"
        ? ({
            ...provider,
            usageLimits: {
              ...provider.usageLimits!,
              windows: [
                { ...provider.usageLimits!.windows[0]!, resetsAt: "2026-12-17T18:00:00.000Z" },
              ],
            },
          } as ServerProvider)
        : provider,
    );
    assert.isNull(
      seatMoveCommands(l3code.thread, l3code.context, stillFull, afterClaudeReset, groups, rule),
    );
    assert.deepStrictEqual(
      UsageLimitRecoveryWorker.limitedThreadContinuation(
        l3code.thread,
        l3code.context,
        stillFull,
        afterClaudeReset,
        groups,
        rule,
      ),
      { at: "2026-12-17T18:00:00.000Z", instanceId: ProviderInstanceId.make("claudeAgent") },
    );
  });
});
