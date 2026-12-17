// Reacts for info items: delivers stored answers, ends a session's items with it and wakes Agenda
// subscribers on the events that change what they show.
import {
  CommandId,
  type ChatAttachment,
  type InfoItemId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Notices from "./Notices.ts";

const SWEEP_EVERY = "1 minute";
const PRUNE_EVERY = "1 hour";

export class Delivery extends Context.Service<
  Delivery,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** What passes without an event: phone steps past their eta, spent limits. */
    readonly sweep: () => Effect.Effect<
      void,
      Notices.InfoItemsStorageError | Notices.InfoItemRefusedError
    >;
  }
>()("t3/agenda/Delivery") {}

export const explainDecision = Effect.fn("Delivery.explainDecision")(function* (
  itemId: InfoItemId,
) {
  const infos = yield* Notices.Notices;
  const prompt = yield* infos.decisionPrompt(itemId);
  const { textGenerationModelSelection } = yield* (yield* ServerSettings.ServerSettingsService)
    .getSettings;
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "t3-decision-",
  });
  const result = yield* (yield* TextGeneration.TextGeneration)
    .generateAgendaText({
      cwd,
      prompt,
      modelSelection: textGenerationModelSelection,
    })
    .pipe(Effect.timeout("30 seconds"));
  const text = result.answer.trim();
  if (!text)
    return yield* new Notices.InfoItemRefusedError({
      reason: "The model returned no explanation.",
    });
  return { text, model: (result.ranOn ?? textGenerationModelSelection).model };
}, Effect.scoped);

// The command receipt and message identity survive a restart between dispatch and acknowledgement.
export const deliverAnswer = Effect.fn("Delivery.deliverAnswer")(function* (
  infos: Notices.Notices["Service"],
  engine: Orchestrator.OrchestratorV2["Service"],
  answer: {
    itemId: InfoItemId;
    threadId: ThreadId;
    text: string;
    attachments: readonly ChatAttachment[];
  },
) {
  const { itemId, threadId, text } = answer;
  yield* engine
    .dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:info-answer:${itemId}`),
      threadId,
      messageId: MessageId.make(`message:info-answer:${itemId}`),
      text,
      attachments: answer.attachments,
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "server",
    })
    .pipe(
      Effect.timeout("30 seconds"),
      Effect.tapError(() => infos.settleDelivery(itemId, false)),
    );
  yield* infos.settleDelivery(itemId, true);
});

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const events = yield* OrchestrationEventStore;
  const infos = yield* Notices.Notices;
  const handle: Delivery["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "thread.archived" || event.type === "thread.deleted") {
        return yield* infos.endThread(
          event.threadId,
          event.type === "thread.archived" ? "archived" : "deleted",
        );
      }
      if (event.type === "thread.unarchived") return yield* infos.restoreThread(event.threadId);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("info thread event failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  const sweep = Effect.fn("Delivery.sweep")(function* () {
    yield* Effect.forEach(
      yield* infos.pendingAnswers(),
      (answer) =>
        deliverAnswer(infos, engine, answer).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("answer delivery failed", { itemId: answer.itemId, cause }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
    yield* infos.endPastPhoneSteps();
    yield* infos.sweepStale();
  });

  const start: Delivery["Service"]["start"] = Effect.fn("Delivery.start")(function* () {
    const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();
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
          const handleThread =
            event.type === "thread.archived" ||
            event.type === "thread.unarchived" ||
            event.type === "thread.deleted"
              ? threadReactions.run(event.threadId, handle(event))
              : Effect.void;
          return wake ? Effect.andThen(infos.notifyAgenda(), handleThread) : handleThread;
        },
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("info turn end stream failed", { cause })),
      ),
    );
    // A reset or an eta passes without any event, so a slow sweep notices both.
    yield* forkParked(
      sweep().pipe(
        Effect.catchCause((cause) => Effect.logWarning("info sweep failed", { cause })),
        Effect.repeat(Schedule.spaced(SWEEP_EVERY)),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      infos.prune().pipe(
        Effect.catchCause((cause) => Effect.logWarning("info prune failed", { cause })),
        Effect.repeat(Schedule.spaced(PRUNE_EVERY)),
        Effect.asVoid,
      ),
    );
  });

  return { start, handle, sweep } satisfies Delivery["Service"];
});

export const layer = Layer.effect(Delivery, make);
