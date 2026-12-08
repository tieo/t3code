import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ServerSettings from "../serverSettings.ts";

it.effect(
  "demotes a usageLimit hold to restart when restart prepends a retryable run ahead of it",
  () => {
    const threadId = ThreadId.make("thread_recovery_usage_limit_demote");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerThreadId = ProviderThreadId.make("provider_thread_usage_limit_demote");
    const retryableRunId = RunId.make("run_recovery_retryable");
    const queuedRunId = RunId.make("run_recovery_usage_limit_queued");
    const retryableMessageId = MessageId.make("message_recovery_retryable");
    const queuedMessageId = MessageId.make("message_recovery_usage_limit_queued");
    const earlierHeldAt = DateTime.makeUnsafe("2026-04-01T01:00:00.000Z");

    let committedInput:
      | Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]
      | undefined;
    const projection = {
      thread: {
        id: threadId,
        providerInstanceId,
        activeProviderThreadId: providerThreadId,
      },
      providerSessions: [],
      providerThreads: [{ id: providerThreadId, status: "active" }],
      providerTurns: [],
      runtimeRequests: [],
      runs: [
        {
          id: retryableRunId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          providerThreadId,
          userMessageId: retryableMessageId,
          rootNodeId: NodeId.make("node_retryable"),
          activeAttemptId: RunAttemptId.make("attempt_retryable"),
          status: "starting",
          startedAt: null,
          completedAt: null,
          requestedAt: earlierHeldAt,
        },
        {
          id: queuedRunId,
          threadId,
          ordinal: 2,
          providerInstanceId,
          providerThreadId,
          userMessageId: queuedMessageId,
          rootNodeId: NodeId.make("node_queued"),
          activeAttemptId: RunAttemptId.make("attempt_queued"),
          status: "queued",
          queuePosition: 1,
          queueHeld: true,
          queueHoldReason: "usageLimit",
          queueHeldAt: earlierHeldAt,
          startedAt: null,
          completedAt: null,
          requestedAt: earlierHeldAt,
        },
      ],
      attempts: [
        {
          id: RunAttemptId.make("attempt_retryable"),
          runId: retryableRunId,
          rootNodeId: NodeId.make("node_retryable"),
          status: "pending",
          startedAt: null,
        },
      ],
      nodes: [
        {
          id: NodeId.make("node_retryable"),
          runId: retryableRunId,
          status: "pending",
          startedAt: null,
        },
      ],
      subagents: [],
      messages: [
        { id: retryableMessageId, threadId, role: "user", createdBy: "user", text: "First" },
        { id: queuedMessageId, threadId, role: "user", createdBy: "user", text: "Second" },
      ],
      turnItems: [],
    } as unknown as OrchestrationV2ThreadProjection;

    const layer = ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getMessagesById: (requestedThreadId, messageIds) =>
              Effect.succeed(
                new Map(
                  projection.messages
                    .filter(
                      (message) =>
                        requestedThreadId === threadId && messageIds.includes(message.id),
                    )
                    .map((message) => [message.id, message]),
                ),
              ),
            getThreadRecords: () => Effect.succeed(projection),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (input) => {
              committedInput = input;
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
            runRecoveryOnce: Effect.succeed(false),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
      const updatedRuns = (committedInput?.events ?? []).flatMap((event) =>
        event.type === "run.updated" ? [event.payload] : [],
      );
      const retryable = updatedRuns.find((run) => run.id === retryableRunId);
      const demoted = updatedRuns.find((run) => run.id === queuedRunId);
      assert.equal(retryable?.queuePosition, 1);
      assert.equal(retryable?.queueHoldReason, "restart");
      assert.equal(demoted?.queuePosition, 2);
      assert.equal(demoted?.queueHeld, true);
      assert.equal(demoted?.queueHoldReason, "restart");
      assert.deepEqual(demoted?.queueHeldAt, earlierHeldAt);
    }).pipe(Effect.provide(layer));
  },
);
