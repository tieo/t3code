import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadTendingInput, ThreadTendingResult } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Jobs from "../jobs/Jobs.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  sameTendingObservation,
  tendingObservation,
  ThreadTendingGuard,
} from "./ThreadTendingState.ts";

export class ThreadTendingError extends Schema.TaggedError<ThreadTendingError>()(
  "ThreadTendingError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export const SettlementEvidence = Context.Reference<
  (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error>
>("t3/orchestration-v2/ThreadTending/SettlementEvidence", {
  defaultValue: () => () => Effect.succeed(false),
});

export const ThreadTending = Context.Reference<{
  readonly run: (
    input: ThreadTendingInput,
  ) => Effect.Effect<
    typeof ThreadTendingResult.Type,
    | ThreadTendingError
    | Jobs.JobsError
    | Orchestrator.OrchestratorV2Error
    | ThreadManagement.ThreadManagementProviderInstanceDisabledError
  >;
}>("t3/orchestration-v2/ThreadTending", {
  defaultValue: () => ({
    run: () =>
      Effect.fail(new ThreadTendingError({ message: "Guarded thread tending is unavailable." })),
  }),
});

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const jobs = yield* Jobs.Jobs;
  const checkEvidence = yield* SettlementEvidence;
  const random = yield* SecureRandom.SecureRandom;
  const observe = Effect.fn("ThreadTending.observe")(function* (threadId: ThreadId) {
    const generation = yield* threads.getThreadEventSequence(threadId);
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) {
      return yield* new ThreadTendingError({ message: "The thread is unavailable." });
    }
    if (generation !== (yield* threads.getThreadEventSequence(threadId))) {
      return yield* new ThreadTendingError({ message: "The thread changed during observation." });
    }
    return { shell, observation: tendingObservation(shell, generation) };
  });

  const run: (typeof ThreadTending.Service)["run"] = Effect.fn("ThreadTending.run")(function* ({
    threadId,
    operation,
  }) {
    if (operation.action === "observe") {
      const { observation } = yield* observe(threadId);
      return { status: "observed", observation };
    }
    const { expected } = operation;
    if (operation.action === "resume") {
      const result = yield* jobs.resumeFromReceipt({ threadId, expected, ...operation.receipt });
      return { status: result.replayed ? "already_applied" : "applied", sequence: result.sequence };
    }

    const { shell, observation } = yield* observe(threadId);
    if (!sameTendingObservation(observation, expected)) {
      return yield* new ThreadTendingError({
        message: "The thread changed since it was observed.",
      });
    }
    if (operation.action === "settle") {
      const runId = expected.latestRunId;
      if (
        runId === null ||
        !(yield* checkEvidence(threadId, runId).pipe(
          Effect.mapError(
            (cause) =>
              new ThreadTendingError({
                message: "Could not check the settlement evidence.",
                cause,
              }),
          ),
        ))
      ) {
        return yield* new ThreadTendingError({
          message: "The expected run did not pass the settlement evidence gate.",
        });
      }
    }

    const commandId = CommandId.make(`server:thread-tend:${yield* random.uuidV4()}`);
    const result = yield* threads
      .dispatch(
        operation.action === "settle"
          ? { type: "thread.auto-settle", commandId, threadId, snapshotAt: shell.updatedAt }
          : { type: "thread.unsnooze", commandId, threadId, reason: "system" },
      )
      .pipe(Effect.provideService(ThreadTendingGuard, { commandId, expected }));
    return { status: "applied", sequence: result.sequence };
  });
  return { run } satisfies typeof ThreadTending.Service;
});

export const layer = Layer.effect(ThreadTending, make);
