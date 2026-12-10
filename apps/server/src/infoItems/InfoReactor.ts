// Reacts for info items: records each finished turn and whether it told the user, runs the shadow
// check on turns that did not, alerts an agent once when a slot it owns passes its eta, and keeps
// a slot for every provider whose usage is spent. Provider-neutral: every provider's turn ends in
// run.updated, and the check runs on the text generation model the user chose.
import {
  CommandId,
  ZEN_DIGEST_MAX_MISSING,
  ZEN_DIGEST_RUN_FAILURE_MESSAGE_LIMIT,
  type ZenDigestRunFailure,
  ZEN_DIGEST_MISSING_TERM_LIMIT,
  type InfoItem,
  InfoItemId,
  isListedThreadLineage,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  MessageId,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  lightTextGenerationRoomSelection,
  resolveLightTextGenerationModelSelection,
} from "@t3tools/shared/serverSettings";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  firstSighting,
  lastUserMessage,
  turnReply,
} from "../orchestration-v2/TurnEndCheckReactor.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { DigestKnownNames } from "./DigestKnownNames.ts";
import * as InfoItems from "./InfoItems.ts";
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
import {
  buildDigestInput,
  cardReviewNote,
  digestCardText,
  digestJudgePrompt,
  digestWorthy,
  focusBlocks,
  isTypedUserMessage,
  matchDecisionOption,
  parseDigest,
  parseJudgeTerms,
} from "./zenDigest.ts";

/** The newest of his messages a digest reads, among which his last typed ones sit. */
const DIGEST_USER_WINDOW = 40;
/** The newest agent messages a digest reads; the blocks cut from them are capped further. */
const DIGEST_MESSAGE_WINDOW = 80;
/** The newest messages of any role read for the conversation before the unread part. */
const DIGEST_EARLIER_WINDOW = 60;
const DIGEST_TIMEOUT = "60 seconds";
/** The whole gate: two judge runs, one more digest, two judge runs again. */
const DIGEST_GATE_TIMEOUT = "150 seconds";
/** Digests that call the model at once; the rest wait, so a burst of turn ends is not a burst of calls. */
const DIGEST_CONCURRENCY = 2;
const OVERDUE_MESSAGE_PREFIX = "message:info-overdue:";
/** Tries an overdue alert gets before its waits are marked undeliverable on the session. */
const ALERT_TRIES = 5;
const SWEEP_EVERY = "1 minute";
const PRUNE_EVERY = "1 hour";

interface OverdueOfThread {
  readonly slots: Array<InfoItem>;
  readonly owed: Array<InfoItems.OwedOverdue>;
}

/** One line per wait that passed, each saying how the session answers it. */
function overdueLines(due: OverdueOfThread): Array<string> {
  return [
    ...due.slots.map((slot) =>
      slot.kind === "status"
        ? `- Your status ("${slot.text}") passed its eta ${slot.eta}. Call tell_user with kind status: a new eta, or ended:true when it is over.`
        : `- Your status \`${slot.key}\` ("${slot.text}") passed its eta ${slot.eta}. Call tell_user with that key: a new eta, or ended:true when it is over.`,
    ),
    ...due.owed.map(
      (item) =>
        `- The user's request ${item.itemId} ("${item.text.slice(0, 200)}") passed its waitUntil ${item.waitUntil}. Call open_item_progress with a new waitUntil, or open_item_close when it is done.`,
    ),
  ];
}

export class InfoReactor extends Context.Service<
  InfoReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Resolves once the digests that `handle` started have ended. */
    readonly digestsIdle: Effect.Effect<void>;
    /** What passes without an event: phone steps past their eta, overdue alerts, spent limits. */
    readonly sweep: () => Effect.Effect<
      void,
      InfoItems.InfoItemsStorageError | InfoItems.InfoItemRefusedError
    >;
  }
>()("t3/infoItems/InfoReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const knownNames = yield* DigestKnownNames;
  const infos = yield* InfoItems.InfoItems;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const firstCompletion = firstSighting(1000);
  const scope = yield* Effect.scope;
  const digestGate = yield* Semaphore.make(DIGEST_CONCURRENCY);
  const digests = new Set<Fiber.Fiber<void>>();
  const inflight = new Set<string>();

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
    const ranOn = generated.ranOn ?? textGenerationModelSelection;
    yield* infos.recordCheckModel({ runId, model: ranOn.model });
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
  // The result check and the card digest each keep their own breaker: a digest that times out must
  // not pause the result check, which the user sees as a slot.
  // The breaker belongs to the seat the call runs on, which for a digest may be a borrowed one.
  const guarded = Effect.fnUntraced(function* <A, E>(
    kind: "check" | "digest",
    instance: string,
    call: Effect.Effect<A, E>,
  ) {
    const breaker = `${kind}:${instance}`;
    const at = DateTime.formatIso(yield* DateTime.now);
    const state = checkStates.get(breaker) ?? initialCheckState;
    if (!checkMayRun(state, at)) return { outcome: "skipped" as const };
    const outcome = yield* call.pipe(
      Effect.map((value) => ({ ok: true as const, cause: "", value })),
      Effect.catchCause((cause) =>
        Effect.succeed({ ok: false as const, cause: Cause.pretty(cause).split("\n")[0] ?? "" }),
      ),
    );
    const next = afterCheck(state, { ok: outcome.ok, at });
    checkStates.set(breaker, next.state);
    const key = `check:${instance}`;
    if (next.report === "failing") {
      yield* Effect.logWarning(`info ${kind} paused`, { instance, cause: outcome.cause });
      if (kind === "digest") return { outcome: "failed" as const };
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
      yield* Effect.logInfo(`info ${kind} resumed`, { instance });
      if (kind === "check") yield* infos.endKey(key).pipe(Effect.ignore);
    }
    return outcome.ok
      ? { outcome: "ok" as const, value: outcome.value }
      : { outcome: "failed" as const };
  });
  const guardedCheck = Effect.fnUntraced(function* (runId: string, reply: string) {
    const { textGenerationModelSelection } = yield* settings.getSettings;
    return yield* guarded(
      "check",
      textGenerationModelSelection.instanceId,
      shadowCheck(runId, reply),
    );
  });

  /**
   * The card digest of a completed run: his last typed messages and the agent's unread ones go to
   * the text generation model once, and the answer is stored for clients. Any way it ends short
   * of a parsed answer stores "failed", so a card never waits on a digest that will not come.
   */
  const digestRun = Effect.fn("InfoReactor.digestRun")(function* (
    threadId: ThreadId,
    runId: RunId,
    endedAt: string,
    resume: boolean,
  ) {
    // Two reads by role: a busy agent's messages never push his last typed ones out of the window.
    const { messages: userMessages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: DIGEST_USER_WINDOW,
    });
    // Only this turn's text is new: the earlier turns of the window come as a short summary.
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["assistant"],
      messageRunIds: [runId],
      recentMessageLimit: DIGEST_MESSAGE_WINDOW,
    });
    const typed = userMessages
      .filter(isTypedUserMessage)
      .toSorted(
        (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
      );
    const lastTyped = typed.at(-1);
    const unread = messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !message.streaming &&
          message.text.trim() !== "" &&
          (lastTyped === undefined ||
            DateTime.toEpochMillis(message.createdAt) >
              DateTime.toEpochMillis(lastTyped.createdAt)),
      )
      .toSorted(
        (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
      );
    if (unread.length === 0) {
      // A resumed digest is already recorded as pending; with nothing to read it never comes.
      if (resume) yield* infos.finishDigest({ runId, status: "failed" });
      else yield* infos.skipDigest({ threadId, runId, endedAt });
      yield* Effect.logInfo("zen digest skipped", { runId, reason: "no unread agent text" });
      return;
    }
    const runIds = [
      ...new Set([
        runId,
        ...unread.flatMap((message) => (message.runId === null ? [] : [message.runId])),
      ]),
    ];
    const runs =
      runIds.length === 0
        ? []
        : (yield* projections.getThreadRecords(threadId, ["runs"], { runIds })).runs;
    const typedIds = new Set<string>(typed.map((message) => message.id));
    const startedByTyped = new Map(runs.map((run) => [run.id, typedIds.has(run.userMessageId)]));
    // A decision closes only on his own words: the run must have been started by his newest typed
    // message, which then has to pick one of the options by itself.
    // A follow-up asked from a card is a question about it, never the answer to a decision: it
    // closes nothing and is not offered the open decision.
    const startedBy = runs.find((run) => run.id === runId)?.userMessageId;
    const followUp = userMessages.find((message) => message.id === startedBy)?.zenFollowUp;
    const answersDecision =
      followUp === undefined &&
      lastTyped !== undefined &&
      runs.some((run) => run.id === runId && run.userMessageId === lastTyped.id);
    // Read from the run itself, never from the model: his typed message started this turn.
    const startedByHim = runs.some((run) => run.id === runId && typedIds.has(run.userMessageId));
    const decision =
      lastTyped === undefined || followUp !== undefined
        ? null
        : yield* infos.openDecision(threadId, DateTime.formatIso(lastTyped.createdAt));
    // What the card's context and each question's "for" read besides the unread messages.
    const firstUnreadAt = DateTime.toEpochMillis(unread[0]!.createdAt);
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const project =
      shell === null
        ? Option.none()
        : yield* projects
            .get(shell.projectId, { includeDeleted: true })
            .pipe(Effect.orElseSucceed(() => Option.none()));
    const requests = yield* infos.openRequests(threadId, 4).pipe(Effect.orElseSucceed(() => []));
    const { messages: recent } = yield* projections.getThreadRecords(threadId, ["messages"], {
      recentMessageLimit: DIGEST_EARLIER_WINDOW,
    });
    const session = {
      project: Option.isSome(project) ? project.value.title : "",
      title: shell?.title ?? "",
      requests,
      earlier: recent
        .filter(
          (message) =>
            !message.streaming &&
            message.text.trim() !== "" &&
            DateTime.toEpochMillis(message.createdAt) < firstUnreadAt &&
            (message.role === "assistant" || isTypedUserMessage(message)),
        )
        .toSorted(
          (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
        )
        .map((message) => ({
          who: message.role === "assistant" ? ("agent" as const) : ("user" as const),
          text: message.text,
        })),
      seenMinutesBefore:
        lastTyped === undefined
          ? null
          : Math.max(
              0,
              Math.round((firstUnreadAt - DateTime.toEpochMillis(lastTyped.createdAt)) / 60_000),
            ),
    };
    const carried = yield* infos.earlierDigest(threadId, {
      before: endedAt,
      // The card a follow-up was asked from ended before the follow-up was typed.
      since:
        lastTyped === undefined || followUp !== undefined
          ? null
          : DateTime.formatIso(lastTyped.createdAt),
    });
    const input = buildDigestInput({
      carried:
        carried === null ? undefined : { title: carried.title, headlines: carried.headlines },
      session,
      typed: typed.map((message) => ({
        messageId: message.id,
        at: DateTime.formatIso(message.createdAt),
        text: message.text,
      })),
      unread: unread.map((message) => ({
        messageId: message.id,
        text: message.text,
        startedByTyped: message.runId !== null && startedByTyped.get(message.runId) === true,
      })),
      decision: decision ?? undefined,
    });
    const claimed =
      resume ||
      (yield* infos.beginDigest({
        threadId,
        runId,
        endedAt,
        messageIds: [
          ...new Set([...(carried?.messageIds ?? []), ...unread.map((message) => message.id)]),
        ],
      }));
    if (!claimed) return;
    // Per turn work never runs on a heavy model: a provider without a light one lends the work to
    // another seat's, and with none the card shows its first line.
    const current = yield* settings.getSettings;
    const modelSelection =
      resolveLightTextGenerationModelSelection(current) ??
      lightTextGenerationRoomSelection({
        rejected: current.textGenerationModelSelection,
        providers: yield* registry.getProviders,
        settings: current,
        now: yield* Clock.currentTimeMillis,
        usable: (seat, model) =>
          seat.status !== "error" &&
          isProviderAvailable(seat) &&
          isProviderTextGenerationCapable(seat) &&
          seat.models.find((candidate) => candidate.slug === model)?.supportsTextGeneration !==
            false,
      });
    if (modelSelection === null) {
      yield* Effect.logInfo("zen digest skipped, no light text generation model", { runId });
      yield* infos.finishDigest({ runId, status: "failed" });
      return;
    }
    // The cwd prefix names these calls in provider transcripts, so the usage scan prices them.
    const ask = Effect.fnUntraced(function* (prompt: string, prefix: string) {
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
      return yield* textGeneration.generateTranscriptionPostProcessing({
        cwd,
        prompt,
        modelSelection,
      });
    });
    const call = Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      const generated = yield* ask(input.prompt, "t3-zen-digest-");
      const model = (generated.ranOn ?? modelSelection).model;
      yield* Effect.logInfo("zen digest answered", {
        runId,
        model,
        promptChars: input.prompt.length,
        answerChars: generated.transcription.length,
        ms: (yield* Clock.currentTimeMillis) - startedAt,
      });
      const parsed = parseDigest(generated.transcription, input);
      if (parsed !== null && parsed.droppedUrls.length > 0) {
        yield* Effect.logWarning("zen digest dropped urls the messages never held", {
          runId,
          urls: parsed.droppedUrls,
        });
      }
      if (parsed === null) {
        yield* Effect.logWarning("zen digest answered in no known form", {
          runId,
          answer: generated.transcription.slice(0, 200),
        });
      }
      return { model, parsed };
    }).pipe(Effect.scoped, Effect.timeout(DIGEST_TIMEOUT));
    const ran = yield* guarded("digest", modelSelection.instanceId, call);
    // The provider is paused after failures: the digest stays pending and the sweep makes it once
    // the pause ends, so a card never shows unknown for a pause.
    if (ran.outcome === "skipped") return;
    const first = ran.outcome === "ok" ? ran.value.parsed : null;
    if (ran.outcome !== "ok" || first === null) {
      yield* infos.finishDigest({ runId, status: "failed" });
      return;
    }
    // Only a digest that parsed is judged: two judge runs, and when they find terms a cold reader
    // cannot follow, the digest is made once more with those named, then judged again. A gate that
    // cannot answer leaves the card as digested, so the failure is logged and costs the card nothing.
    const judgeCard = (parsed: typeof first) =>
      digestCardText({
        project: session.project,
        seenMinutesBefore: session.seenMinutesBefore,
        context: parsed.context,
        title: parsed.title,
        parts: parsed.parts,
      });
    const judgeOnce = (card: string, known: ReadonlyArray<string>) =>
      ask(digestJudgePrompt(card, known), "t3-zen-judge-").pipe(
        Effect.map((judged) => parseJudgeTerms(judged.transcription)),
      );
    const judgeTwice = (card: string) =>
      Effect.all([judgeOnce(card, known), judgeOnce(card, known)], { concurrency: 2 }).pipe(
        Effect.map(([a, b]) => [...new Set([...(a ?? []), ...(b ?? [])])]),
        Effect.scoped,
      );
    const known = yield* knownNames.names;
    const gated = yield* Effect.gen(function* () {
      const flagged = yield* judgeTwice(judgeCard(first));
      if (flagged.length === 0) return { answer: first, missing: flagged, regenerated: false };
      const again = yield* ask(`${input.prompt}\n${cardReviewNote(flagged)}`, "t3-zen-digest-");
      const second = parseDigest(again.transcription, input);
      if (second === null) return { answer: first, missing: flagged, regenerated: true };
      return {
        answer: second,
        missing: yield* judgeTwice(judgeCard(second)),
        regenerated: true,
      };
    }).pipe(
      Effect.scoped,
      Effect.timeout(DIGEST_GATE_TIMEOUT),
      Effect.catchCause((cause) =>
        Effect.logWarning("zen digest gate failed", { runId, cause }).pipe(
          Effect.as({ answer: first, missing: [] as Array<string>, regenerated: false }),
        ),
      ),
    );
    const answer = gated.answer;
    yield* Effect.logInfo("zen digest gate", {
      runId,
      regenerated: gated.regenerated,
      missing: gated.missing,
    });
    const closing =
      decision === null || !answersDecision || lastTyped === undefined
        ? null
        : matchDecisionOption({
            reply: lastTyped.text,
            options: decision.options,
            said: answer.decided?.option ?? null,
          });
    const decided =
      decision === null || !answersDecision
        ? null
        : closing === null && answer.decided === null
          ? null
          : { item: decision.itemId, option: closing };
    const kept = yield* infos.finishDigest({
      runId,
      status: "ready",
      model: ran.value.model,
      digest: {
        asks: input.asks,
        startedByHim,
        ...(followUp === undefined
          ? {}
          : {
              // The card the follow-up came from, kept for the card to show above the answer.
              followUpOf: {
                runId: followUp.runId,
                ...(carried?.title === undefined ? {} : { title: carried.title }),
                headlines: carried?.headlines ?? [],
              },
            }),
        ...(answer.title === null ? {} : { title: answer.title }),
        ...(answer.context === null ? {} : { context: answer.context }),
        ...(gated.missing.length === 0
          ? {}
          : {
              contextMissing: gated.missing
                .slice(0, ZEN_DIGEST_MAX_MISSING)
                .map((term) => term.slice(0, ZEN_DIGEST_MISSING_TERM_LIMIT)),
            }),
        parts: answer.parts,
        blocks: focusBlocks(answer.parts, input.blocks),
        ...(decided === null ? {} : { decided }),
      },
    });
    // His reply answered the open decision: it closes with that option, so no card asks it again.
    if (kept && decision !== null && closing !== null) {
      yield* infos.answer(InfoItemId.make(decision.itemId), closing).pipe(
        Effect.catchTags({
          InfoItemRefusedError: (error) =>
            Effect.logInfo("zen digest decision already closed", { reason: error.reason }),
        }),
      );
    }
  });

  /**
   * Makes the run's digest beside the event stream: it takes up to a minute, and the stream
   * handles events one after another. One digest per run is in flight at a time.
   */
  const startDigest = Effect.fn("InfoReactor.startDigest")(function* (
    threadId: ThreadId,
    runId: RunId,
    endedAt: string,
    resume: boolean,
  ) {
    if (inflight.has(runId)) return;
    inflight.add(runId);
    const fiber = yield* digestRun(threadId, runId, endedAt, resume).pipe(
      digestGate.withPermits(1),
      Effect.catchCause((cause) =>
        Effect.logWarning("zen digest failed", { threadId, runId, cause }),
      ),
      Effect.ensuring(Effect.sync(() => inflight.delete(runId))),
      Effect.forkIn(scope),
    );
    digests.add(fiber);
    fiber.addObserver(() => digests.delete(fiber));
  });

  /**
   * Digests whose run is no longer the thread's latest are failed; the others are made again.
   * Nothing resumes them otherwise: a restart ends their call, a provider pause skips it.
   */
  const resumePendingDigests = Effect.fnUntraced(function* () {
    for (const pending of yield* infos.pendingDigests()) {
      const runId = pending.runId as RunId;
      if (inflight.has(runId)) continue;
      const shell = yield* projections
        .getThreadShell(pending.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null) continue;
      if (shell.latestRunId !== runId) {
        yield* infos.finishDigest({ runId, status: "failed" });
        continue;
      }
      yield* startDigest(pending.threadId, runId, pending.endedAt, true);
    }
  });

  /**
   * A run that failed or was interrupted has no reply to read, so its card gets a failed digest
   * that says why and no model is called. The failure comes from what the thread recorded.
   */
  const digestFailedRun = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: {
      readonly id: RunId;
      readonly status: string;
      readonly completedAt: DateTime.Utc | null;
      readonly delegatedTaskId?: unknown;
      readonly outputSchema?: unknown;
    },
  ) {
    if (!firstCompletion(run.id)) return;
    if (run.delegatedTaskId !== undefined || run.outputSchema !== undefined) return;
    const { thread } = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"], {
      messageRoles: ["assistant"],
      messageRunIds: [run.id],
      turnItemRunId: run.id,
    });
    if (thread.archivedAt !== null || thread.deletedAt !== null) return;
    if (!isListedThreadLineage(thread.lineage) || thread.lineage.parentThreadId !== null) return;
    const shell = yield* projections.getThreadShell(threadId);
    const failure: ZenDigestRunFailure =
      run.status === "interrupted"
        ? { kind: "interrupted" }
        : shell?.lastErrorClass === "usage_limit"
          ? {
              kind: "usageLimit",
              ...(shell.usageLimitResetAt == null ? {} : { resetsAt: shell.usageLimitResetAt }),
            }
          : {
              kind: "providerError",
              ...(shell?.lastError == null || shell.lastError === ""
                ? {}
                : { message: shell.lastError.slice(0, ZEN_DIGEST_RUN_FAILURE_MESSAGE_LIMIT) }),
            };
    const endedAt = DateTime.formatIso(run.completedAt ?? (yield* DateTime.now));
    yield* infos.failRunDigest({ threadId, runId: run.id, endedAt, failure });
    yield* Effect.logInfo("zen digest of a failed run", { runId: run.id, failure: failure.kind });
  });

  const handle: InfoReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "thread.archived" || event.type === "thread.deleted") {
        return yield* infos.endThread(
          event.threadId,
          event.type === "thread.archived" ? "archived" : "deleted",
        );
      }
      if (event.type === "thread.unarchived") return yield* infos.restoreThread(event.threadId);
      if (event.type !== "run.updated") return;
      const run = event.payload;
      if (run.status === "failed" || run.status === "interrupted") {
        return yield* digestFailedRun(event.threadId, run);
      }
      if (run.status !== "completed") return;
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
        (yield* infos.claimCheck(run.id))
      ) {
        yield* guardedCheck(run.id, reply);
      }
      // Only what can reach his queue is digested: a thread he has settled or snoozed, or a turn
      // whose text holds nothing for him, costs no call.
      const now = yield* DateTime.now;
      const snoozed =
        thread.snoozedUntil != null &&
        DateTime.toEpochMillis(thread.snoozedUntil) > DateTime.toEpochMillis(now);
      // The run's own end orders digests: a slow older one never replaces a newer run's.
      const endedAt = DateTime.formatIso(run.completedAt ?? now);
      const skipReason =
        thread.settledOverride === "settled"
          ? "the thread is settled"
          : snoozed
            ? "the thread is snoozed"
            : digestWorthy(reply)
              ? null
              : "a short one-line reply";
      if (skipReason === null) {
        yield* startDigest(event.threadId, run.id, endedAt, false);
      } else {
        // Stored, so its card reads "no summary coming" and never waits on one.
        yield* infos.skipDigest({ threadId: event.threadId, runId: run.id, endedAt });
        yield* Effect.logInfo("zen digest skipped", { runId: run.id, reason: skipReason });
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
    for (const [threadId, due] of byThread) {
      const state = alertStates.get(threadId) ?? initialCheckState;
      if (!checkMayRun(state, at)) continue;
      const claim = infos.claimOverdue({
        slots: due.slots.map((slot) => slot.itemId),
        owed: due.owed.map(({ itemId, waitUntil }) => ({ itemId, waitUntil })),
      });
      const shell = yield* projections
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => null));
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
      const failure = yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:info-overdue:${threadId}:${stamp}`),
          threadId,
          messageId: MessageId.make(`${OVERDUE_MESSAGE_PREFIX}${threadId}:${stamp}`),
          text: `[T3 Code, not the user] Past their time:\n${lines.join("\n")}`,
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
      if (item.key !== undefined && !spentKeys.has(item.key)) yield* infos.endKey(item.key);
    }
  });

  const sweep = Effect.fn("InfoReactor.sweep")(function* () {
    yield* infos.endPastPhoneSteps();
    yield* alertOverdue();
    yield* syncLimits(yield* registry.getProviders);
    yield* resumePendingDigests();
  });

  const start: InfoReactor["Service"]["start"] = Effect.fn("InfoReactor.start")(function* () {
    const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        (event.type === "run.updated" &&
          (event.payload.status === "completed" ||
            event.payload.status === "failed" ||
            event.payload.status === "interrupted")) ||
        event.type === "thread.archived" ||
        event.type === "thread.unarchived" ||
        event.type === "thread.deleted"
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

  const digestsIdle = Effect.suspend(() => Fiber.awaitAll([...digests]));

  return { start, handle, digestsIdle, sweep } satisfies InfoReactor["Service"];
});

export const layer = Layer.effect(InfoReactor, make);
