import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalization from "./RunFinalizationService.ts";

const threadId = ThreadId.make("thread:finalization");
const runId = RunId.make("run:finalization");
const scopeId = CheckpointScopeId.make("scope:finalization");

const captureEffect = {
  id: "effect:finalization:capture",
  commandId: CommandId.make("command:finalization:capture"),
  threadId,
  request: { type: "checkpoint.capture" as const, runId, scopeId },
};

const startEffect = {
  id: "effect:finalization:start",
  commandId: CommandId.make("command:finalization:start"),
  threadId,
  request: { type: "provider-turn.start" as const, runId: RunId.make("run:next") },
};

const rollbackEffect = (restoreFiles: boolean | undefined) => ({
  id: `effect:finalization:rollback:${String(restoreFiles)}`,
  commandId: CommandId.make("command:finalization:rollback"),
  threadId,
  request: {
    type: "provider-thread.rollback" as const,
    ...(restoreFiles === undefined ? {} : { restoreFiles }),
    providerThreadId: ProviderThreadId.make("provider-thread:finalization"),
    checkpointId: CheckpointId.make("checkpoint:finalization"),
    scopeId,
  },
});

const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

it.effect(
  "blocks next-turn starts and file-restoring rollbacks during capture, but not conversation-only rollbacks",
  () =>
    Effect.gen(function* () {
      const queue = yield* EffectOutbox.EffectOutboxV2;

      // Conversation-only rollback (restoreFiles: false) does not touch files, so it runs alongside capture.
      yield* queue.enqueue([captureEffect, rollbackEffect(false)]);
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        captureEffect.id,
      );
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-2" })).id,
        rollbackEffect(false).id,
      );
      yield* queue.succeed({ effectId: rollbackEffect(false).id, workerId: "slot-2" });

      // Next-turn start and file-restoring rollback stay blocked until capture succeeds.
      yield* queue.enqueue([startEffect, rollbackEffect(undefined)]);
      assert.isTrue(Option.isNone(yield* queue.claimNext({ workerId: "slot-3" })));

      yield* queue.succeed({ effectId: captureEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        startEffect.id,
      );
      yield* queue.succeed({ effectId: startEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        rollbackEffect(undefined).id,
      );
    }).pipe(Effect.provide(layerOutbox)),
);

const layerFinalize = (input: {
  readonly capture: Effect.Effect<void, CheckpointCapture.CheckpointCaptureExecutionError>;
  readonly refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"];
}) => {
  const db = SqlitePersistence.layerMemory;
  const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(Layer.merge(db, NodeCrypto.layer)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(Layer.merge(stores, db)));
  const finalization = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
        Layer.succeed(CheckpointCapture.CheckpointCaptureServiceV2, {
          execute: () => input.capture,
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh: input.refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: () => Effect.void,
        }),
      ),
    ),
  );
  return Layer.mergeAll(sink, finalization);
};

const seedCheckpointScope = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("evt:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId: ProjectId.make("project:finalization"),
          title: "Finalization",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/repo",
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
      {
        id: EventId.make("evt:scope"),
        type: "checkpoint-scope.created",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId,
          nodeId: NodeId.make("node:finalization"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo",
          createdAt: now,
        },
      },
    ],
  });
});

it.effect(
  "completes finalization without waiting for the display refresh and swallows refresh errors",
  () => {
    const release = Deferred.makeUnsafe<void>();
    const refreshed = Deferred.makeUnsafe<void>();
    const layer = layerFinalize({
      capture: Effect.void,
      refresh: () =>
        Deferred.await(release).pipe(
          Effect.andThen(Deferred.succeed(refreshed, undefined)),
          Effect.andThen(
            Effect.fail(
              new RunFinalization.RunFinalizationRefreshError({
                cwd: "/repo",
                cause: "VCS process timed out",
              }),
            ),
          ),
        ),
    });
    return Effect.gen(function* () {
      yield* seedCheckpointScope;
      const service = yield* RunFinalization.RunFinalizationService;
      const finalize = yield* service
        .finalize({ threadId, runId, scopeId })
        .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 minute");
      assert.isTrue(
        Option.isSome(yield* Fiber.join(finalize)),
        "finalization waited on the display refresh, blocking the thread's next turn",
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(refreshed);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  {
    label: "discovers a new PR for the completed run's branch",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: true,
  },
  {
    label: "leaves the default branch's PR cache alone",
    refName: "main",
    isDefaultRef: true,
    threadBranch: "main",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh another thread's checkout",
    refName: "other",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh during a newer active run",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: RunId.make("newer-run"),
    expected: false,
  },
] as const)("$label", (scenario) =>
  Effect.sync(() => {
    assert.equal(
      RunFinalization.shouldRefreshPullRequestStatus({
        refName: scenario.refName,
        isDefaultRef: scenario.isDefaultRef,
        threadBranch: scenario.threadBranch,
        activeRunId: scenario.activeRunId,
        completedRunId: runId,
      }),
      scenario.expected,
    );
  }),
);

it.effect("retries a turn-end status read while another Git process holds the index lock", () => {
  let attempts = 0;
  let locked = true;
  let recovered = 0;
  const reports: Array<unknown> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Error") reports.push(message);
  });
  const lockedFor = (cwd: string) =>
    new GitCommandError({
      operation: "GitVcsDriver.statusDetails.indexPath",
      command: "git",
      cwd,
      detail: "Git index is locked. Status will resume when the index lock is removed.",
    });
  const layer = RunFinalization.layerObserver.pipe(
    Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkspaceEntries.WorkspaceEntries, {
          refresh: () => Effect.void,
        } as unknown as WorkspaceEntries.WorkspaceEntries["Service"]),
        Layer.succeed(VcsStatusBroadcaster.VcsStatusBroadcaster, {
          refreshLocalStatus: (cwd: string) =>
            Effect.suspend(() =>
              (cwd === "/home/user/stale" ? locked : ++attempts < 3)
                ? Effect.fail(lockedFor(cwd))
                : Effect.sync(() => {
                    if (cwd === "/home/user/stale") recovered++;
                    return {
                      isRepo: true,
                      hasPrimaryRemote: false,
                      isDefaultRef: true,
                      refName: "main",
                      hasWorkingTreeChanges: false,
                      workingTree: { files: [], insertions: 0, deletions: 0 },
                    };
                  }),
            ),
        } as unknown as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadShell: () => Effect.succeed(null),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(
          PullRequestService.PullRequestService,
          {} as unknown as PullRequestService.PullRequestService["Service"],
        ),
        Layer.succeed(
          ProjectService.ProjectService,
          {} as unknown as ProjectService.ProjectService["Service"],
        ),
        Layer.succeed(
          ProjectEnrichment.ProjectEnrichmentService,
          {} as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
        ),
      ),
    ),
  );
  return Effect.gen(function* () {
    const observer = yield* RunFinalization.RunFinalizationObserver;
    const refreshed = yield* observer
      .refresh({ cwd: "/home/user/repo", threadId, runId })
      .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
    // Each retry sleeps from when the previous attempt failed, so time moves in steps.
    const passRetries = Effect.repeat(TestClock.adjust("5 seconds"), { times: 15 });
    yield* passRetries;
    assert.isTrue(Exit.isSuccess(yield* Fiber.join(refreshed)));
    assert.equal(attempts, 3);
    assert.deepEqual(reports, []);

    const stale = yield* observer
      .refresh({ cwd: "/home/user/stale", threadId, runId })
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    yield* passRetries;
    assert.include(
      (yield* Fiber.join(stale)).message,
      "Failed to refresh workspace 'stale': GitCommandError: Git command failed",
    );
    // A second checkpoint in the same workspace shares the pending read and alert.
    yield* observer.refreshRepositories({ threadId, cwds: ["/home/user/stale"] });
    yield* passRetries;
    assert.lengthOf(reports, 1);
    assert.include(JSON.stringify(reports[0]), "Git index still locked");
    assert.equal(recovered, 0);
    locked = false;
    yield* TestClock.adjust("30 seconds");
    assert.equal(recovered, 1);
    yield* TestClock.adjust("1 minute");
    assert.equal(recovered, 1);
    assert.lengthOf(reports, 1);
  }).pipe(Effect.provide(layer));
});
