import { CommandId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";

/** Automatic preparation retries per failed run before the thread is left to the user. */
const MAX_AUTO_RETRIES = 3;
const SWEEP_LIMIT = 20;

/**
 * Retries failed worktree preparation for threads with held queues, bounded per run;
 * the retry releases the held queue when the preparation owns it.
 */
const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const attempts = new Map<string, number>();
  return Effect.fn("WorkspacePreparationRecoveryWorker.sweep")(function* () {
    const candidates = yield* projections
      .getWorkspacePreparationRetryCandidates({ limit: SWEEP_LIMIT })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("workspace-preparation-recovery.query-failed", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
    for (const candidate of candidates) {
      const attempt = attempts.get(candidate.runId) ?? 0;
      if (attempt >= MAX_AUTO_RETRIES) continue;
      attempts.set(candidate.runId, attempt + 1);
      yield* launches
        .retryPreparation({
          commandId: CommandId.make(`workspace-retry-auto:${candidate.runId}:${attempt}`),
          threadId: candidate.threadId,
          runId: candidate.runId,
        })
        .pipe(
          Effect.tap(() =>
            Effect.logInfo("workspace-preparation-recovery.retry", {
              threadId: candidate.threadId,
              runId: candidate.runId,
              attempt: attempt + 1,
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("workspace-preparation-recovery.retry-failed", {
              threadId: candidate.threadId,
              runId: candidate.runId,
              cause,
            }),
          ),
        );
    }
  });
});

export class WorkspacePreparationRecoveryWorker extends Context.Service<
  WorkspacePreparationRecoveryWorker,
  Record<string, never>
>()("t3/orchestration-v2/WorkspacePreparationRecoveryWorker") {}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("workspace-preparation-recovery", sweep());
  }),
);
