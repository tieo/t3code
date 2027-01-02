import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as RunPlacement from "../scheduling/RunPlacement.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly activeRunIds?: ReadonlyArray<RunId>;
  readonly start?: ProviderTurnStartService.ProviderTurnStartServiceV2Shape["start"];
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    Layer.effect(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
        ...control,
        ...(input.steer === undefined ? {} : { steer: input.steer }),
      })),
    ).pipe(
      Layer.provide(ProviderTurnControlService.layer),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        recordStartRetry: () => Effect.succeed({ attempt: 1 }),
        start: input.start ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  const decoratedProjection = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...store,
        getRunningRunIds: () =>
          input.activeRunIds === undefined
            ? store.getRunningRunIds()
            : Effect.succeed([...input.activeRunIds]),
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  return Layer.fresh(EffectWorker.layerExecutorWithOptions()).pipe(
    Layer.provide(Layer.merge(baseRuntime, Layer.merge(overrides, decoratedProjection))),
  );
}

it.effect(
  "a turn on a host under pressure with 50 active runs starts immediately with no deferrals",
  () =>
    Effect.gen(function* () {
      // state:svc.capacity=cpu-loaded,room
      // signal = "held" (load1 = 80 on 12 cores) with 50 active runs: none of
      // that may hold a provider turn start back.
      let attempts = 0;
      const executor = makeExecutorLayer({
        decorateThreads: (threads) => threads,
        activeRunIds: Array.from({ length: 50 }, (_, i) => RunId.make(`run:active-${i}`)),
        start: () =>
          Effect.suspend(() => {
            attempts++;
            return Effect.void;
          }),
      });
      const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
      const workerLayer = EffectWorker.layerWithOptions({ maxAttempts: 2 }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            executor,
            outboxLayer,
            Layer.succeed(RunPlacement.PressureHoldTime, Clock.currentTimeMillis),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { id, commandId, request } = staleStartEffect();
        yield* outbox.enqueue([{ id, commandId, request, threadId }]);
        yield* worker.runOnce();
        // Starts on the first drain: one attempt, effect succeeded, nothing pending.
        assert.equal(attempts, 1);
        const done = Option.getOrThrow(yield* outbox.get(id));
        assert.equal(done.status, "succeeded");
        assert.equal(done.attemptCount, 1);
        assert.equal(yield* worker.runOnce(), false);
      }).pipe(Effect.provide(workerLayer));
    }),
);

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

it.effect.each([
  { id: "gemini-session", initiallyStarted: ["claude-sonnet"] },
  { id: "account", initiallyStarted: [] },
])(
  "scopes delegation holds to the allowance that was exhausted ($id)",
  ({ id, initiallyStarted }) => {
    const instanceId = ProviderInstanceId.make("antigravity");
    const resetAt = DateTime.formatIso(DateTime.makeUnsafe(60_000));
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(1));
    const models = ["gemini-pro", "claude-sonnet"];
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [{ id, label: id, kind: "session", usedPercent: 100, resetsAt: resetAt }],
      },
    };
    return Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* launches.observe(instanceId, {
        resetAt,
        updatedAt: yield* DateTime.now,
        model: models[0]!,
      });
      const started: string[] = [];
      const slot = { capacity: 2, release: Effect.void };
      const batch = yield* Effect.forEach(
        models,
        (model) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(model);
            const { valid } = yield* launches.acquire(instanceId, threadId, attempt, slot, model);
            assert.isTrue(yield* valid);
            started.push(model);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, initiallyStarted);
      yield* TestClock.adjust("4 minutes");
      yield* Fiber.join(batch);
      assert.deepEqual([...started].sort(), [...models].sort());
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(
          Layer.provide(ProviderInstanceRegistry.layerEmpty),
          Layer.provide(ProviderRegistryMock.layer([provider])),
        ),
      ),
    );
  },
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("bounds a provider turn start that never answers instead of holding the thread", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-turn-start-timeout";
    const workerId = "worker-turn-start-timeout";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-turn-start-timeout"),
      threadId: ThreadId.make("thread:worker-turn-start-timeout"),
      request: {
        type: "provider-turn.start",
        runId: RunId.make("run:worker-turn-start-timeout"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerOutbox = Layer.succeed(EffectOutbox.EffectOutboxV2, {
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      retry: ({ error }: { readonly error: string }) =>
        Ref.update(retries, (existing) => [...existing, error]).pipe(Effect.as(true)),
    } as never);
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Effect.never,
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const runOnce = EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
    );
    const fiber = yield* runOnce.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("151 seconds");
    assert.equal(yield* Fiber.join(fiber), true);
    const retryError = (yield* Ref.get(retries))[0];
    assert.isDefined(retryError);
    assert.include(retryError, "Timed out");
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const providerTurnId = ProviderTurnId.make("provider-turn:steer");
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("provider-session:steer"),
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            steer: () => outcome,
            decorateThreads: (threads) => ({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(Effect.andThen(threads.getThreadRecords(id, fields, filter))),
            }),
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
  }),
);

it.effect.each([
  ["locked", new SqlError.LockTimeoutError({ cause: null })],
  ["full", SqlError.classifySqliteError({ errcode: 13, errno: 13 })],
] as const)("keeps requeueing a failed claim while the database is %s", ([state, reason]) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({ reason }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: `simulated database is ${state}`,
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

const staleAttemptId = RunAttemptId.make("run-attempt:stale-start");
const staleRootNodeId = NodeId.make("node:stale-start");

function staleStartEffect(updatedAt?: string) {
  const timestamp = DateTime.formatIso(DateTime.makeUnsafe(-Duration.toMillis(Duration.hours(1))));
  return {
    id: "effect:stale-start",
    commandId: CommandId.make("command:stale-start"),
    threadId,
    request: { type: "provider-turn.start", runId } as const,
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "wedged-worker",
    createdAt: timestamp,
    updatedAt: updatedAt ?? timestamp,
    completedAt: null,
    lastError: null,
  } satisfies EffectOutbox.OrchestrationEffectV2;
}

function sweepLayer(input: {
  readonly run:
    | {
        readonly status: string;
        readonly activeAttemptId: RunAttemptId;
        readonly rootNodeId: NodeId;
      }
    | undefined;
  readonly attempt?: unknown;
  readonly failed: Ref.Ref<
    ReadonlyArray<{ threadId: ThreadId; runId: RunId; attemptId: unknown; rootNodeId: unknown }>
  >;
  readonly terminalized: Ref.Ref<ReadonlyArray<string>>;
  readonly refreshed?: Ref.Ref<ReadonlyArray<string>>;
  readonly updatedAt?: string;
  readonly refreshSucceeded?: boolean;
}) {
  return Layer.mergeAll(
    Layer.succeed(EffectOutbox.EffectOutboxV2, {
      listStaleStartEffects: () => Effect.succeed([staleStartEffect(input.updatedAt)]),
      terminalizeStaleStartEffect: ({ effectId }: { readonly effectId: string }) =>
        Ref.update(input.terminalized, (existing) => [...existing, effectId]).pipe(Effect.as(true)),
      refreshStaleStartEffect: ({ effectId }: { readonly effectId: string }) =>
        input.refreshed === undefined
          ? Effect.succeed(false)
          : Ref.update(input.refreshed, (existing) => [...existing, effectId]).pipe(
              Effect.as(input.refreshSucceeded ?? true),
            ),
    } as never),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getTurnStartContext: () =>
        Effect.succeed({
          runs: input.run === undefined ? [] : [{ ...input.run, id: runId }],
          attempts: input.attempt === undefined ? [] : [input.attempt],
        } as never),
    } as never),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: (settle) =>
          Ref.update(input.failed, (existing) => [
            ...existing,
            {
              threadId: settle.threadId,
              runId: settle.runId,
              attemptId: settle.attemptId,
              rootNodeId: settle.rootNodeId,
            },
          ]),
        recordStartRetry: () => Effect.succeed({ attempt: 1 }),
        start: () => Effect.void,
      }),
    ),
  );
}

it.effect(
  "sweeping a stale start fails the starting run by its durable ids and terminalizes the row",
  () =>
    Effect.gen(function* () {
      const failed = yield* Ref.make<
        ReadonlyArray<{ threadId: ThreadId; runId: RunId; attemptId: unknown; rootNodeId: unknown }>
      >([]);
      const terminalized = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* EffectWorker.sweepStaleStarts.pipe(
        Effect.provide(
          sweepLayer({
            run: {
              status: "starting",
              activeAttemptId: staleAttemptId,
              rootNodeId: staleRootNodeId,
            },
            attempt: { id: staleAttemptId, status: "pending", providerTurnId: null },
            failed,
            terminalized,
          }),
        ),
      );
      assert.deepEqual(yield* Ref.get(failed), [
        {
          threadId,
          runId,
          attemptId: staleAttemptId,
          rootNodeId: staleRootNodeId,
        },
      ]);
      assert.deepEqual(yield* Ref.get(terminalized), ["effect:stale-start"]);
    }),
);

it.effect("sweeping requeues a stale start that is still cycling through deferral retries", () =>
  Effect.gen(function* () {
    const failed = yield* Ref.make<
      ReadonlyArray<{ threadId: ThreadId; runId: RunId; attemptId: unknown; rootNodeId: unknown }>
    >([]);
    const terminalized = yield* Ref.make<ReadonlyArray<string>>([]);
    const refreshed = yield* Ref.make<ReadonlyArray<string>>([]);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    for (const refreshSucceeded of [true, false]) {
      yield* EffectWorker.sweepStaleStarts.pipe(
        Effect.provide(
          sweepLayer({
            run: {
              status: "starting",
              activeAttemptId: staleAttemptId,
              rootNodeId: staleRootNodeId,
            },
            attempt: { id: staleAttemptId, status: "pending", providerTurnId: null },
            failed,
            terminalized,
            refreshed,
            refreshSucceeded,
            updatedAt,
          }),
        ),
      );
    }
    assert.deepEqual(yield* Ref.get(failed), []);
    assert.deepEqual(yield* Ref.get(terminalized), []);
    assert.deepEqual(yield* Ref.get(refreshed), ["effect:stale-start", "effect:stale-start"]);
  }),
);

it.effect("sweeping leaves a run that already started alone", () =>
  Effect.gen(function* () {
    const failed = yield* Ref.make<
      ReadonlyArray<{ threadId: ThreadId; runId: RunId; attemptId: unknown; rootNodeId: unknown }>
    >([]);
    const terminalized = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* EffectWorker.sweepStaleStarts.pipe(
      Effect.provide(
        sweepLayer({
          run: {
            status: "running",
            activeAttemptId: staleAttemptId,
            rootNodeId: staleRootNodeId,
          },
          failed,
          terminalized,
        }),
      ),
    );
    assert.deepEqual(yield* Ref.get(failed), []);
    assert.deepEqual(yield* Ref.get(terminalized), []);
  }),
);

it.effect("sweeping terminalizes an orphaned stale start whose run is gone", () =>
  Effect.gen(function* () {
    const failed = yield* Ref.make<
      ReadonlyArray<{ threadId: ThreadId; runId: RunId; attemptId: unknown; rootNodeId: unknown }>
    >([]);
    const terminalized = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* EffectWorker.sweepStaleStarts.pipe(
      Effect.provide(sweepLayer({ run: undefined, failed, terminalized })),
    );
    assert.deepEqual(yield* Ref.get(failed), []);
    assert.deepEqual(yield* Ref.get(terminalized), ["effect:stale-start"]);
  }),
);

// state:agent.session=running,interrupted
it.effect("sweeping recovers a silent running orphan once and leaves reporting runs alone", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<
      ReadonlyArray<{ readonly commandId: string; readonly runId: RunId }>
    >([]);
    const startedMs =
      DateTime.toEpochMillis(yield* DateTime.now) - Duration.toMillis(Duration.hours(2));
    const started = DateTime.makeUnsafe(startedMs);
    const runs = yield* Ref.make<{
      readonly orphan: { readonly status: string };
      readonly assigned: { readonly status: string };
      readonly reporting: { readonly status: string };
    }>({
      orphan: { status: "running" },
      assigned: { status: "running" },
      reporting: { status: "running" },
    });
    const runIdFor = (name: string) => RunId.make(`run:${name}`);
    const recordsFor = Effect.fnUntraced(function* (candidateRunId: RunId) {
      const state = yield* Ref.get(runs);
      const status =
        candidateRunId === runIdFor("orphan")
          ? state.orphan.status
          : candidateRunId === runIdFor("assigned")
            ? state.assigned.status
            : state.reporting.status;
      const attemptId = RunAttemptId.make(`run-attempt:${String(candidateRunId)}`);
      return {
        runs: [
          {
            id: candidateRunId,
            status,
            startedAt: started,
            activeAttemptId: attemptId,
          },
        ],
        attempts: [
          {
            id: attemptId,
            status: "running",
            providerTurnId:
              candidateRunId === runIdFor("assigned")
                ? ProviderTurnId.make("provider-turn:assigned")
                : null,
          },
        ],
        turnItems:
          candidateRunId === runIdFor("reporting")
            ? [{ updatedAt: DateTime.makeUnsafe(startedMs + 60_000) }]
            : [{ updatedAt: DateTime.makeUnsafe(startedMs - 60_000) }],
      };
    });
    const layer = Layer.mergeAll(
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        listRunningRunRefs: () =>
          Effect.succeed([
            { threadId, runId: runIdFor("orphan") },
            { threadId, runId: runIdFor("assigned") },
            { threadId, runId: runIdFor("reporting") },
          ]),
        getThreadRecords: (
          _threadId: ThreadId,
          _fields: unknown,
          filter?: { turnItemRunIds?: ReadonlyArray<RunId> },
        ) => recordsFor(filter!.turnItemRunIds![0]!),
      } as never),
      Layer.succeed(ThreadManagementService.ThreadManagementService, {
        dispatch: (command: { readonly commandId: string; readonly runId: RunId }) =>
          Ref.update(dispatched, (existing) => [...existing, command]).pipe(
            Effect.andThen(
              Ref.update(runs, (current) => ({ ...current, orphan: { status: "interrupted" } })),
            ),
            Effect.as({} as never),
          ),
      } as never),
    );
    yield* EffectWorker.sweepSilentRunningRuns.pipe(Effect.provide(layer));
    const first = yield* Ref.get(dispatched);
    assert.equal(first.length, 1);
    assert.equal(first[0]!.runId, runIdFor("orphan"));
    assert.include(first[0]!.commandId, "silent-running-recovery");
    // The interrupt settled the orphan, so a second sweep dispatches nothing more.
    yield* EffectWorker.sweepSilentRunningRuns.pipe(Effect.provide(layer));
    assert.equal((yield* Ref.get(dispatched)).length, 1);
  }),
);

it.effect(
  "a start failure without attempt ids terminalizes at the attempt budget instead of retrying forever",
  () =>
    Effect.gen(function* () {
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:start-without-attempt-ids",
        commandId: CommandId.make("command:start-without-attempt-ids"),
        threadId,
        request: { type: "provider-turn.start", runId },
        status: "running",
        attemptCount: 5,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      const failed = yield* Ref.make<ReadonlyArray<string>>([]);
      const retried = yield* Ref.make<ReadonlyArray<string>>([]);
      const layerOutbox = Layer.succeed(EffectOutbox.EffectOutboxV2, {
        claimNext: () => Effect.succeedSome(claimedEffect),
        get: () => Effect.succeedSome(claimedEffect),
        awaitCancellation: () => Effect.never,
        clearCancellation: () => Effect.void,
        fail: ({ effectId }: { readonly effectId: string }) =>
          Ref.update(failed, (existing) => [...existing, effectId]).pipe(Effect.as(true)),
        retry: ({ effectId }: { readonly effectId: string }) =>
          Ref.update(retried, (existing) => [...existing, effectId]).pipe(Effect.as(true)),
      } as never);
      const layerExecutor = Layer.succeed(
        EffectWorker.OrchestrationEffectExecutorV2,
        EffectWorker.OrchestrationEffectExecutorV2.of({
          execute: ({ id }) =>
            Effect.fail(
              new EffectWorker.OrchestrationEffectExecutionError({
                effectId: id,
                effectType: "provider-turn.start",
                cause: new ProviderTurnStartService.ProviderTurnStartError({ runId }),
              }),
            ),
        }),
      );
      const layerWorker = EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
        Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
      );
      const worked = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
        Effect.flatMap((worker) => worker.runOnce()),
        Effect.provide(layerWorker),
      );
      assert.isTrue(worked);
      assert.deepEqual(yield* Ref.get(failed), ["effect:start-without-attempt-ids"]);
      assert.deepEqual(yield* Ref.get(retried), []);
    }),
);

it.effect("a start that hung before its attempt was captured settles by the durable run ids", () =>
  Effect.gen(function* () {
    const settled = yield* Ref.make<
      ReadonlyArray<{ threadId: ThreadId; runId: RunId; attemptId: unknown; rootNodeId: unknown }>
    >([]);
    const layerDatabase = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "effect-worker-start-without-ids" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: layerDatabase, runEffectWorker: false, settings: {} },
    );
    const layerProjection = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...projectionStore,
          getRun: () =>
            Effect.succeed({
              status: "starting",
              requestedAt: DateTime.makeUnsafe(0),
              activeAttemptId: staleAttemptId,
              rootNodeId: staleRootNodeId,
            } as never),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));
    const layer = Layer.fresh(EffectWorker.layerExecutor).pipe(
      Layer.provide(
        Layer.mergeAll(
          baseRuntime,
          layerProjection,
          Layer.succeed(
            ProviderTurnStartService.ProviderTurnStartServiceV2,
            ProviderTurnStartService.ProviderTurnStartServiceV2.of({
              start: () =>
                Effect.fail(new ProviderTurnStartService.ProviderTurnStartError({ runId })),
              failStartingRun: (settle) =>
                Ref.update(settled, (existing) => [
                  ...existing,
                  {
                    threadId: settle.threadId,
                    runId: settle.runId,
                    attemptId: settle.attemptId,
                    rootNodeId: settle.rootNodeId,
                  },
                ]),
              recordStartRetry: () => Effect.succeed({ attempt: 1 }),
            }),
          ),
          Layer.succeed(
            RunFinalizationService.RunFinalizationService,
            RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
          ),
          Layer.succeed(
            RuntimeRequestService.RuntimeRequestServiceV2,
            RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
          ),
          Layer.succeed(
            CheckpointRollbackService.CheckpointRollbackServiceV2,
            CheckpointRollbackService.CheckpointRollbackServiceV2.of({
              execute: () => Effect.void,
            }),
          ),
          ServerSettings.layerTest({}),
          ProviderTurnControlService.layer.pipe(
            Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
            Layer.provide(baseRuntime),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute(staleStartEffect(), { willRetry: false });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(settled), [
      {
        threadId,
        runId,
        attemptId: staleAttemptId,
        rootNodeId: staleRootNodeId,
      },
    ]);
  }),
);

it.effect(
  "starts every turn immediately: no sender cap, pressure hold, local limit, or wake pacing ever defers a start",
  () =>
    Effect.gen(function* () {
      const placementChecks = new Map<RunId, number>();
      const started = yield* Ref.make<ReadonlyArray<{ threadId: ThreadId; runId: RunId }>>([]);
      const orchestratorThreadId = ThreadId.make("mcp:c357b71b-34a7-4ae1-96df-8319a87ea3f1");
      const running = new Set<RunId>();
      const messagesByRun = new Map<
        RunId,
        {
          readonly createdBy: "user" | "agent";
          readonly senderThreadId?: ThreadId;
        }
      >();
      const targetThreads = Array.from({ length: 5 }, (_, i) => ({
        threadId: ThreadId.make(`thread:wake-target-${i + 1}`),
        runId: RunId.make(`run:wake-target-${i + 1}`),
      }));
      const delegatedTarget = targetThreads[3]!;
      for (const entry of targetThreads) {
        messagesByRun.set(entry.runId, {
          createdBy: "agent",
          senderThreadId: orchestratorThreadId,
        });
      }
      const humanThreadId = ThreadId.make("thread:human-direct");
      const humanRunId = RunId.make("run:human-direct");
      messagesByRun.set(humanRunId, { createdBy: "user" });
      const pinnedThreadId = ThreadId.make("thread:pinned-coordinator");
      const pinnedRunId = RunId.make("run:pinned-coordinator");
      messagesByRun.set(pinnedRunId, {
        createdBy: "agent",
        senderThreadId: orchestratorThreadId,
      });
      const listedThreadId = ThreadId.make("thread:listed-priority");
      const listedRunId = RunId.make("run:listed-priority");
      messagesByRun.set(listedRunId, {
        createdBy: "agent",
        senderThreadId: orchestratorThreadId,
      });
      const recentHumanThreadId = ThreadId.make("thread:recent-human-two-hours");
      const recentHumanRunId = RunId.make("run:recent-human-two-hours");
      messagesByRun.set(recentHumanRunId, {
        createdBy: "agent",
        senderThreadId: orchestratorThreadId,
      });
      const quietThreadId = ThreadId.make("thread:quiet-thirteen-hours");
      const quietRunId = RunId.make("run:quiet-thirteen-hours");
      messagesByRun.set(quietRunId, {
        createdBy: "agent",
        senderThreadId: orchestratorThreadId,
      });
      // state:humanAge=2h,13h
      const priorityTestNowMs = yield* Clock.currentTimeMillis;
      const deletedThreadId = ThreadId.make("thread:deleted");
      const deletedRunId = RunId.make("run:deleted");
      messagesByRun.set(deletedRunId, {
        createdBy: "agent",
        senderThreadId: orchestratorThreadId,
      });
      const agedThreadId = ThreadId.make("thread:aged-start");
      const agedRunId = RunId.make("run:aged-start");
      messagesByRun.set(agedRunId, { createdBy: "agent" });
      let agedRequestedAt = DateTime.makeUnsafe(0);
      const requestedAtByRun = new Map<RunId, DateTime.Utc>();
      const wakeSeededAt = yield* DateTime.now;
      for (const entry of targetThreads) requestedAtByRun.set(entry.runId, wakeSeededAt);
      requestedAtByRun.set(deletedRunId, wakeSeededAt);
      requestedAtByRun.set(agedRunId, wakeSeededAt);

      const layerDatabase = SqlitePersistence.layerMemory;
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "effect-worker-wake-burst" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: layerDatabase, runEffectWorker: false, settings: {} },
      );
      const layerProjection = Layer.effect(
        ProjectionStore.ProjectionStoreV2,
        Effect.gen(function* () {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          return ProjectionStore.ProjectionStoreV2.of({
            ...projectionStore,
            getRunningRunIds: () => Effect.sync(() => [...running]),
            getThreadRecords: (targetThreadId, fields, filter) =>
              targetThreadId === delegatedTarget.threadId &&
              filter?.providerThreadIds?.includes(providerThreadId)
                ? Effect.succeed({
                    providerThreads: [
                      {
                        id: providerThreadId,
                        status: "not_loaded",
                        appThreadId: delegatedTarget.threadId,
                        ownerNodeId: null,
                        nativeThreadRef: null,
                        nativeConversationHeadRef: null,
                        forkedFrom: null,
                        handoffIds: [],
                      },
                    ],
                  } as never)
                : projectionStore.getThreadRecords(targetThreadId, fields, filter),
            getRun: (_targetThreadId, targetRunId) => {
              const requestedAt =
                targetRunId === agedRunId ? agedRequestedAt : requestedAtByRun.get(targetRunId);
              if (requestedAt === undefined) return Effect.succeed(undefined);
              return Effect.succeed({
                requestedAt,
                status: "starting",
                ...(targetRunId === delegatedTarget.runId
                  ? { ordinal: 1, startedAt: null, providerThreadId }
                  : {}),
              } as never);
            },
            getRunMessage: (_threadId, targetRunId) => {
              const message = messagesByRun.get(targetRunId);
              return Effect.succeed(
                message === undefined ? undefined : ({ ...message, role: "user" } as never),
              );
            },
            getThreadShell: (targetThreadId) => {
              if (targetThreadId === delegatedTarget.threadId) {
                return Effect.succeed({
                  lineage: {
                    relationshipToParent: "subagent",
                    parentThreadId: orchestratorThreadId,
                  },
                } as never);
              }
              return Effect.succeed(
                targetThreadId === listedThreadId
                  ? ({ pinnedAt: null, latestUserAuthoredMessageAt: null } as never)
                  : targetThreadId === recentHumanThreadId
                    ? ({
                        pinnedAt: null,
                        latestUserAuthoredMessageAt: DateTime.makeUnsafe(
                          priorityTestNowMs - 2 * 60 * 60_000,
                        ),
                      } as never)
                    : targetThreadId === quietThreadId
                      ? ({
                          pinnedAt: null,
                          latestUserAuthoredMessageAt: DateTime.makeUnsafe(
                            priorityTestNowMs - 13 * 60 * 60_000,
                          ),
                        } as never)
                      : targetThreadId === pinnedThreadId
                        ? ({
                            pinnedAt: {},
                            latestUserAuthoredMessageAt: null,
                            delegatedFrom: {},
                            handoff: { state: "pending" },
                          } as never)
                        : targetThreadId === deletedThreadId
                          ? ({
                              deletedAt: {},
                              pinnedAt: null,
                              latestUserAuthoredMessageAt: null,
                            } as never)
                          : (null as never),
              );
            },
          });
        }),
      ).pipe(Layer.provide(baseRuntime));
      const layerPlacement = Layer.effect(
        RunPlacement.RunPlacement,
        Deferred.make<RunPlacement.PlaceRun>().pipe(
          Effect.tap((placement) =>
            Deferred.succeed(placement, (_threadId, runId) =>
              Effect.sync(() => {
                placementChecks.set(runId, (placementChecks.get(runId) ?? 0) + 1);
                return false;
              }),
            ),
          ),
        ),
      );
      const layerExecutor = Layer.fresh(EffectWorker.layerExecutorWithOptions()).pipe(
        Layer.provide(
          Layer.mergeAll(
            baseRuntime,
            layerProjection,
            layerPlacement,
            Layer.succeed(
              ProviderTurnStartService.ProviderTurnStartServiceV2,
              ProviderTurnStartService.ProviderTurnStartServiceV2.of({
                start: ({ threadId: startedThreadId, runId: startedRunId }) =>
                  Ref.update(started, (existing) => [
                    ...existing,
                    { threadId: startedThreadId, runId: startedRunId },
                  ]).pipe(Effect.tap(() => Effect.sync(() => running.add(startedRunId)))),
                failStartingRun: () => Effect.void,
                recordStartRetry: () => Effect.succeed({ attempt: 1 }),
              }),
            ),
            Layer.succeed(
              RunFinalizationService.RunFinalizationService,
              RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
            ),
            Layer.succeed(
              RuntimeRequestService.RuntimeRequestServiceV2,
              RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
            ),
            Layer.succeed(
              CheckpointRollbackService.CheckpointRollbackServiceV2,
              CheckpointRollbackService.CheckpointRollbackServiceV2.of({
                execute: () => Effect.void,
              }),
            ),
            ServerSettings.layerTest({ startPriorityThreadIds: [listedThreadId] }),
            ProviderTurnControlService.layer.pipe(
              Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
              Layer.provide(baseRuntime),
            ),
          ),
        ),
      );
      const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
      const layerWorker = EffectWorker.layerWithOptions({ workerId: "wake-burst-worker" }).pipe(
        Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
      );
      const layerEnv = Layer.mergeAll(layerDatabase, layerOutbox, layerWorker);

      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const startEffect = (
          name: string,
          threadIdArg: ThreadId,
          runScope: RunId,
          extra?: { readonly fromQueue?: boolean },
        ) => ({
          id: `effect:${name}`,
          threadId: threadIdArg,
          commandId: CommandId.make(`command:${name}`),
          request: {
            type: "provider-turn.start" as const,
            runId: runScope,
            ...(extra?.fromQueue === true ? { fromQueue: true as const } : {}),
          },
        });
        const startedRunIds = () =>
          Ref.get(started).pipe(Effect.map((entries) => entries.map((entry) => entry.runId)));

        // Five automatic wakes from one sender thread: all start on the first
        // drain. No sender-thread cap, rate cap, or concurrency cap holds them.
        yield* outbox.enqueue(
          targetThreads.map((entry, idx) =>
            startEffect(`wake-${idx + 1}`, entry.threadId, entry.runId),
          ),
        );
        yield* worker.drain(10);
        assert.deepEqual(
          (yield* Ref.get(started)).map((entry) => entry.threadId),
          targetThreads.map((entry) => entry.threadId),
        );
        for (const entry of targetThreads) {
          const done = Option.getOrThrow(
            yield* outbox.get(`effect:wake-${targetThreads.indexOf(entry) + 1}`),
          );
          assert.equal(done.status, "succeeded");
          assert.equal(done.attemptCount, 1);
          assert.equal(placementChecks.get(entry.runId), 1);
        }

        // A direct human message starts immediately too.
        yield* outbox.enqueue([startEffect("human-direct", humanThreadId, humanRunId)]);
        yield* worker.drain(5);
        assert.isTrue((yield* startedRunIds()).includes(humanRunId));

        // A loaded host with ten running turns: every new start still starts.
        while (running.size < 10) running.add(RunId.make(`run:active-${running.size}`));
        const burst = Array.from({ length: 10 }, (_, i) => {
          const id = RunId.make(`run:loaded-${i}`);
          messagesByRun.set(id, {
            createdBy: "agent",
            senderThreadId: ThreadId.make(`thread:loaded-sender-${i}`),
          });
          requestedAtByRun.set(id, wakeSeededAt);
          return startEffect(
            `loaded-${i}`,
            ThreadId.make(`thread:loaded-${i}`),
            id,
            i % 2 === 0 ? { fromQueue: true } : {},
          );
        });
        yield* outbox.enqueue(burst);
        yield* worker.drain(15);
        for (const entry of burst) {
          assert.equal(Option.getOrThrow(yield* outbox.get(entry.id)).status, "succeeded");
          assert.isTrue((yield* startedRunIds()).includes(entry.request.runId));
        }

        // Pinned, listed, recent-human, quiet, and aged starts all start at once;
        // none of them needed an exemption because there is no gate left to exempt from.
        yield* outbox.enqueue([startEffect("pinned", pinnedThreadId, pinnedRunId)]);
        agedRequestedAt = DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 31 * 60_000);
        yield* outbox.enqueue([startEffect("aged", agedThreadId, agedRunId)]);
        for (const [name, threadScope, runScope] of [
          ["recent-human", recentHumanThreadId, recentHumanRunId],
          ["listed", listedThreadId, listedRunId],
          ["quiet", quietThreadId, quietRunId],
        ] as const) {
          requestedAtByRun.set(runScope, wakeSeededAt);
          yield* outbox.enqueue([startEffect(name, threadScope, runScope)]);
        }
        yield* worker.drain(10);
        for (const runScope of [
          pinnedRunId,
          agedRunId,
          recentHumanRunId,
          listedRunId,
          quietRunId,
        ]) {
          assert.isTrue((yield* startedRunIds()).includes(runScope));
        }

        // A deleted thread's start is swallowed: succeeded with no provider start.
        const startedBeforeDeleted = (yield* Ref.get(started)).length;
        yield* outbox.enqueue([startEffect("deleted", deletedThreadId, deletedRunId)]);
        yield* worker.drain(5);
        assert.equal((yield* Ref.get(started)).length, startedBeforeDeleted);
        assert.equal(Option.getOrThrow(yield* outbox.get("effect:deleted")).status, "succeeded");

        // Severe-load wake slots do not exist: fresh and long-waiting wakes all start.
        running.clear();
        const nowMs = yield* Clock.currentTimeMillis;
        for (const [name, ageMinutes] of [
          ["slot-1", 0],
          ["slot-2", 0],
          ["waited-11-minutes", 11],
          ["waited-31-minutes", 31],
        ] as const) {
          const runScope = RunId.make(`run:${name}`);
          messagesByRun.set(runScope, { createdBy: "agent" });
          requestedAtByRun.set(runScope, DateTime.makeUnsafe(nowMs - ageMinutes * 60_000));
          yield* outbox.enqueue([startEffect(name, ThreadId.make(`thread:${name}`), runScope)]);
        }
        yield* worker.drain(10);
        for (const name of ["slot-1", "slot-2", "waited-11-minutes", "waited-31-minutes"]) {
          assert.isTrue((yield* startedRunIds()).includes(RunId.make(`run:${name}`)));
          assert.equal(Option.getOrThrow(yield* outbox.get(`effect:${name}`)).status, "succeeded");
        }

        // state:svc.capacity=cpu-loaded,room
        // Held pressure signal: all 28 waiting starts begin on the first drain,
        // with zero deferrals left pending.
        const waiting = Array.from({ length: 28 }, (_, index) => {
          const key = String(index).padStart(2, "0");
          const id = RunId.make(`run:room-${key}`);
          messagesByRun.set(id, { createdBy: "agent", senderThreadId: orchestratorThreadId });
          requestedAtByRun.set(id, wakeSeededAt);
          return startEffect(`room-${key}`, ThreadId.make(`thread:room-${key}`), id);
        });
        yield* outbox.enqueue(waiting);
        yield* worker.drain(30);
        for (const entry of waiting) {
          assert.equal(Option.getOrThrow(yield* outbox.get(entry.id)).status, "succeeded");
          assert.isTrue((yield* startedRunIds()).includes(entry.request.runId));
        }
        assert.equal(yield* worker.runOnce(), false);
      }).pipe(Effect.provide(layerEnv));
    }),
);

it.effect("sweeping leaves a starting run whose attempt already reached the provider alone", () =>
  Effect.gen(function* () {
    const failed = yield* Ref.make<
      ReadonlyArray<{ threadId: ThreadId; runId: RunId; attemptId: unknown; rootNodeId: unknown }>
    >([]);
    const terminalized = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* EffectWorker.sweepStaleStarts.pipe(
      Effect.provide(
        sweepLayer({
          run: {
            status: "starting",
            activeAttemptId: staleAttemptId,
            rootNodeId: staleRootNodeId,
          },
          attempt: {
            id: staleAttemptId,
            status: "pending",
            providerTurnId: ProviderTurnId.make("provider-turn:stale-start"),
          },
          failed,
          terminalized,
        }),
      ),
    );
    assert.deepEqual(yield* Ref.get(failed), []);
    assert.deepEqual(yield* Ref.get(terminalized), []);
  }),
);
