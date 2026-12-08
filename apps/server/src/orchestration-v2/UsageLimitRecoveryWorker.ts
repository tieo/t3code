import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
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

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

function shortestWindowFirst(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow) {
  const aMins = a.windowDurationMins ?? Number.POSITIVE_INFINITY;
  const bMins = b.windowDurationMins ?? Number.POSITIVE_INFINITY;
  if (aMins !== bMins) return aMins - bMins;
  return WINDOW_KIND_ORDER[a.kind] - WINDOW_KIND_ORDER[b.kind];
}

/**
 * Whether `window` may meter `model`. Empty modelIds name no model the provider can tell
 * apart, such as an aggregate of per-model spend, so they may meter any of them.
 */
function windowMeters(window: ServerProviderUsageWindow, model: string): boolean {
  return (
    (window.modelIds === undefined ||
      window.modelIds.length === 0 ||
      window.modelIds.includes(model)) &&
    (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? ""))
  );
}

/**
 * Percent left in the shortest window that applies to `model`, or null when the readings
 * show no room or cannot tell: missing, unavailable, without windows, or any window full.
 */
function seatRoom(provider: ServerProvider, model: string): number | null {
  const limits = provider.usageLimits;
  if (
    limits === undefined ||
    limits.unavailable !== undefined ||
    limits.needsUsageAccess === true ||
    limits.zeroSpendCap === true
  )
    return null;
  const windows = limits.windows.filter((window) => windowMeters(window, model));
  if (windows.length === 0 || windows.some((window) => window.usedPercent >= 100)) return null;
  const shortest = windows.toSorted(shortestWindowFirst)[0]!;
  return 100 - shortest.usedPercent;
}

function seatModel(provider: ServerProvider, selection: ModelSelection): ModelSelection | null {
  const same = provider.models.find(
    (model) => model.slug === selection.model || model.aliases?.includes(selection.model),
  );
  if (same !== undefined)
    return {
      instanceId: provider.instanceId,
      model: same.slug,
      ...(selection.options === undefined ? {} : { options: selection.options }),
    };
  const fallback = provider.models.find((model) => model.isDefault) ?? provider.models[0];
  return fallback === undefined ? null : { instanceId: provider.instanceId, model: fallback.slug };
}

/**
 * A seat the user picked for a limited thread takes it unless its readings show it full;
 * a seat that reports no readings cannot say, and the user chose it.
 */
function pickedSeatOpen(provider: ServerProvider, model: string): boolean {
  const limits = provider.usageLimits;
  if (limits === undefined) return true;
  if (limits.zeroSpendCap === true) return false;
  return !limits.windows.some(
    (window) =>
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      window.usedPercent >= 100,
  );
}

const seatReady = (provider: ServerProvider) =>
  provider.enabled &&
  (provider.status === "ready" || provider.status === "warning") &&
  provider.availability !== "unavailable";

export interface LimitedThreadRule {
  /** `moveLimitedThreads`: the server may move a thread to another seat of its group. */
  readonly move: boolean;
  /** A reset this close stays on its own seat; 0 never waits. */
  readonly waitForResetMs: number;
  /** The fallback model a limited thread may continue on (`fallbackLimitedThreads`), else none. */
  readonly fallback?: ModelSelection | null;
}

/**
 * Percent left for `model` on `provider`, or null. A window that also meters a model the thread
 * is limited on there counts as full: its reading may predate the limit. A limited model no
 * window names may be metered by any of them.
 */
function roomBesideLimits(
  provider: ServerProvider,
  model: string,
  context: ProjectionStore.ProjectionSeatMoveContext,
  nowMs: number,
): number | null {
  const room = seatRoom(provider, model);
  if (room === null) return null;
  const limitedModels = context.limitedInstances.flatMap((entry) =>
    entry.instanceId === provider.instanceId && Date.parse(entry.resetAt) > nowMs
      ? [entry.model]
      : [],
  );
  if (provider.instanceId === context.failedInstanceId) limitedModels.push(context.failedModel);
  const windows = provider.usageLimits?.windows ?? [];
  const shared = limitedModels.some((limitedModel) => {
    if (limitedModel === undefined) return true;
    const metering = windows.filter((window) => windowMeters(window, limitedModel));
    return metering.length === 0 || metering.some((window) => windowMeters(window, model));
  });
  return shared ? null : room;
}

/** The fallback model on `provider` with the room it reports there, or null. */
function fallbackOnSeat(
  provider: ServerProvider,
  fallback: ModelSelection,
  context: ProjectionStore.ProjectionSeatMoveContext,
  nowMs: number,
): { readonly selection: ModelSelection; readonly room: number } | null {
  if (!seatReady(provider)) return null;
  const model = provider.models.find(
    (entry) => entry.slug === fallback.model || entry.aliases?.includes(fallback.model),
  );
  if (model === undefined) return null;
  const room = roomBesideLimits(provider, model.slug, context, nowMs);
  return room === null
    ? null
    : { selection: { ...fallback, instanceId: provider.instanceId, model: model.slug }, room };
}

/**
 * The fallback model on its own seat while that seat is in the thread's group and reports room
 * for it, else on the seat of the same driver and of the thread's group with the most room.
 */
function fallbackTarget(
  fallback: ModelSelection,
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  seatGroups: ReadonlyMap<string, string>,
): ModelSelection | null {
  const own = providers.find((entry) => entry.instanceId === fallback.instanceId);
  if (own === undefined) return null;
  const group = seatGroups.get(context.failedInstanceId);
  // Accounts of different groups (personal, work) never take each other's threads.
  if (seatGroups.get(own.instanceId) === group) {
    const onOwn = fallbackOnSeat(own, fallback, context, nowMs);
    if (onOwn !== null) return onOwn.selection;
  }
  if (group === undefined) return null;
  const pick = providers
    .flatMap((provider) => {
      if (
        provider.instanceId === own.instanceId ||
        provider.driver !== own.driver ||
        seatGroups.get(provider.instanceId) !== group
      )
        return [];
      const target = fallbackOnSeat(provider, fallback, context, nowMs);
      return target === null ? [] : [target];
    })
    .toSorted(
      (a, b) => b.room - a.room || a.selection.instanceId.localeCompare(b.selection.instanceId),
    )[0];
  return pick?.selection ?? null;
}

/**
 * Commands for a usage-limited thread, or null while it waits for its reset. A seat the user
 * picked takes it at once; otherwise a reset within the wait window keeps it on its seat and
 * a later one moves it, with seat moves on, to a seat of its driver and group with room, or
 * failing that, with a fallback in the rule, to the fallback model on a seat with room for it.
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
  if (current.instanceId !== context.failedInstanceId) {
    // The thread already left the failed seat (the user, or an earlier sweep whose continue
    // did not land): continue there once it can take the thread, never move it again.
    const seat = providers.find((provider) => provider.instanceId === current.instanceId);
    if (
      seat === undefined ||
      !seatReady(seat) ||
      limited.has(seat.instanceId) ||
      !pickedSeatOpen(seat, current.model)
    )
      return null;
    return [continueCommand(thread.id, thread.latestRunId)];
  }
  // The thread changed model on the failed seat (the user, or a fallback whose continue did
  // not land): continue once that model has room of its own there.
  const modelChanged = context.failedModel !== undefined && current.model !== context.failedModel;
  if (modelChanged) {
    const seat = providers.find((provider) => provider.instanceId === current.instanceId);
    if (
      seat !== undefined &&
      seatReady(seat) &&
      roomBesideLimits(seat, current.model, context, nowMs) !== null
    )
      return [continueCommand(thread.id, thread.latestRunId)];
  }
  if (resetMs - nowMs <= rule.waitForResetMs) return null;
  // A model the user picked is never swapped for the fallback.
  const fallback = modelChanged ? null : (rule.fallback ?? null);
  const moved = rule.move ? seatMoveTarget(context, providers, seatGroups, limited) : null;
  const target =
    moved ??
    (fallback === null ? null : fallbackTarget(fallback, context, providers, nowMs, seatGroups));
  if (target === null) return null;
  return [
    {
      type: "provider.switch",
      commandId: CommandId.make(
        moved === null
          ? `limit-fallback:${thread.id}:${thread.latestRunId}:${target.instanceId}:${target.model}`
          : `seat-move:${thread.id}:${thread.latestRunId}:${target.instanceId}`,
      ),
      threadId: thread.id,
      modelSelection: target,
      expectedModelSelection: current,
    },
    continueCommand(thread.id, thread.latestRunId),
  ];
}

/** Another seat of the failed seat's driver and group with room for the current model. */
function seatMoveTarget(
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  seatGroups: ReadonlyMap<string, string>,
  limited: ReadonlySet<string>,
): ModelSelection | null {
  const current = context.currentModelSelection;
  const source = providers.find((provider) => provider.instanceId === context.failedInstanceId);
  if (source === undefined) return null;
  // Accounts of different groups (personal, work) never take each other's threads.
  const group = seatGroups.get(context.failedInstanceId);
  if (group === undefined) return null;
  const targets = providers.flatMap((provider) => {
    if (
      provider.driver !== source.driver ||
      seatGroups.get(provider.instanceId) !== group ||
      !seatReady(provider) ||
      limited.has(provider.instanceId)
    )
      return [];
    const selection = seatModel(provider, current);
    if (selection === null) return [];
    const room = seatRoom(provider, selection.model);
    return room === null ? [] : [{ selection, room }];
  });
  const pick = targets.toSorted(
    (a, b) => b.room - a.room || a.selection.instanceId.localeCompare(b.selection.instanceId),
  )[0];
  return pick?.selection ?? null;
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
    const fallback = preferences.fallbackLimitedThreads ? preferences.fallbackModelSelection : null;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      move: preferences.moveLimitedThreads || fallback !== null,
    });
    let acted = false;
    const rule = {
      move: preferences.moveLimitedThreads,
      waitForResetMs: preferences.limitWaitForResetMinutes * 60_000,
      fallback,
    } satisfies LimitedThreadRule;
    // With seat moves and the fallback off only a seat the user picked can take a thread.
    const readsSeats = (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) =>
      rule.move || fallback !== null || thread.seatChanged === true;
    const providers = candidates.some(readsSeats) ? yield* providerRegistry.getProviders : [];
    const seatGroups = new Map(
      rule.move || fallback !== null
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
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
