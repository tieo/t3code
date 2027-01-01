import { isOversizedProviderRequest } from "@t3tools/provider-core/server/failure";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { forkParked } from "../serverActivation.ts";
import { OVERSIZED_RECOVERY_ITEM_TYPES, oversizedRecoveryPlan } from "./oversizedRecovery.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { OversizedRecoveryStore } from "./OversizedRecoveryStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { restartStopRequested } from "./RestartContinuation.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

/**
 * A run that ends because the provider refused the request size fails the same way on every
 * later run over that history. This starts the thread over in a fresh provider session that
 * carries a text-only digest, so images and attachments no longer count, and steps down to the
 * latest request alone if that fails too. A user Stop ends as `interrupted` and never matches.
 */
const makeWorker = Effect.gen(function* () {
  const store = yield* OversizedRecoveryStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const gaveUp = new Set<string>();

  const recover = Effect.fn("OversizedRecoveryWorker.recover")(function* (threadId: ThreadId) {
    const records = yield* projections.getThreadRecords(
      threadId,
      ["runs", "runtimeRequests", "turnItems"],
      { turnItemTypes: OVERSIZED_RECOVERY_ITEM_TYPES },
    );
    const now = yield* DateTime.now;
    const plan = oversizedRecoveryPlan({ ...records, stopRequested: false, now });
    if (plan === null) return;
    // A Stop that raced the failure ends the task; only a thread that would recover reads it.
    const failed = latestExecutedRun(records.runs);
    if (
      failed !== null &&
      (yield* restartStopRequested(projections.getThreadRecords, records.thread, failed))
    )
      return;
    if (plan.type === "give-up") {
      if (!gaveUp.has(plan.runId)) {
        gaveUp.add(plan.runId);
        yield* Effect.logWarning("orchestration-v2.oversized-recovery.gave-up", {
          threadId,
          runId: plan.runId,
        });
      }
      return;
    }
    const command = plan.command;
    yield* threads.dispatch(command);
  });

  const recoverQuietly = (threadId: string) =>
    recover(ThreadId.make(threadId)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.oversized-recovery.failed", { threadId, cause }),
      ),
    );

  const triggers = (event: OrchestrationV2DomainEvent) =>
    (event.type === "run.updated" && event.payload.status === "failed") ||
    (event.type === "turn-item.updated" &&
      event.payload.type === "error" &&
      event.payload.status === "failed" &&
      isOversizedProviderRequest(event.payload.failure));

  // Subscribed before the scan, so a failure while it runs is not missed.
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      triggers(event) ? recoverQuietly(event.threadId) : Effect.void,
    ),
  );
  // Threads that failed before this server started, or while it was down.
  yield* forkParked(
    store.failedThreads().pipe(
      Effect.flatMap((failedThreads) => Effect.forEach(failedThreads, recoverQuietly)),
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.oversized-recovery.scan-failed", { cause }),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(makeWorker);
