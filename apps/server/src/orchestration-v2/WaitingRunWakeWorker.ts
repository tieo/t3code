import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { routineSpan } from "@t3tools/shared/observability";

import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const due = DueHint.make();
  // A new waiting run brings a wake earlier, and an unarchived thread brings back the wakes
  // that passed while it was archived; a run that ends drains the queue itself.
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      (event.type === "run.created" && event.payload.waitsForTurnUntil !== undefined) ||
      event.type === "thread.unarchived"
        ? due.invalidate
        : Effect.void,
    ),
  );
  return Effect.fn("WaitingRunWakeWorker.sweep", { attributes: routineSpan })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const wakes = yield* projections.getWaitingRunWakes();
    const dueThreadIds = [
      ...new Set(wakes.filter((wake) => wake.wakeAtMs <= nowMs).map((wake) => wake.threadId)),
    ];
    if (dueThreadIds.length > 0) yield* orchestrator.startDueWaitingRuns(dueThreadIds);
    const later = wakes.filter((wake) => wake.wakeAtMs > nowMs).map((wake) => wake.wakeAtMs);
    yield* due.record(readVersion, later.length === 0 ? Infinity : Math.min(...later), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("waiting-run-wake", sweep());
  }),
);
