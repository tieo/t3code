import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type OrchestrationV2ThreadHandoff } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import fc from "fast-check";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for state-machine property tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "snooze-handoff-property" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
};

type Action =
  | "snooze"
  | "unsnooze"
  | "dispatch_user_start"
  | "dispatch_user_queue"
  | "dispatch_wake_queue"
  | "start_queued_run"
  | "complete_active_run"
  | "pin"
  | "unpin"
  | "archive"
  | "unarchive"
  | "handoff_pending"
  | "handoff_departing"
  | "handoff_departed"
  | "handoff_failed"
  | "handoff_clear";

const actionArb = fc.constantFrom<Action>(
  "snooze",
  "unsnooze",
  "dispatch_user_start",
  "dispatch_user_queue",
  "dispatch_wake_queue",
  "start_queued_run",
  "complete_active_run",
  "pin",
  "unpin",
  "archive",
  "unarchive",
  "handoff_pending",
  "handoff_departing",
  "handoff_departed",
  "handoff_failed",
  "handoff_clear",
);

const SNOOZE_BLOCKING_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
const FUTURE_SNOOZE_ISO = "2099-07-25T09:00:00.000Z";
const DEST_ENV = EnvironmentId.make("env:peer-b");
const DEST_THREAD = ThreadId.make("thread:import:dest-1");

const assertInvariants = (
  threadId: ThreadId,
  orchestrator: Orchestrator.OrchestratorV2Shape,
  projections: ProjectionStore.ProjectionStoreV2Shape,
) =>
  Effect.gen(function* () {
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const { thread, runs } = projection;
    const hasBlockingRun = runs.some((run) => SNOOZE_BLOCKING_STATUSES.has(run.status));

    // Inv-1: A running or queued thread can NEVER have snoozedUntil != null.
    if (hasBlockingRun) {
      assert.isNull(thread.snoozedUntil, "Inv-1: running/queued thread must not have snoozedUntil");
      assert.isNull(thread.snoozedAt, "Inv-1: running/queued thread must not have snoozedAt");
      assert.isUndefined(
        thread.snoozeWakesOnRequest,
        "Inv-1: running/queued thread must not have snoozeWakesOnRequest",
      );
    }

    // Inv-3 & Inv-5: A departed source stub is unsnoozed, settled, archived, unpinned,
    // stores its destination, and never appears in default active/snoozed queries.
    if (thread.handoff?.state === "departed") {
      assert.isNull(thread.snoozedUntil, "Inv-3: departed thread must not have snoozedUntil");
      assert.isNull(thread.snoozedAt, "Inv-3: departed thread must not have snoozedAt");
      assert.isUndefined(
        thread.snoozeWakesOnRequest,
        "Inv-3: departed thread must not have snoozeWakesOnRequest",
      );
      assert.equal(thread.settledOverride, "settled", "Inv-3: departed thread must be settled");
      assert.isNotNull(thread.settledAt, "Inv-3: departed thread must have settledAt");
      assert.isNotNull(thread.archivedAt, "Inv-3: departed thread must be archived");
      assert.isNull(thread.pinnedAt, "Inv-3: departed thread must be unpinned");
      assert.equal(thread.handoff.environmentId, DEST_ENV);
      assert.equal(thread.handoff.threadId, DEST_THREAD);

      const activeSnapshot = yield* projections.getShellSnapshot({ location: "active" });
      assert.isFalse(
        activeSnapshot.threads.some((shell) => shell.id === threadId),
        "Inv-5: departed thread must not appear in active shell snapshot",
      );
      const activeThreads = yield* projections.listActiveThreads();
      assert.isFalse(
        activeThreads.some((entry) => entry.id === threadId),
        "Inv-5: departed thread must not appear in listActiveThreads",
      );
      const activeShellIndex = yield* projections.listActiveShellIndex();
      assert.isFalse(
        activeShellIndex.some((entry) => entry.id === threadId),
        "Inv-5: departed thread must not appear in listActiveShellIndex",
      );
    }
  });

it.effect("enforces Inv-1..Inv-5 across random snooze, run, and handoff sequences", () =>
  Effect.gen(function* () {
    const sequences = fc.sample(fc.array(actionArb, { minLength: 1, maxLength: 24 }), {
      numRuns: 40,
      seed: 20261225,
    });
    for (const [runIndex, actions] of sequences.entries()) {
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`thread:prop-${runIndex}`);
        const projectId = ProjectId.make("project:prop");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create"),
          threadId,
          projectId,
          title: "Property test thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        let step = 0;
        for (const action of actions) {
          step += 1;
          const cmdId = CommandId.make(`cmd:${step}:${action}`);
          const before = yield* orchestrator.getThreadProjection(threadId);
          const now = yield* DateTime.now;
          const currentHandoffState = before.thread.handoff?.state ?? null;

          switch (action) {
            case "snooze": {
              const hasBlockingRun = before.runs.some((run) =>
                SNOOZE_BLOCKING_STATUSES.has(run.status),
              );
              const blockedByState =
                hasBlockingRun ||
                before.thread.archivedAt !== null ||
                currentHandoffState === "departing" ||
                currentHandoffState === "departed";
              const exit = yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.snooze",
                  commandId: cmdId,
                  threadId,
                  snoozedUntil: FUTURE_SNOOZE_ISO,
                  snoozeReason: "test: property snooze",
                }),
              );
              // Inv-2: Only idle, local, unarchived threads can enter snoozed.
              if (blockedByState) {
                assert.isTrue(
                  Exit.isFailure(exit),
                  `Inv-2: thread.snooze must reject when blocked (run ${runIndex} step ${step})`,
                );
              } else {
                assert.isTrue(
                  Exit.isSuccess(exit),
                  `Inv-2: thread.snooze should succeed on idle thread (run ${runIndex} step ${step})`,
                );
              }
              break;
            }
            case "unsnooze": {
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.unsnooze",
                  commandId: cmdId,
                  threadId,
                  reason: "user",
                }),
              );
              break;
            }
            case "dispatch_user_start":
            case "dispatch_user_queue": {
              const exit = yield* Effect.exit(
                orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: cmdId,
                  threadId,
                  messageId: MessageId.make(`msg:${step}`),
                  text: `User message ${step}`,
                  attachments: [],
                  modelSelection,
                  dispatchMode: {
                    type:
                      action === "dispatch_user_start" ? "start_immediately" : "queue_after_active",
                  },
                  createdBy: "user",
                  creationSource: "web",
                }),
              );
              if (Exit.isSuccess(exit)) {
                const after = yield* orchestrator.getThreadProjection(threadId);
                assert.isNull(after.thread.snoozedUntil);
                assert.isNull(after.thread.snoozedAt);
                assert.isUndefined(after.thread.snoozeWakesOnRequest);
              }
              break;
            }
            case "dispatch_wake_queue": {
              const exit = yield* Effect.exit(
                orchestrator.dispatch({
                  type: "message.dispatch",
                  commandId: cmdId,
                  threadId,
                  messageId: MessageId.make(`msg:${step}`),
                  text: `Wake message ${step}`,
                  attachments: [],
                  modelSelection,
                  dispatchMode: { type: "queue_after_active" },
                  createdBy: "agent",
                  creationSource: "provider",
                  notification: {
                    source: { kind: "background_task" },
                    outcome: "updated",
                    summary: "Background activity updated",
                  },
                }),
              );
              if (Exit.isSuccess(exit) && before.thread.archivedAt === null) {
                const after = yield* orchestrator.getThreadProjection(threadId);
                assert.isNull(after.thread.snoozedUntil);
                assert.isNull(after.thread.snoozedAt);
                assert.isUndefined(after.thread.snoozeWakesOnRequest);
              }
              break;
            }
            case "start_queued_run": {
              const queued = before.runs.find((run) => run.status === "queued");
              if (queued !== undefined) {
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`ev:start:${step}`),
                      type: "run.updated",
                      threadId,
                      runId: queued.id,
                      occurredAt: now,
                      payload: { ...queued, status: "running", startedAt: now },
                    },
                  ],
                });
              }
              break;
            }
            case "complete_active_run": {
              const active = before.runs.find((run) => SNOOZE_BLOCKING_STATUSES.has(run.status));
              if (active !== undefined) {
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`ev:complete:${step}`),
                      type: "run.updated",
                      threadId,
                      runId: active.id,
                      occurredAt: now,
                      payload: {
                        ...active,
                        status: "completed",
                        startedAt: active.startedAt ?? now,
                        completedAt: now,
                      },
                    },
                  ],
                });
              }
              break;
            }
            case "pin": {
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.pin",
                  commandId: cmdId,
                  threadId,
                }),
              );
              break;
            }
            case "unpin": {
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.unpin",
                  commandId: cmdId,
                  threadId,
                }),
              );
              break;
            }
            case "archive": {
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.archive",
                  commandId: cmdId,
                  threadId,
                }),
              );
              break;
            }
            case "unarchive": {
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.unarchive",
                  commandId: cmdId,
                  threadId,
                }),
              );
              break;
            }
            case "handoff_pending": {
              const handoff: OrchestrationV2ThreadHandoff = {
                state: "pending",
                handoffId: `handoff:${step}`,
                environmentId: DEST_ENV,
                label: "peer-b",
              };
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.handoff.update",
                  commandId: cmdId,
                  threadId,
                  expected: currentHandoffState,
                  handoff,
                }),
              );
              break;
            }
            case "handoff_departing": {
              const handoff: OrchestrationV2ThreadHandoff = {
                state: "departing",
                handoffId: before.thread.handoff?.handoffId ?? `handoff:${step}`,
                environmentId: DEST_ENV,
                label: "peer-b",
              };
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.handoff.update",
                  commandId: cmdId,
                  threadId,
                  expected: currentHandoffState,
                  handoff,
                }),
              );
              break;
            }
            case "handoff_departed": {
              const handoff: OrchestrationV2ThreadHandoff = {
                state: "departed",
                handoffId: before.thread.handoff?.handoffId ?? `handoff:${step}`,
                environmentId: DEST_ENV,
                label: "peer-b",
                threadId: DEST_THREAD,
              };
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.handoff.update",
                  commandId: cmdId,
                  threadId,
                  expected: currentHandoffState,
                  handoff,
                }),
              );
              break;
            }
            case "handoff_failed": {
              const handoff: OrchestrationV2ThreadHandoff = {
                state: "failed",
                handoffId: before.thread.handoff?.handoffId ?? `handoff:${step}`,
                environmentId: DEST_ENV,
                label: "peer-b",
                lastError: "peer unreachable",
              };
              const exit = yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.handoff.update",
                  commandId: cmdId,
                  threadId,
                  expected: currentHandoffState,
                  handoff,
                }),
              );
              // Inv-4: Failed move leaves the thread unsnoozed and active.
              if (Exit.isSuccess(exit)) {
                const after = yield* orchestrator.getThreadProjection(threadId);
                assert.equal(after.thread.handoff?.state, "failed");
                assert.isNull(after.thread.snoozedUntil);
                assert.isNull(after.thread.snoozedAt);
                assert.isUndefined(after.thread.snoozeWakesOnRequest);
                assert.notEqual(after.thread.settledOverride, "settled");
                assert.isNull(after.thread.archivedAt);
              }
              break;
            }
            case "handoff_clear": {
              yield* Effect.exit(
                orchestrator.dispatch({
                  type: "thread.handoff.update",
                  commandId: cmdId,
                  threadId,
                  expected: currentHandoffState,
                  handoff: null,
                }),
              );
              break;
            }
          }

          yield* assertInvariants(threadId, orchestrator, projections);
        }
      }).pipe(Effect.provide(makeLayer()));
    }
  }),
);

it.effect("startup repair clears stale snoozes and preserves a queued backup inbox", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Orchestrator.OrchestratorV2;

    const ghostId = ThreadId.make("thread:ghost-departed");
    const activeId = ThreadId.make("thread:active-snoozed");
    const queuedId = ThreadId.make("thread:queued-snoozed");
    const backupId = ThreadId.make("thread:backup-snoozed");
    const mixedId = ThreadId.make("thread:mixed-snoozed");
    const projectId = ProjectId.make("project:startup-migration");

    for (const threadId of [ghostId, activeId, queuedId, backupId, mixedId]) {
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
    }

    for (const threadId of [backupId, mixedId]) {
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`snooze:${threadId}`),
        threadId,
        snoozedUntil: FUTURE_SNOOZE_ISO,
        snoozeReason: "Standing backup inbox",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`park:${threadId}`),
        threadId,
        messageId: MessageId.make(`message:park:${threadId}`),
        text: "Held mail for the linked thread",
        attachments: [],
        dispatchMode: { type: "hold_in_queue", reason: "backup" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const beforeRestart = yield* orchestrator.getThreadProjection(backupId);
    assert.isNotNull(beforeRestart.thread.snoozedUntil);

    for (const threadId of [activeId, queuedId, mixedId]) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`run:${threadId}`),
        threadId,
        messageId: MessageId.make(`msg:${threadId}`),
        text: "Active work",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET status = 'queued', payload_json = json_set(payload_json, '$.status', 'queued')
      WHERE thread_id IN (${queuedId}, ${mixedId})
        AND json_extract(payload_json, '$.queueHoldReason') IS NOT 'backup'
    `;

    // Inject legacy pre-Stage-1 corrupted rows directly into SQLite.
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET archived_at = NULL,
          payload_json = json_set(
            payload_json,
            '$.handoff', json(${JSON.stringify({
              state: "departed",
              handoffId: "handoff:legacy",
              environmentId: DEST_ENV,
              label: "peer-b",
              threadId: DEST_THREAD,
            })}),
            '$.snoozedUntil', ${FUTURE_SNOOZE_ISO},
            '$.snoozedAt', '2026-12-25T10:00:00.000Z',
            '$.snoozeReason', 'legacy ghost snooze',
            '$.snoozeWakesOnRequest', json('false'),
            '$.settledOverride', NULL,
            '$.settledAt', NULL,
            '$.archivedAt', NULL,
            '$.pinnedAt', '2026-12-25T10:00:00.000Z'
          )
      WHERE thread_id = ${ghostId}
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(
            payload_json,
            '$.snoozedUntil', ${FUTURE_SNOOZE_ISO},
            '$.snoozedAt', '2026-12-25T10:00:00.000Z',
            '$.snoozeReason', 'legacy running snooze',
            '$.snoozeWakesOnRequest', json('false')
          )
      WHERE thread_id IN (${activeId}, ${queuedId}, ${mixedId})
    `;

    // Re-initialize ProjectionStore against the same SQLite handle to trigger startup repair.
    const repairedStore = yield* Effect.provide(
      ProjectionStore.ProjectionStoreV2,
      Layer.fresh(ProjectionStore.layer).pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
      ),
    );

    const repairedGhost = yield* repairedStore.getThread(ghostId);
    assert.isNotNull(repairedGhost.archivedAt);
    assert.equal(repairedGhost.settledOverride, "settled");
    assert.isNotNull(repairedGhost.settledAt);
    assert.isNull(repairedGhost.pinnedAt);
    assert.isNull(repairedGhost.snoozedUntil);
    assert.isNull(repairedGhost.snoozedAt);
    assert.isUndefined(repairedGhost.snoozeWakesOnRequest);

    const activeSnapshot = yield* repairedStore.getShellSnapshot({ location: "active" });
    assert.isFalse(activeSnapshot.threads.some((shell) => shell.id === ghostId));
    assert.isFalse(
      (yield* repairedStore.listActiveThreads()).some((entry) => entry.id === ghostId),
    );
    assert.isFalse(
      (yield* repairedStore.listActiveShellIndex()).some((entry) => entry.id === ghostId),
    );

    for (const threadId of [activeId, queuedId, mixedId]) {
      const repaired = yield* repairedStore.getThread(threadId);
      assert.isNull(repaired.snoozedUntil);
      assert.isNull(repaired.snoozedAt);
      assert.isUndefined(repaired.snoozeWakesOnRequest);
    }

    const mixed = yield* repairedStore.getThreadProjection(mixedId);
    assert.deepEqual(
      mixed.runs.map((run) => [run.status, run.queueHoldReason]),
      [
        ["queued", "backup"],
        ["queued", undefined],
      ],
    );

    const backup = yield* repairedStore.getThreadProjection(backupId);
    assert.deepEqual(backup.thread.snoozedUntil, beforeRestart.thread.snoozedUntil);
    assert.deepEqual(backup.thread.snoozedAt, beforeRestart.thread.snoozedAt);
    assert.equal(backup.thread.snoozeReason, "Standing backup inbox");
    assert.equal(backup.thread.snoozeWakesOnRequest, beforeRestart.thread.snoozeWakesOnRequest);
    assert.lengthOf(backup.runs, 1);
    assert.equal(backup.runs[0]?.status, "queued");
    assert.equal(backup.runs[0]?.queueHoldReason, "backup");
    assert.isNull(backup.runs[0]?.startedAt);
    assert.isEmpty(backup.providerTurns);
  }).pipe(Effect.provide(makeLayer())),
);
