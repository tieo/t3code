// Wakes Agenda subscribers on the events that change what they show, and prunes what the Agenda
// keeps beyond its use.
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { isLiveStreamBufferCause } from "../orchestration-v2/LiveStreamBudget.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as Notices from "./Notices.ts";

const PRUNE_EVERY = "1 hour";

// A failed wake subscription resubscribes, which re-reads the cursor; the cap keeps a
// persistently failing store from retrying and warning constantly.
const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(10))),
  ),
);

export class Delivery extends Context.Service<
  Delivery,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/agenda/Delivery") {}

const make = Effect.gen(function* () {
  const events = yield* OrchestrationEventStore;
  const infos = yield* Notices.Notices;

  const start: Delivery["Service"]["start"] = Effect.fn("Delivery.start")(function* () {
    yield* forkParked(
      Stream.runForEach(
        Stream.unwrap(
          events.latestApplicationSequence.pipe(
            Effect.map((afterSequence) => events.streamApplicationEvents({ afterSequence })),
          ),
        ),
        (stored) => {
          if ("aggregateKind" in stored)
            return stored.type === "project.deleted" ||
              (stored.type === "project.meta-updated" && stored.payload.archivedAt !== undefined)
              ? Effect.asVoid(infos.notifyAgenda())
              : Effect.void;
          const { event } = stored;
          const wake =
            event.type === "run.updated" ||
            (event.type === "run.created" && event.payload.queueHeld === true) ||
            event.type === "transcript.edited" ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "dynamic_tool" &&
              event.payload.status === "completed") ||
            (event.type === "message.updated" && !event.payload.streaming) ||
            event.type === "thread.metadata-updated" ||
            event.type === "thread.visit-recorded" ||
            event.type === "thread.archived" ||
            event.type === "thread.unarchived" ||
            event.type === "thread.deleted";
          return wake ? Effect.asVoid(infos.notifyAgenda()) : Effect.void;
        },
      ).pipe(
        // A full live buffer is backpressure, not a failure: resubscribing re-reads the cursor.
        Effect.tapCause((cause) =>
          isLiveStreamBufferCause(cause)
            ? Effect.void
            : Effect.logWarning("Agenda wake stream failed", { cause }),
        ),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- the supervisor retries with capped backoff until interrupted.
        Effect.retry(backoff),
      ),
    );
    yield* forkParked(
      infos.prune().pipe(
        Effect.catchCause((cause) => Effect.logWarning("Agenda prune failed", { cause })),
        Effect.repeat(Schedule.spaced(PRUNE_EVERY)),
        Effect.asVoid,
      ),
    );
  });

  return { start } satisfies Delivery["Service"];
});

export const layer = Layer.effect(Delivery, make);
