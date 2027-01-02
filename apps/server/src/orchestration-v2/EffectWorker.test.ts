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
import * as SqlClient from "effect/sql/SqlClient";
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
import { classifyHostHealth } from "./hostHealth.ts";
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
  readonly readHostHealth?: () => ReturnType<typeof classifyHostHealth>;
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
  return Layer.fresh(
    EffectWorker.layerExecutorWithOptions(
      input.readHostHealth === undefined ? {} : { readHostHealth: input.readHostHealth },
    ),
  ).pipe(Layer.provide(Layer.merge(baseRuntime, overrides)));
}

it.effect("a red host and cooldown preserve the final provider attempt until healthy", () =>
  Effect.gen(function* () {
    // state:svc.capacity=room,cpu-loaded
    let health = classifyHostHealth(48, 12);
    let attempts = 0;
    const executor = makeExecutorLayer({
      decorateThreads: (threads) => threads,
      readHostHealth: () => health,
      start: () =>
        Effect.suspend(() => {
          attempts++;
          return attempts === 1
            ? Effect.fail(new ProviderTurnStartService.ProviderTurnStartError({ runId }))
            : Effect.void;
        }),
    });
    const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
    const workerLayer = EffectWorker.layerWithOptions({ maxAttempts: 2 }).pipe(
      Layer.provideMerge(Layer.merge(executor, outboxLayer)),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { id, commandId, request } = staleStartEffect();
      yield* outbox.enqueue([{ id, commandId, request, threadId }]);
      yield* worker.runOnce();
      yield* TestClock.adjust("5 seconds");
      health = classifyHostHealth(1, 12);
      assert.isTrue(yield* worker.runOnce());
      assert.equal(attempts, 1);
      health = classifyHostHealth(48, 12);
      for (let i = 0; i < 5; i++) {
        yield* TestClock.adjust("60 seconds");
        assert.isTrue(yield* worker.runOnce());
        const pending = Option.getOrThrow(yield* outbox.get(id));
        assert.equal(pending.status, "pending");
        assert.equal(pending.attemptCount, 1);
      }
      assert.equal(attempts, 1);
      health = classifyHostHealth(1, 12);
      yield* TestClock.adjust("60 seconds");
      yield* worker.drain(3);
      assert.equal(attempts, 2);
      assert.equal(Option.getOrThrow(yield* outbox.get(id)).status, "succeeded");
    }).pipe(Effect.provide(workerLayer));
  }),
);

// 2026-12-26: pressure deferrals retried at a fixed 3 s for 35+ min,
// re-entering placement and logging every few seconds. Consecutive
// deferrals back off exponentially to a 4 min cap; the first stays 3 s.
it("backs off consecutive pressure deferrals exponentially to a cap", () => {
  const delay = EffectWorker.pressureDeferralRetryDelayMs;
  assert.equal(delay(1), 3_000);
  assert.equal(delay(2), 6_000);
  assert.equal(delay(3), 12_000);
  assert.equal(delay(7), 192_000);
  assert.equal(delay(8), EffectWorker.PRESSURE_DEFERRAL_MAX_MS);
  assert.equal(delay(50), EffectWorker.PRESSURE_DEFERRAL_MAX_MS);
  const retry = EffectWorker.startRetryBeforeExemption;
  const age = 594_000;
  for (const reason of ["sender_thread_cap", "rate_cap", "pressure_hold"] as const) {
    assert.equal(retry(reason, delay(8), age), 6_000);
    assert.equal(retry(reason, delay(1), age), 3_000);
  }
  assert.equal(retry("local_turn_limit", delay(8), 1_794_000), delay(8));
  assert.equal(retry("local_turn_limit", delay(8), age), delay(8));
  assert.equal(retry("concurrency_cap", delay(8), age), delay(8));
  assert.equal(retry("capacity_unavailable", delay(8), age), delay(8));
  assert.equal(retry("rate_cap", delay(8), undefined), delay(8));
});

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
  "paces automatic wakes past 3 other threads in 60s when load/core > 1.0, never drops them, and keeps human messages exempt",
  () =>
    Effect.gen(function* () {
      const placementChecks = new Map<RunId, number>();
      const started = yield* Ref.make<ReadonlyArray<{ threadId: ThreadId; runId: RunId }>>([]);
      const sinkEvents = yield* Ref.make<
        ReadonlyArray<{
          readonly type: string;
          readonly runId?: RunId;
          readonly payload: { readonly startDeferral?: { readonly reason: string } };
        }>
      >([]);
      const orchestratorThreadId = ThreadId.make("mcp:c357b71b-34a7-4ae1-96df-8319a87ea3f1");
      const currentHealth = yield* Ref.make(classifyHostHealth(15, 12)); // 1.25 load/core (> 1.0)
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
      const ordinaryTarget = targetThreads[4]!;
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
            getRun: (_targetThreadId, targetRunId) =>
              Effect.gen(function* () {
                const requestedAt =
                  targetRunId === agedRunId ? agedRequestedAt : requestedAtByRun.get(targetRunId);
                if (requestedAt === undefined) return undefined;
                // Overlay the latest deferral event, as the real projection would.
                const events = yield* Ref.get(sinkEvents);
                const latestDeferralEvent = [...events]
                  .reverse()
                  .find((event) => event.runId === targetRunId && event.type === "run.updated");
                return {
                  requestedAt,
                  status: "starting",
                  startDeferral: latestDeferralEvent?.payload.startDeferral,
                  ...(targetRunId === delegatedTarget.runId
                    ? { ordinal: 1, startedAt: null, providerThreadId }
                    : {}),
                } as never;
              }),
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
      let heldSince: number | undefined;
      let signal: "absent" | "held" | "open" | "stale" | "hung" | "late" = "absent";
      let reading = yield* Deferred.make<void>();
      const roomTime = Effect.gen(function* () {
        yield* Deferred.succeed(reading, undefined);
        const now = yield* Clock.currentTimeMillis;
        if (signal === "hung") return yield* Effect.never;
        if (signal === "late") yield* Effect.sleep("1 second");
        return signal === "absent" ? undefined : signal === "stale" ? now - 15_001 : now;
      });
      const agedThreadId = ThreadId.make("thread:aged-start");
      const agedRunId = RunId.make("run:aged-start");
      messagesByRun.set(agedRunId, { createdBy: "agent" });
      let agedRequestedAt = DateTime.makeUnsafe(0);
      // Starts that never answer keep their wake slots taken.
      const hanging = new Map<RunId, Deferred.Deferred<void>>();
      const requestedAtByRun = new Map<RunId, DateTime.Utc>();
      // Wake targets read as starting runs (age ~0) so deferral writes apply.
      const wakeSeededAt = yield* DateTime.now;
      for (const entry of targetThreads) requestedAtByRun.set(entry.runId, wakeSeededAt);
      let healthSnapshot = classifyHostHealth(15, 12);
      const layerSinkCapture = Layer.effect(
        EventSink.EventSinkV2,
        Effect.gen(function* () {
          const real = yield* EventSink.EventSinkV2;
          return EventSink.EventSinkV2.of({
            ...real,
            write: (input: Parameters<EventSink.EventSinkV2Shape["write"]>[0]) =>
              Ref.update(sinkEvents, (existing) => [
                ...existing,
                ...(input.events as unknown as (typeof existing)[number][]),
              ]).pipe(Effect.andThen(real.write(input))),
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
      const layerExecutor = Layer.fresh(
        EffectWorker.layerExecutorWithOptions({
          readHostHealth: () => healthSnapshot,
          pressureHoldTime: Effect.suspend(() =>
            signal === "held" ? Clock.currentTimeMillis : Effect.succeed(heldSince),
          ),
          pressureRoomTime: roomTime,
        }),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            baseRuntime,
            layerProjection,
            layerSinkCapture,
            layerPlacement,
            Layer.succeed(
              ProviderTurnStartService.ProviderTurnStartServiceV2,
              ProviderTurnStartService.ProviderTurnStartServiceV2.of({
                start: ({ threadId: startedThreadId, runId: startedRunId }) =>
                  Ref.update(started, (existing) => [
                    ...existing,
                    { threadId: startedThreadId, runId: startedRunId },
                  ]).pipe(
                    Effect.tap(() => Effect.sync(() => running.add(startedRunId))),
                    Effect.tap(() => {
                      const taken = hanging.get(startedRunId);
                      return taken === undefined
                        ? Effect.void
                        : Deferred.succeed(taken, undefined).pipe(Effect.andThen(Effect.never));
                    }),
                  ),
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

        // Enqueue 5 automatic wakes from the orchestrator thread.
        yield* outbox.enqueue(
          targetThreads.map((entry, idx) => ({
            id: `effect:wake-${idx + 1}`,
            threadId: entry.threadId,
            commandId: CommandId.make(`command:wake-${idx + 1}`),
            request: { type: "provider-turn.start" as const, runId: entry.runId },
          })),
        );

        // Drain immediately eligible work: first 3 start, 4th and 5th defer cleanly without burning attempts.
        yield* worker.drain(10);
        const afterBurst = yield* Ref.get(started);
        assert.deepEqual(
          afterBurst.map((entry) => entry.threadId),
          targetThreads.slice(0, 3).map((entry) => entry.threadId),
        );
        const deferredFourth = yield* outbox.get("effect:wake-4");
        assert.isTrue(Option.isSome(deferredFourth));
        if (Option.isSome(deferredFourth)) {
          assert.equal(deferredFourth.value.status, "pending");
          assert.equal(deferredFourth.value.attemptCount, 0);
        }
        // A paced wake shows why it waits, like a pressure deferral does.
        const fourthTarget = targetThreads[3];
        assert.isTrue(fourthTarget !== undefined);
        if (fourthTarget !== undefined) {
          const fourthEvents = (yield* Ref.get(sinkEvents)).filter(
            (event) => event.runId === fourthTarget.runId,
          );
          assert.isTrue(
            fourthEvents.some(
              (event) => event.payload.startDeferral?.reason === "sender_thread_cap",
            ),
          );
        }

        // Host pressure never defers a direct human message: the person must not wait
        // behind a pacing signal meant for discretionary starts.
        heldSince = (yield* Clock.currentTimeMillis) - 13_000;
        yield* outbox.enqueue([
          {
            id: "effect:human-direct",
            threadId: humanThreadId,
            commandId: CommandId.make("command:human-direct"),
            request: { type: "provider-turn.start", runId: humanRunId },
          },
        ]);
        yield* worker.drain(5);
        const afterHuman = yield* Ref.get(started);
        assert.deepEqual(
          afterHuman.map((entry) => entry.threadId),
          [...targetThreads.slice(0, 3).map((entry) => entry.threadId), humanThreadId],
        );

        // Advance clock past the 60s window so deferred wakes become eligible and complete (0 dropped).
        yield* TestClock.adjust(Duration.seconds(66));
        yield* Ref.set(currentHealth, classifyHostHealth(15, 12));
        healthSnapshot = yield* Ref.get(currentHealth);
        yield* worker.drain(10);
        const finalStarted = yield* Ref.get(started);
        assert.deepEqual(
          finalStarted.map((entry) => entry.threadId),
          [
            ...targetThreads.slice(0, 3).map((entry) => entry.threadId),
            humanThreadId,
            ...targetThreads.slice(3).map((entry) => entry.threadId),
          ],
        );
        assert.deepEqual(
          {
            delegated: placementChecks.get(delegatedTarget.runId) ?? 0,
            ordinary: placementChecks.get(ordinaryTarget.runId) ?? 0,
          },
          { delegated: 2, ordinary: 2 },
        );
        // Admission clears the wake deferral the paced run showed while waiting.
        if (fourthTarget !== undefined) {
          const fourthEvents = (yield* Ref.get(sinkEvents)).filter(
            (event) => event.runId === fourthTarget.runId,
          );
          const deferralIndex = fourthEvents.findIndex(
            (event) => event.payload.startDeferral?.reason === "sender_thread_cap",
          );
          assert.isTrue(deferralIndex >= 0);
          assert.isTrue(
            fourthEvents
              .slice(deferralIndex + 1)
              .some(
                (event) =>
                  event.type === "run.updated" && event.payload.startDeferral === undefined,
              ),
          );
        }
        // A loaded host with ten running turns must leave all ten new starts pending.
        healthSnapshot = classifyHostHealth(44, 12);
        while (running.size < 10) running.add(RunId.make(`run:active-${running.size}`));
        const burst = Array.from({ length: 10 }, (_, i) => {
          const id = RunId.make(`run:loaded-${i}`);
          messagesByRun.set(id, {
            createdBy: "agent",
            senderThreadId: ThreadId.make(`thread:loaded-sender-${i}`),
          });
          return {
            id: `effect:loaded-${i}`,
            threadId: ThreadId.make(`thread:loaded-${i}`),
            commandId: CommandId.make(`command:loaded-${i}`),
            request: {
              type: "provider-turn.start" as const,
              runId: id,
              ...(i % 2 === 0 ? { fromQueue: true as const } : {}),
            },
          };
        });
        yield* outbox.enqueue(burst);
        const drainBurst = Effect.forEach(burst, () => worker.runOnce(), {
          concurrency: "unbounded",
        });
        yield* drainBurst;
        assert.equal(running.size, 10);
        for (const entry of burst) {
          const pending = Option.getOrThrow(yield* outbox.get(entry.id));
          assert.equal(pending.status, "pending");
          assert.equal(pending.attemptCount, 0);
        }
        // A pinned coordinator thread starts past the local turn limit on the loaded host.
        yield* outbox.enqueue([
          {
            id: "effect:pinned",
            threadId: pinnedThreadId,
            commandId: CommandId.make("command:pinned"),
            request: { type: "provider-turn.start", runId: pinnedRunId },
          },
        ]);
        yield* worker.drain(5);
        assert.equal(running.size, 11);
        assert.equal(placementChecks.get(pinnedRunId), 1);
        running.delete(pinnedRunId);
        // A human message also starts past the full local limit.
        const humanLoadedRunId = RunId.make("run:human-loaded");
        messagesByRun.set(humanLoadedRunId, { createdBy: "user" });
        yield* outbox.enqueue([
          {
            id: "effect:human-loaded",
            threadId: ThreadId.make("thread:human-loaded"),
            commandId: CommandId.make("command:human-loaded"),
            request: { type: "provider-turn.start", runId: humanLoadedRunId },
          },
        ]);
        yield* worker.drain(5);
        assert.equal(running.size, 11);
        running.delete(humanLoadedRunId);
        // A deleted thread's pending start is cancelled, never deferred again.
        yield* outbox.enqueue([
          {
            id: "effect:deleted",
            threadId: deletedThreadId,
            commandId: CommandId.make("command:deleted"),
            request: { type: "provider-turn.start", runId: deletedRunId },
          },
        ]);
        yield* worker.drain(5);
        assert.equal(running.size, 10);
        assert.equal(Option.getOrThrow(yield* outbox.get("effect:deleted")).status, "succeeded");
        // A start whose run was requested over 30 minutes ago stays deferred
        // behind the full local turn limit instead of bypassing the cap.
        agedRequestedAt = DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 31 * 60_000);
        yield* outbox.enqueue([
          {
            id: "effect:aged",
            threadId: agedThreadId,
            commandId: CommandId.make("command:aged"),
            request: { type: "provider-turn.start", runId: agedRunId },
          },
        ]);
        yield* worker.drain(5);
        assert.equal(running.size, 10);
        assert.isFalse(running.has(agedRunId));
        assert.equal(
          Option.getOrThrow(yield* outbox.get("effect:aged")).lastError,
          "local_turn_limit",
        );
        // Five remaining turns leave one slot. Racing workers must agree who owns it.
        for (const id of [...running].slice(5)) running.delete(id);
        yield* TestClock.adjust(Duration.seconds(66));
        yield* drainBurst;
        assert.equal(running.size, 6);
        assert.isTrue(running.has(agedRunId));
        running.delete(agedRunId);
        healthSnapshot = classifyHostHealth(4, 12);
        yield* TestClock.adjust(Duration.seconds(6));
        yield* worker.drain(10);
        assert.equal(running.size, 15);
        // Back on the saturated host past the local turn limit: a thread whose
        // last human message is 2h old and a listed thread with no human
        // message start at once, while a 13h-old unlisted thread stays held.
        healthSnapshot = classifyHostHealth(44, 12);
        yield* outbox.enqueue([
          {
            id: "effect:recent-human",
            threadId: recentHumanThreadId,
            commandId: CommandId.make("command:recent-human"),
            request: { type: "provider-turn.start", runId: recentHumanRunId },
          },
          {
            id: "effect:listed",
            threadId: listedThreadId,
            commandId: CommandId.make("command:listed"),
            request: { type: "provider-turn.start", runId: listedRunId },
          },
          {
            id: "effect:quiet",
            threadId: quietThreadId,
            commandId: CommandId.make("command:quiet"),
            request: { type: "provider-turn.start", runId: quietRunId },
          },
        ]);
        yield* worker.drain(5);
        assert.equal(running.size, 17);
        assert.isTrue(running.has(recentHumanRunId));
        assert.isTrue(running.has(listedRunId));
        assert.isFalse(running.has(quietRunId));
        const quietPending = Option.getOrThrow(yield* outbox.get("effect:quiet"));
        assert.equal(quietPending.status, "pending");
        assert.equal(quietPending.attemptCount, 0);

        // state:svc.capacity=room,cpu-loaded
        // Both severe-load wake slots are held. A wake requested 11 minutes ago
        // still waits for one; after 30 minutes it starts anyway.
        healthSnapshot = classifyHostHealth(44, 12);
        running.clear();
        // Past the rate window of the starts above.
        yield* TestClock.adjust(Duration.seconds(66));
        const wake = Effect.fnUntraced(function* (name: string, ageMinutes: number) {
          const runId = RunId.make(`run:${name}`);
          messagesByRun.set(runId, { createdBy: "agent" });
          requestedAtByRun.set(
            runId,
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - ageMinutes * 60_000),
          );
          yield* outbox.enqueue([
            {
              id: `effect:${name}`,
              threadId: ThreadId.make(`thread:${name}`),
              commandId: CommandId.make(`command:${name}`),
              request: { type: "provider-turn.start", runId },
            },
          ]);
          return runId;
        });
        // A single runOnce can claim an older pending effect first, so keep
        // forking workers until each hanging start has taken its slot.
        const awaitTaken = Effect.fnUntraced(function* (taken: Deferred.Deferred<void>) {
          for (let attempts = 0; attempts < 50; attempts++) {
            if (yield* Deferred.isDone(taken)) return;
            yield* Effect.forkChild(worker.runOnce());
            yield* TestClock.adjust(Duration.millis(1));
          }
        });
        for (const name of ["slot-1", "slot-2"]) {
          const taken = yield* Deferred.make<void>();
          hanging.set(yield* wake(name, 0), taken);
          yield* awaitTaken(taken);
          assert.isTrue(yield* Deferred.isDone(taken));
        }
        const recent = yield* wake("waited-11-minutes", 11);
        yield* worker.drain(5);
        assert.isFalse(running.has(recent));
        const overdue = yield* wake("waited-31-minutes", 31);
        yield* worker.drain(5);
        assert.isFalse(running.has(overdue));
        // The room scenario below counts every drained effect and every start,
        // so remove still-held effects from the scenarios above before it begins.
        const cleanupSql = yield* SqlClient.SqlClient;
        yield* cleanupSql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id IN ('effect:quiet', 'effect:waited-11-minutes', 'effect:waited-31-minutes', 'effect:slot-1', 'effect:slot-2')`;
        running.clear();
        heldSince = undefined;
        healthSnapshot = classifyHostHealth(30, 20);
        signal = "held";
        const waiting = Array.from({ length: 28 }, (_, index) => {
          const key = String(index).padStart(2, "0");
          const id = RunId.make(`run:room-${key}`);
          messagesByRun.set(id, { createdBy: "agent", senderThreadId: orchestratorThreadId });
          return {
            id: `effect:room-${key}`,
            threadId: ThreadId.make(`thread:room-${key}`),
            commandId: CommandId.make(`command:room-${key}`),
            request: { type: "provider-turn.start" as const, runId: id },
          };
        });
        yield* outbox.enqueue(waiting);
        const sql = yield* SqlClient.SqlClient;
        const changes = sql<{ readonly n: number }>`SELECT total_changes() AS n`.pipe(
          Effect.map((rows) => rows[0]?.n ?? 0),
        );
        const initialWrites = yield* changes;
        const tick = Effect.gen(function* () {
          yield* TestClock.adjust("2 seconds");
          if (worker.wakeDeferredStarts) yield* worker.wakeDeferredStarts;
          return yield* worker.drain();
        });
        // Drain SQLite explicitly at each deadline. The test clock cannot see outstanding I/O.
        for (const delay of [0, 3, 6, 12, 24]) {
          yield* TestClock.adjust(Duration.seconds(delay));
          assert.equal(yield* worker.drain(), 28);
          if (worker.wakeDeferredStarts) yield* worker.wakeDeferredStarts;
        }
        yield* TestClock.adjust("15 seconds");
        assert.equal((yield* changes) - initialWrites, 28 * 5 * 2);
        for (const entry of waiting) {
          const row = Option.getOrThrow(yield* outbox.get(entry.id));
          assert.equal(Date.parse(row.availableAt) - (yield* Clock.currentTimeMillis), 33_000);
        }
        for (const delay of [33, 96, 192]) {
          yield* TestClock.adjust(Duration.seconds(delay));
          assert.equal(yield* worker.drain(), 28);
        }
        yield* TestClock.adjust("10 seconds");
        for (let i = 0; i < 5; i++) running.add(RunId.make(`run:busy-${i}`));
        const before = (yield* Ref.get(started)).length;
        signal = "open";
        yield* tick;
        yield* tick;
        assert.deepEqual(
          (yield* Ref.get(started)).slice(before).map((entry) => entry.runId),
          waiting.slice(0, 5).map((entry) => entry.request.runId),
        );
        assert.equal(running.size, 10);
        yield* TestClock.adjust("226 seconds");
        assert.equal(yield* worker.drain(), 23);
        assert.equal(
          Option.getOrThrow(yield* outbox.get("effect:room-05")).lastError,
          "local_turn_limit",
        );
        running.delete(RunId.make("run:busy-0"));
        assert.equal(yield* tick, 1);
        assert.isTrue(running.has(RunId.make("run:room-05")));
        assert.equal(running.size, 10);
        running.delete(RunId.make("run:busy-1"));
        for (const unavailable of ["absent", "stale", "hung", "late"] as const) {
          signal = unavailable;
          reading = yield* Deferred.make<void>();
          const check = yield* (worker.wakeDeferredStarts ?? Effect.void).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(reading);
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.join(check);
          assert.equal(yield* worker.drain(), 0);
          assert.equal(running.size, 9);
        }
        signal = "open";
        assert.equal(yield* tick, 1);
        assert.equal(running.size, 10);
        // state:svc.capacity=cpu-loaded,room
        // Aged turns (> 30 min) stay first in line without bypassing the local cap.
        yield* TestClock.adjust("31 minutes");
        assert.equal(yield* worker.drain(), 21);
        assert.equal(running.size, 10);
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
