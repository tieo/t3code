// Reacts for info items: records each finished turn and whether it told the user, runs the shadow
// check on turns that did not, alerts an agent once when a slot it owns passes its eta, and keeps
// a slot for every provider whose usage is spent. Provider-neutral: every provider's turn ends in
// run.updated, and the check runs on the text generation model the user chose.
import {
  CommandId,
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
import * as InfoItems from "./InfoItems.ts";
import { limitKey, spentLimits } from "./limitEta.ts";
import {
  afterCheck,
  type CheckState,
  checkMayRun,
  initialCheckState,
  isCheckedDriver,
  isStatusPull,
  parseShadowVerdict,
  shadowCheckPrompt,
  turnTold,
} from "./shadowCheck.ts";

const OVERDUE_MESSAGE_PREFIX = "message:info-overdue:";
const OWED_OVERDUE_MESSAGE_PREFIX = "message:info-owed-overdue:";
const SWEEP_EVERY = "1 minute";
const PRUNE_EVERY = "1 hour";

export class InfoReactor extends Context.Service<
  InfoReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/infoItems/InfoReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const infos = yield* InfoItems.InfoItems;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const firstCompletion = firstSighting(1000);

  const shadowCheck = Effect.fn("InfoReactor.shadowCheck")(function* (
    runId: string,
    lastMessage: string,
  ) {
    const { textGenerationModelSelection } = yield* settings.getSettings;
    // Providers run in a working directory; the check must not read a checkout.
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-info-check-" });
    const generated = yield* textGeneration.generateTranscriptionPostProcessing({
      cwd,
      prompt: shadowCheckPrompt(lastMessage),
      modelSelection: textGenerationModelSelection,
    });
    const verdict = parseShadowVerdict(generated.transcription);
    if (verdict === null) {
      return yield* Effect.logWarning("info shadow check answered in no known form", {
        runId,
        answer: generated.transcription.slice(0, 200),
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
    const state = checkStates.get(instance) ?? initialCheckState;
    if (!checkMayRun(state, at)) return;
    const outcome = yield* shadowCheck(runId, reply).pipe(
      Effect.as({ ok: true as const, cause: "" }),
      Effect.catchCause((cause) =>
        Effect.succeed({ ok: false as const, cause: Cause.pretty(cause).split("\n")[0] ?? "" }),
      ),
    );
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
    } else if (next.report === "recovered") {
      yield* Effect.logInfo("info shadow check resumed", { instance });
      yield* infos.endKey(key).pipe(Effect.ignore);
    }
  });

  const handle: InfoReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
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
      if (!told && reply.trim() !== "" && isCheckedDriver(thread.providerInstanceId)) {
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

  /** Alerts the owner of each slot past its eta, once, so it moves the eta or ends the slot. */
  const alertOverdue = Effect.fnUntraced(function* () {
    for (const item of yield* infos.takeOverdue()) {
      if (item.threadId === null || item.key === undefined) continue;
      const text =
        item.kind === "status"
          ? `[T3 Code, not the user] Your status ("${item.text}") passed its eta ${item.eta}. Call tell_user with kind status: a new eta, or ended:true when it is over.`
          : `[T3 Code, not the user] Your status \`${item.key}\` ("${item.text}") passed its eta ${item.eta}. Call tell_user with that key: a new eta, or ended:true when it is over.`;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:info-overdue:${item.itemId}`),
        threadId: item.threadId as ThreadId,
        messageId: MessageId.make(`${OVERDUE_MESSAGE_PREFIX}${item.itemId}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }
  });

  /**
   * Alerts the owner of each open item past its waitUntil, once per waitUntil, so it records
   * progress with a new one or closes the item; the user felt that miss, so it counts against
   * the owner's model.
   */
  const alertOwedOverdue = Effect.fnUntraced(function* () {
    for (const item of yield* infos.takeOwedOverdue()) {
      const shell = yield* projections
        .getThreadShell(item.ownerThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.archivedAt !== null) continue;
      yield* infos.recordFeltMiss(shell.modelSelection.model, "owed-overdue");
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:info-owed-overdue:${item.itemId}:${item.waitUntil}`),
        threadId: item.ownerThreadId,
        messageId: MessageId.make(`${OWED_OVERDUE_MESSAGE_PREFIX}${item.itemId}:${item.waitUntil}`),
        text: `[T3 Code, not the user] The user's request ${item.itemId} ("${item.text.slice(0, 200)}") passed its waitUntil ${item.waitUntil}. Call open_item_progress with a new waitUntil, or open_item_close when it is done.`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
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
      if (item.key !== undefined && !spentKeys.has(item.key)) yield* infos.endKey(item.key);
    }
  });

  const start: InfoReactor["Service"]["start"] = Effect.fn("InfoReactor.start")(function* () {
    const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? threadReactions.run(event.threadId, handle(event))
          : Effect.void,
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
      Effect.gen(function* () {
        yield* alertOverdue();
        yield* alertOwedOverdue();
        yield* syncLimits(yield* registry.getProviders);
      }).pipe(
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

  return { start, handle } satisfies InfoReactor["Service"];
});

export const layer = Layer.effect(InfoReactor, make);
