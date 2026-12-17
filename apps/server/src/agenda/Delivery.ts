// Reacts for info items: records each finished turn and whether it told the user, runs the shadow
// check on turns that did not, and keeps
// a slot for every provider whose usage is spent. Provider-neutral: every provider's turn ends in
// run.updated, and the check runs on the text generation model the user chose.
import {
  CommandId,
  type ChatAttachment,
  type InfoItem,
  type InfoItemId,
  isListedThreadLineage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  firstSighting,
  lastUserMessage,
  turnReply,
} from "../orchestration-v2/TurnEndCheckReactor.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Notices from "./Notices.ts";
import { limitKey, spentLimits } from "./limitEta.ts";
import {
  afterCheck,
  type CheckState,
  checkMayRun,
  initialCheckState,
  isCheckedDriver,
  isStatusPull,
  isTrivialTurn,
  parseShadowVerdict,
  shadowCheckPrompt,
  turnTold,
} from "./shadowCheck.ts";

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
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const infos = yield* Notices.Notices;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const firstCompletion = firstSighting(1000);
  // A group shutdown can kill the generator before the reactor scope is interrupted.
  let stopping = false;
  const stopChecks = () => {
    stopping = true;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("SIGINT", stopChecks);
      process.on("SIGTERM", stopChecks);
    }),
    () =>
      Effect.sync(() => {
        process.off("SIGINT", stopChecks);
        process.off("SIGTERM", stopChecks);
      }),
  );

  const shadowCheck = Effect.fn("Delivery.shadowCheck")(function* (
    runId: string,
    lastMessage: string,
  ) {
    const { textGenerationModelSelection } = yield* settings.getSettings;
    // Providers run in a working directory; the check must not read a checkout.
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-info-check-" });
    const generated = yield* textGeneration.generateAgendaText({
      cwd,
      prompt: shadowCheckPrompt(lastMessage),
      modelSelection: textGenerationModelSelection,
    });
    const ranOn = generated.ranOn ?? textGenerationModelSelection;
    yield* infos.recordCheckModel({ runId, model: ranOn.model });
    const verdict = parseShadowVerdict(generated.answer);
    if (verdict === null) {
      return yield* Effect.logWarning("info shadow check answered in no known form", {
        runId,
        answer: generated.answer.slice(0, 200),
      });
    }
    yield* infos.recordLabel({
      runId,
      label: verdict.label,
      ...(verdict.label === "miss" ? { inferred: verdict.inferred } : {}),
    });
  }, Effect.scoped);

  // A signed-out or spent text generation provider fails every check; it is left alone with a
  // growing wait, and the user sees one slot for it until it works again.
  const checkStates = new Map<string, CheckState>();
  const guardedCheck = Effect.fnUntraced(function* (runId: string, reply: string) {
    const { textGenerationModelSelection } = yield* settings.getSettings;
    const instance = textGenerationModelSelection.instanceId;
    const at = DateTime.formatIso(yield* DateTime.now);
    const previous = checkStates.get(instance);
    const state = previous ?? initialCheckState;
    if (stopping || !checkMayRun(state, at)) return;
    const outcome = yield* shadowCheck(runId, reply).pipe(
      Effect.as({ ok: true as const, cause: "" }),
      Effect.catchCause((cause) =>
        Effect.succeed({ ok: false as const, cause: Cause.pretty(cause).split("\n")[0] ?? "" }),
      ),
    );
    if (stopping) return;
    const next = afterCheck(state, { ok: outcome.ok, at });
    checkStates.set(instance, next.state);
    const key = `check:${instance}`;
    if (next.report === "failing") {
      yield* Effect.logWarning("info shadow check paused", { instance, cause: outcome.cause });
      yield* infos
        .tell({
          threadId: null,
          source: "t3",
          input: {
            kind: "failure",
            key,
            text: `Result check paused: ${instance} failed. ${outcome.cause}`.slice(0, 480),
          },
          knownEta: next.state.retryAt ?? undefined,
        })
        .pipe(Effect.ignore);
    } else if (outcome.ok && (next.report === "recovered" || previous === undefined)) {
      // The card survives a restart, while the backoff map starts empty.
      if (next.report === "recovered") {
        yield* Effect.logInfo("info shadow check resumed", { instance });
      }
      yield* infos.endKey(key, "t3:recovered").pipe(Effect.ignore);
    }
  });

  const handle: Delivery["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "thread.archived" || event.type === "thread.deleted") {
        return yield* infos.endThread(
          event.threadId,
          event.type === "thread.archived" ? "archived" : "deleted",
        );
      }
      if (event.type === "thread.unarchived") return yield* infos.restoreThread(event.threadId);
      if (event.type !== "run.updated" || event.payload.status !== "completed") return;
      const run = event.payload;
      if (!firstCompletion(run.id)) return;
      // A delegated child or a structured run answers its caller, never the user.
      if (run.delegatedTaskId !== undefined || run.outputSchema !== undefined) return;
      const records = yield* projections.getThreadRecords(
        event.threadId,
        ["messages", "turnItems"],
        { messageRoles: ["assistant"], messageRunIds: [run.id], turnItemRunId: run.id },
      );
      const thread = records.thread;
      if (thread.archivedAt !== null || thread.deletedAt !== null) return;
      if (!isListedThreadLineage(thread.lineage) || thread.lineage.parentThreadId !== null) return;
      const reply = turnReply(records.turnItems, records.messages);
      if (reply === null) return;
      const model = thread.modelSelection.model;
      const told = turnTold(records.turnItems);

      const asked = lastUserMessage(records.turnItems);
      if (asked?.createdBy === "user" && isStatusPull(asked.text)) {
        const before = yield* infos.previousTurnUntold(event.threadId, run.id);
        if (before !== null) yield* infos.recordFeltMiss(before.model, "status-pull");
      }
      yield* infos.recordTurnEnd({
        runId: run.id,
        threadId: event.threadId,
        model,
        told,
        lastMessage: reply,
      });
      if (
        !told &&
        reply.trim() !== "" &&
        !isTrivialTurn(records.turnItems, reply) &&
        isCheckedDriver(thread.providerInstanceId) &&
        !stopping &&
        (yield* infos.claimCheck(run.id))
      ) {
        yield* guardedCheck(run.id, reply);
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("info turn end failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  /** Keeps one slot per spent provider, ended once its readings show it usable again. */
  const syncLimits = Effect.fnUntraced(function* (
    providers: ReadonlyArray<Parameters<typeof spentLimits>[0][number]>,
  ) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const spent = spentLimits(providers, nowMs);
    const live = (yield* infos.listLive()).items.filter(
      (item) => item.source === "t3" && item.key?.startsWith("limit:") === true,
    );
    for (const limit of spent) {
      const key = limitKey(limit.instanceId);
      if (!(yield* infos.limitSlotNeeded(key, limit.resetAt))) continue;
      yield* infos.tell({
        threadId: null,
        source: "t3",
        input: { kind: "failure", key, text: limit.name },
        knownEta: limit.resetAt,
      });
    }
    const spentKeys = new Set(spent.map((limit) => limitKey(limit.instanceId)));
    for (const item of live) {
      if (item.key !== undefined && !spentKeys.has(item.key))
        yield* infos.endKey(item.key, "t3:limit-reset");
    }
  });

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
    yield* syncLimits(yield* registry.getProviders);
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
            (event.type === "run.updated" && event.payload.status === "completed") ||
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
    yield* forkParked(
      Stream.runForEach(registry.streamChanges, (providers) =>
        syncLimits(providers).pipe(
          Effect.catchCause((cause) => Effect.logWarning("info limit slots failed", { cause })),
        ),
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
