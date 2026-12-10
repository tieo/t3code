import {
  CommandId,
  MessageId,
  type ModelChainEntry,
  type ModelSelection,
  type OrchestrationV2Command,
  type ProjectId,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
} from "@t3tools/contracts";
import { chainEntryNamesModel, chainEntryServedBy } from "@t3tools/shared/modelChain";
import {
  pickBySeatRoom,
  type SeatModelRoom,
  seatModelRoom,
  usageWindowMeters,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

const seatReady = (provider: ServerProvider) =>
  provider.enabled &&
  (provider.status === "ready" || provider.status === "warning") &&
  provider.availability !== "unavailable";

const FULL: SeatModelRoom = { _tag: "full" };

export interface LimitedThreadRule {
  /** `moveLimitedThreads`: the server may move a thread to another seat of its group. */
  readonly move: boolean;
  /** A reset this close stays on its own seat; 0 never waits. */
  readonly waitForResetMs: number;
  /** `modelChain` while `continueLimitedThreadsDownModelChain` is on, else empty. */
  readonly chain?: ReadonlyArray<ModelChainEntry>;
  /** Whether a seat may run threads of a project; a project can turn seats off. */
  readonly enabledInProject?: (projectId: ProjectId | undefined, instanceId: string) => boolean;
}

/**
 * What `provider` can give `model` for this thread. A window that also meters a model the
 * thread is limited on there counts as full: its reading may predate the limit. A limited model
 * no window names may be metered by any of them.
 */
function roomBesideLimits(
  provider: ServerProvider,
  model: string,
  context: ProjectionStore.ProjectionSeatMoveContext,
  nowMs: number,
): SeatModelRoom {
  const limitedModels = context.limitedInstances.flatMap((entry) =>
    entry.instanceId === provider.instanceId && Date.parse(entry.resetAt) > nowMs
      ? [entry.model]
      : [],
  );
  if (provider.instanceId === context.failedInstanceId) limitedModels.push(context.failedModel);
  const windows = provider.usageLimits?.windows ?? [];
  const shared = limitedModels.some((limitedModel) => {
    if (limitedModel === undefined) return true;
    const metering = windows.filter((window) => usageWindowMeters(window, limitedModel));
    return metering.length === 0 || metering.some((window) => usageWindowMeters(window, model));
  });
  return shared ? FULL : seatModelRoom(provider, model, nowMs);
}

interface SeatCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly selection: ModelSelection;
  readonly room: SeatModelRoom;
}

/**
 * Seats of the thread's group that serve `entry` (its pinned seat, or any seat of its driver in its
 * group, a seat added later included) and list its model, with their room.
 */
function entryCandidates(
  entry: ModelChainEntry,
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  seatGroups: ReadonlyMap<string, string>,
  inGroup: (instanceId: string) => boolean,
  enabledInProject: LimitedThreadRule["enabledInProject"],
): ReadonlyArray<SeatCandidate> {
  return providers.flatMap((provider) => {
    if (
      !inGroup(provider.instanceId) ||
      !chainEntryServedBy(entry, provider, seatGroups.get(provider.instanceId)) ||
      !seatReady(provider) ||
      !(enabledInProject?.(context.projectId, provider.instanceId) ?? true)
    )
      return [];
    const model = provider.models.find(
      (candidate) => candidate.slug === entry.model || candidate.aliases?.includes(entry.model),
    );
    if (model === undefined) return [];
    return [
      {
        instanceId: provider.instanceId,
        selection: {
          instanceId: provider.instanceId,
          model: model.slug,
          ...(entry.options === undefined ? {} : { options: entry.options }),
        },
        room: roomBesideLimits(provider, model.slug, context, nowMs),
      },
    ];
  });
}

/**
 * Where a limited thread goes: with seat moves on, its own model on another seat, then each chain
 * entry after its model (from the top when the chain lacks it), picked by known room first,
 * unknown after, full never. Seats of another group (personal, work), or with a group where the
 * failed seat has none, never take it.
 */
function limitedThreadTarget(
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  seatGroups: ReadonlyMap<string, string>,
  rule: LimitedThreadRule,
  chain: ReadonlyArray<ModelChainEntry>,
): { readonly selection: ModelSelection; readonly sameModel: boolean } | null {
  const current = context.currentModelSelection;
  const seat = providers.find((provider) => provider.instanceId === current.instanceId);
  if (seat === undefined) return null;
  const currentModel =
    seat.models.find(
      (model) => model.slug === current.model || model.aliases?.includes(current.model),
    )?.slug ?? current.model;
  const group = seatGroups.get(context.failedInstanceId);
  const inGroup = (instanceId: string) => seatGroups.get(instanceId) === group;
  const limitedOn = (instanceId: string) =>
    instanceId === context.failedInstanceId ||
    context.limitedInstances.some(
      (entry) => entry.instanceId === instanceId && Date.parse(entry.resetAt) > nowMs,
    );
  const isCurrent = (entry: ModelChainEntry) =>
    (chainEntryNamesModel(entry, seat.driver, currentModel) ||
      chainEntryNamesModel(entry, seat.driver, current.model)) &&
    chainEntryServedBy(entry, seat, seatGroups.get(seat.instanceId));
  const own =
    rule.move && group !== undefined
      ? [
          {
            driver: seat.driver,
            model: current.model,
            ...(current.options === undefined ? {} : { options: current.options }),
            sameModel: true,
          },
        ]
      : [];
  const later = chain
    .slice(chain.findIndex(isCurrent) + 1)
    .filter((entry) => !isCurrent(entry))
    .map((entry) => ({ ...entry, sameModel: false }));
  const pick = pickBySeatRoom([...own, ...later], (entry) =>
    entryCandidates(
      entry,
      context,
      providers,
      nowMs,
      seatGroups,
      inGroup,
      rule.enabledInProject,
    ).filter(
      // The model it hit its limit on, on that seat, is no move.
      (candidate) =>
        !(
          limitedOn(candidate.instanceId) &&
          (entry.sameModel || candidate.selection.model === currentModel)
        ),
    ),
  );
  if (pick === null) return null;
  return { selection: pick.candidate.selection, sameModel: pick.entry.sameModel };
}

/**
 * Commands for a usage-limited thread, or null while it waits for its reset. A seat the user
 * picked takes it at once unless its readings show it full; otherwise a reset within the wait
 * window keeps it on its seat and a later one moves it by {@link limitedThreadTarget}.
 */
export function seatMoveCommands(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  seatGroups: ReadonlyMap<string, string>,
  rule: LimitedThreadRule,
): ReadonlyArray<OrchestrationV2Command> | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // A reset already passed is the plain resume's job.
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
  const limited = new Set(
    context.limitedInstances
      .filter((entry) => Date.parse(entry.resetAt) > nowMs)
      .map((entry) => entry.instanceId),
  );
  limited.add(context.failedInstanceId);
  const current = context.currentModelSelection;
  const currentSeat = providers.find((provider) => provider.instanceId === current.instanceId);
  if (current.instanceId !== context.failedInstanceId) {
    // The thread already left the failed seat (the user, or an earlier sweep whose continue
    // did not land): continue there once it can take the thread, never move it again.
    if (
      currentSeat === undefined ||
      !seatReady(currentSeat) ||
      limited.has(currentSeat.instanceId) ||
      seatModelRoom(currentSeat, current.model, nowMs)._tag === "full"
    )
      return null;
    return [continueCommand(thread.id, thread.latestRunId)];
  }
  // The thread changed model on the failed seat: continue once that model can run there.
  const modelChanged = context.failedModel !== undefined && current.model !== context.failedModel;
  if (
    modelChanged &&
    currentSeat !== undefined &&
    seatReady(currentSeat) &&
    roomBesideLimits(currentSeat, current.model, context, nowMs)._tag !== "full"
  )
    return [continueCommand(thread.id, thread.latestRunId)];
  if (resetMs - nowMs <= rule.waitForResetMs) return null;
  // A model the user picked is never swapped for another model of the chain; one the chain
  // picked walks on.
  const chain = modelChanged && context.movedByServer !== true ? [] : (rule.chain ?? []);
  const target = limitedThreadTarget(context, providers, nowMs, seatGroups, rule, chain);
  if (target === null) return null;
  return [
    {
      type: "provider.switch",
      commandId: CommandId.make(
        target.sameModel
          ? `${ProjectionStore.SEAT_MOVE_COMMAND_PREFIX}${thread.id}:${thread.latestRunId}:${target.selection.instanceId}`
          : `${ProjectionStore.LIMIT_CHAIN_COMMAND_PREFIX}${thread.id}:${thread.latestRunId}:${target.selection.instanceId}:${target.selection.model}`,
      ),
      threadId: thread.id,
      modelSelection: target.selection,
      expectedModelSelection: current,
    },
    continueCommand(thread.id, thread.latestRunId),
  ];
}

/** Epoch ms of the next reset of a spent window on a seat of a chain model's driver. */
function earliestChainSeatReset(
  chain: ReadonlyArray<ModelChainEntry>,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
): number | null {
  const drivers = new Set(chain.map((entry) => entry.driver));
  let earliest: number | null = null;
  for (const provider of providers) {
    if (!drivers.has(provider.driver)) continue;
    for (const window of provider.usageLimits?.windows ?? []) {
      const resetMs = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
      if (window.usedPercent < 100 || !(resetMs > nowMs)) continue;
      earliest = earliest === null ? resetMs : Math.min(earliest, resetMs);
    }
  }
  return earliest;
}

function continueCommand(
  threadId: ProjectionStore.ProjectionLimitRecoveryCandidate["id"],
  runId: NonNullable<ProjectionStore.ProjectionLimitRecoveryCandidate["latestRunId"]>,
): OrchestrationV2Command {
  const identity = `${threadId}:${runId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`seat-move-resume:${identity}`),
    messageId: MessageId.make(`seat-move-resume:${identity}`),
    threadId,
    // The Resume button's continuation: the usage-limit one only fires on the same seat after
    // an armed reset, and this one is refused once the failed run is no longer the latest.
    manualContinuationOfRunId: runId,
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  // New usage readings can open a seat for a thread that waits on its reset, the user's pick included.
  yield* forkParked(Stream.runForEach(providerRegistry.streamChanges, () => due.invalidate));
  /** True once the thread was handed to another seat; false leaves it to the reset path. */
  const moveSeat = Effect.fn("UsageLimitRecoveryWorker.moveSeat")(
    function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
      now: DateTime.Utc,
      providers: ReadonlyArray<ServerProvider>,
      seatGroups: ReadonlyMap<string, string>,
      rule: LimitedThreadRule,
    ) {
      if (thread.latestRunId === null) return false;
      const context = yield* projections.getSeatMoveContext({
        threadId: thread.id,
        runId: thread.latestRunId,
        now,
      });
      if (context === null) return false;
      const commands = seatMoveCommands(
        thread,
        context,
        providers,
        DateTime.toEpochMillis(now),
        seatGroups,
        rule,
      );
      if (commands === null) return false;
      for (const command of commands) yield* threads.dispatch(command);
      return true;
    },
    (effect, thread) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.seat-move-failed", {
            threadId: thread.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    // Walking the chain moves running work across models and providers, so it is its own setting.
    const chain = preferences.continueLimitedThreadsDownModelChain ? preferences.modelChain : [];
    // A chain of one model has nowhere else to go.
    const walksChain = chain.length > 1;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      move: preferences.moveLimitedThreads || walksChain,
    });
    let acted = false;
    const rule = {
      move: preferences.moveLimitedThreads,
      waitForResetMs: preferences.limitWaitForResetMinutes * 60_000,
      chain,
      // A seat the registry runs without a settings entry is on unless its project turns it off.
      enabledInProject: (projectId, instanceId) =>
        Object.hasOwn(preferences.providerInstances, instanceId) ||
        (projectId !== undefined &&
          preferences.projectSettingsOverrides[projectId]?.providerInstances?.[
            ProviderInstanceId.make(instanceId)
          ]?.enabled !== undefined)
          ? resolveProjectProviderInstanceEnabled(
              preferences,
              projectId ?? null,
              ProviderInstanceId.make(instanceId),
            )
          : true,
    } satisfies LimitedThreadRule;
    // With seat moves off and no chain to walk only a seat the user picked can take a thread.
    const readsSeats = (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) =>
      rule.move || walksChain || thread.seatChanged === true;
    const providers = candidates.some(readsSeats) ? yield* providerRegistry.getProviders : [];
    const seatGroups = new Map(
      rule.move || walksChain
        ? Object.entries(preferences.providerInstances).flatMap(([instanceId, instance]) =>
            instance.seatGroup === undefined ? [] : [[instanceId, instance.seatGroup] as const],
          )
        : [],
    );
    for (const thread of candidates) {
      if (readsSeats(thread) && (yield* moveSeat(thread, now, providers, seatGroups, rule))) {
        acted = true;
        continue;
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    // A thread waiting on a chain wakes when the first seat of the chain resets.
    const seatResetAt =
      providers.length > 0 ? earliestChainSeatReset(chain, providers, nowMs) : null;
    yield* due.record(readVersion, Math.min(wakeAt ?? Infinity, seatResetAt ?? Infinity), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
