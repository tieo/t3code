// Reacts for info items: records each finished turn and whether it told the user, runs the shadow
// check on turns that did not, alerts an agent once when a slot it owns passes its eta, and keeps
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
  TextGenerationError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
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

const OVERDUE_MESSAGE_PREFIX = "message:info-overdue:";
/** Tries an overdue alert gets before its waits are marked undeliverable on the session. */
const ALERT_TRIES = 5;
const SWEEP_EVERY = "1 minute";
const PRUNE_EVERY = "1 hour";

interface OverdueOfThread {
  readonly slots: Array<InfoItem>;
  readonly owed: Array<Notices.OwedOverdue>;
}

/** Keep one stored line per wait so a queued reminder can drop resolved items. */
function overdueLines(due: OverdueOfThread): Array<string> {
  return [
    ...due.slots.map((slot) =>
      slot.kind === "status"
        ? `- Your status ("${slot.text}") passed its eta ${slot.eta}. Call tell_user with kind status: a new eta, or ended:true when it is over.`
        : `- Your status \`${slot.key}\` ("${slot.text}") passed its eta ${slot.eta}. Call tell_user with that key: a new eta, or ended:true when it is over.`,
    ),
    ...due.owed.map(
      (item) => `- Request ${item.itemId} due ${item.waitUntil} "${item.text.slice(0, 200)}"`,
    ),
  ];
}

export class Delivery extends Context.Service<
  Delivery,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** What passes without an event: phone steps past their eta, overdue alerts, spent limits. */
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
    // Like the assistant's own calls, a check that never answers is a failure after a minute,
    // not a reactor stalled on one provider until the process ends.
    const generated = yield* textGeneration
      .generateAgendaText({
        cwd,
        prompt: shadowCheckPrompt(lastMessage),
        modelSelection: textGenerationModelSelection,
      })
      .pipe(Effect.timeout("60 seconds"));
    const ranOn = generated.ranOn ?? textGenerationModelSelection;
    yield* infos.recordCheckModel({ runId, model: ranOn.model });
    const verdict = parseShadowVerdict(generated.answer);
    if (verdict === null) {
      // An answer in no known form labels nothing; failing the check hands the turn back for a
      // retry after the backoff instead of spending its claim on an unreadable answer.
      yield* Effect.logWarning("info shadow check answered in no known form", {
        runId,
        answer: generated.answer.slice(0, 200),
      });
      return yield* new TextGenerationError({
        operation: "generateAgendaText",
        detail: "The result check model answered in no known form.",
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
    // Claimed only once the check may run: a turn that ends during the backoff stays pending
    // for the sweep instead of being spent unanswered.
    if (!(yield* infos.claimCheck(runId))) return;
    const outcome = yield* shadowCheck(runId, reply).pipe(
      Effect.as({ ok: true as const, cause: "" }),
      Effect.catchCause((cause) =>
        Effect.succeed({ ok: false as const, cause: Cause.pretty(cause).split("\n")[0] ?? "" }),
      ),
    );
    if (!outcome.ok) {
      // The generation failed, so the claim goes back: the sweep retries this turn once the
      // backoff ends instead of the turn being lost to the pause. Handed back even while
      // stopping, so a shutdown mid-check does not spend the turn either.
      yield* infos
        .releaseCheck(runId)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("info shadow check could not be handed back", { runId, cause }),
          ),
        );
    }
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
      // The user may have moved the check to another provider while this one was paused;
      // its card would otherwise stay live forever.
      const stale = (yield* infos.listLive()).items.filter(
        (item) =>
          item.source === "t3" && item.key?.startsWith("check:") === true && item.key !== key,
      );
      for (const item of stale) {
        if (item.key !== undefined)
          yield* infos.endKey(item.key, "t3:recovered").pipe(Effect.ignore);
      }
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
      const checkable =
        !told &&
        reply.trim() !== "" &&
        !isTrivialTurn(records.turnItems, reply) &&
        isCheckedDriver(thread.providerInstanceId);
      yield* infos.recordTurnEnd({
        runId: run.id,
        threadId: event.threadId,
        model,
        told,
        lastMessage: reply,
        // Kept whole so a check that cannot run now (backoff, generation failure, restart)
        // is retried by the sweep instead of lost with this event.
        ...(checkable ? { checkMessage: reply } : {}),
      });
      if (checkable && !stopping) {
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

  /**
   * One alert per session per sweep for everything it owns past its time. A wait is claimed only
   * once its alert went out; a failed alert waits longer before each retry and is reported once,
   * and after ALERT_TRIES its waits are claimed and the session's row says the alert failed. An
   * archived, deleted or missing session is not woken and its waits are claimed quietly.
   */
  const alertStates = new Map<ThreadId, CheckState>();
  const alertOverdue = Effect.fnUntraced(function* () {
    const { slots, owed } = yield* infos.overdue();
    const at = DateTime.formatIso(yield* DateTime.now);
    const byThread = new Map<ThreadId, OverdueOfThread>();
    const entry = (threadId: ThreadId) => {
      const existing = byThread.get(threadId) ?? { slots: [], owed: [] };
      byThread.set(threadId, existing);
      return existing;
    };
    for (const slot of slots) {
      if (slot.threadId !== null && slot.key !== undefined) entry(slot.threadId).slots.push(slot);
    }
    for (const item of owed) entry(item.ownerThreadId).owed.push(item);
    for (const [threadId, snapshot] of byThread) {
      const state = alertStates.get(threadId) ?? initialCheckState;
      if (!checkMayRun(state, at)) continue;
      const lookup = yield* Effect.result(projections.getThreadShell(threadId));
      if (lookup._tag === "Failure") {
        yield* Effect.logWarning("Could not check the session for overdue alerts", {
          threadId,
          error: lookup.failure,
        });
        continue;
      }
      const shell = lookup.success;
      // A queued reminder can outlive the status it quotes. Leave it unclaimed until idle.
      const due: OverdueOfThread = { slots: [], owed: snapshot.owed };
      for (const slot of snapshot.slots) {
        if (slot.kind === "status" && shell && !shell.archivedAt && !shell.deletedAt) {
          if (shell.activeRunId !== null) continue;
          if (threadId.startsWith("thread:delegated-task:")) {
            yield* infos.retireCompletedDelegateStatus(slot.itemId);
          }
          if (!(yield* infos.statusStillDue(slot.itemId))) continue;
        }
        due.slots.push(slot);
      }
      if (!due.slots.length && !due.owed.length) continue;
      const claim = infos.claimOverdue({
        slots: due.slots.map((slot) => slot.itemId),
        owed: due.owed.map(({ itemId, waitUntil }) => ({ itemId, waitUntil })),
      });
      if (shell === null || shell.archivedAt !== null || shell.deletedAt !== null) {
        alertStates.delete(threadId);
        yield* claim;
        continue;
      }
      const lines = overdueLines(due);
      const stamp = Hash.string(
        [
          ...due.slots.map((slot) => `${slot.itemId}@${slot.eta}`),
          ...due.owed.map((item) => `${item.itemId}@${item.waitUntil}`),
        ].join(","),
      );
      const messageId = MessageId.make(`${OVERDUE_MESSAGE_PREFIX}${threadId}:${stamp}`);
      yield* infos.rememberReminder(
        threadId,
        messageId,
        [
          ...due.slots.map(({ itemId }) => ({ itemId, wait: null })),
          ...due.owed.map(({ itemId, waitUntil }) => ({ itemId, wait: waitUntil })),
        ].map((part, i) => ({ ...part, line: lines[i]! })),
      );
      const failure = yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:info-overdue:${threadId}:${stamp}`),
          threadId,
          messageId,
          text: Notices.reminderText(lines, due.owed.length > 0),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error)),
        );
      const next = afterCheck(state, { ok: failure === null, at });
      const alertKey = `alert:${threadId}`;
      if (failure !== null) {
        if (next.state.failures < ALERT_TRIES) {
          alertStates.set(threadId, next.state);
          if (next.report === "failing") {
            yield* Effect.logWarning("info overdue alert not sent, retrying with backoff", {
              threadId,
              error: failure,
            });
          }
          continue;
        }
        alertStates.delete(threadId);
        yield* Effect.logWarning("info overdue alert given up", { threadId, error: failure });
        yield* claim;
        yield* infos
          .tell({
            threadId,
            source: "t3",
            input: {
              kind: "failure",
              key: alertKey,
              text: `Could not tell this session that ${lines.length} of its waits passed their time.`,
            },
          })
          .pipe(Effect.ignore);
        continue;
      }
      alertStates.delete(threadId);
      if (next.report === "recovered") yield* infos.endKey(alertKey).pipe(Effect.ignore);
      yield* claim;
      // The user felt each owed wait that passed, so it counts against the owner's model.
      for (const _ of due.owed) {
        yield* infos.recordFeltMiss(shell.modelSelection.model, "owed-overdue");
      }
    }
  });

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
    // Checks a pause, a failure or a restart left pending run now, once the backoff allows;
    // guardedCheck claims each one, so a turn is never checked twice.
    yield* Effect.forEach(
      yield* infos.pendingChecks(),
      (pending) =>
        guardedCheck(pending.runId, pending.checkMessage).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("pending shadow check failed", { runId: pending.runId, cause }),
          ),
        ),
      { discard: true },
    );
    yield* infos.endPastPhoneSteps();
    yield* infos.sweepStale();
    yield* alertOverdue();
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
