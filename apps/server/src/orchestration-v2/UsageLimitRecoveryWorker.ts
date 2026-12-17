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
  type ServerProviderModel,
} from "@t3tools/contracts";
import { chainEntryNamesModel, chainEntryServedBy } from "@t3tools/shared/modelChain";
import {
  modelUsageState,
  pickBySeatRoom,
  type SeatModelRoom,
  seatModelRoom,
  seatModelsMayShareQuota,
  seatRunsRuntimeMode,
  seatWindowMeters,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Notices from "../agenda/Notices.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { HubPoolReadings } from "../usage/UsageLimitSources.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand, MAX_OVERDUE_ARM_MS } from "./usageLimitRecovery.ts";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import {
  type DelegateLimitPlan,
  delegateLimitHold,
  delegateRefusedRetryAt,
  delegateLimitNotice,
  limitedWindowLabel,
} from "./DelegatedLimitWait.ts";

/** Info item key prefix of a delegate that holds on its usage limit until the user resumes it. */
const DELEGATE_HOLD_INFO_KEY = "delegate-limit:";
/** Info item key prefix of a thread that no live seat of its group and the chain can take. */
const SEAT_FAILURE_INFO_KEY = "seat-failure:";
const seatFailureInfoKey = (threadId: string) =>
  `${SEAT_FAILURE_INFO_KEY}${threadId.replace(/[^A-Za-z0-9:._/@-]/gu, "-").slice(-60)}`;
/** An info item key takes few characters and at most 80; a thread id ends in its unique part. */
const holdInfoKey = (threadId: string) =>
  `${DELEGATE_HOLD_INFO_KEY}${threadId.replace(/[^A-Za-z0-9:._/@-]/gu, "-").slice(-60)}`;

const seatReady = (provider: ServerProvider) =>
  provider.enabled &&
  provider.installed !== false &&
  provider.auth?.status !== "unauthenticated" &&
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
  /** After the configured order is exhausted, consider the group's other ready models. */
  readonly tryOtherSeats?: boolean;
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
    const metering = windows.filter((window) => seatWindowMeters(provider, window, limitedModel));
    // With no readings at all the model families still tell the quotas apart where a provider
    // keeps them apart; readings that name other models cannot say what the limited one shares.
    if (metering.length === 0)
      return windows.length > 0 || seatModelsMayShareQuota(provider, limitedModel, model);
    return metering.some((window) => seatWindowMeters(provider, window, model));
  });
  return shared ? FULL : seatModelRoom(provider, model, nowMs);
}

interface SeatCandidate {
  readonly provider: ServerProvider;
  readonly instanceId: ProviderInstanceId;
  readonly selection: ModelSelection;
  readonly room: SeatModelRoom;
}

function canRecoverOnSeat(
  provider: ServerProvider,
  context: ProjectionStore.ProjectionSeatMoveContext,
  inGroup: (instanceId: string) => boolean,
  enabledInProject: LimitedThreadRule["enabledInProject"],
): boolean {
  return (
    inGroup(provider.instanceId) &&
    seatReady(provider) &&
    // A seat that lacks the thread's mode would clamp it to approval-required and stall it.
    seatRunsRuntimeMode(provider, context.runtimeMode) &&
    (enabledInProject?.(context.projectId, provider.instanceId) ?? true)
  );
}

const recoveryModelAvailable = (provider: ServerProvider, model: ServerProviderModel) =>
  !provider.subProviders?.some(
    (backend) => backend.name === model.subProvider && backend.unavailableReason !== undefined,
  );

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
      !chainEntryServedBy(entry, provider, seatGroups.get(provider.instanceId)) ||
      !canRecoverOnSeat(provider, context, inGroup, enabledInProject)
    )
      return [];
    const model = provider.models.find(
      (candidate) =>
        (candidate.slug === entry.model || candidate.aliases?.includes(entry.model)) &&
        recoveryModelAvailable(provider, candidate),
    );
    if (model === undefined) return [];
    return [
      {
        provider,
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
 * Where a limited thread goes: with seat moves on, its own model on another seat, then every other
 * chain entry from the top, above its model too, picked by known room first, unknown after, full
 * never. Seats of another group (personal, work), or with a group where the failed seat has none,
 * never take it.
 */
/** A seat that can never serve the thread (removed, signed out, unpaid) and the group a move stays in. */
interface DeadSeats {
  readonly instanceIds: ReadonlySet<string>;
  readonly group: string | undefined;
}

function limitedThreadTarget(
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  seatGroups: ReadonlyMap<string, string>,
  rule: LimitedThreadRule,
  chain: ReadonlyArray<ModelChainEntry>,
  dead?: DeadSeats,
) {
  return limitedThreadPlan(context, providers, nowMs, seatGroups, rule, chain, dead).target;
}

/** The seat a limited thread moves to now, and every seat it may take that was weighed for it. */
function limitedThreadPlan(
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  seatGroups: ReadonlyMap<string, string>,
  rule: LimitedThreadRule,
  chain: ReadonlyArray<ModelChainEntry>,
  dead?: DeadSeats,
): {
  readonly target: { readonly selection: ModelSelection; readonly sameModel: boolean } | null;
  readonly weighed: ReadonlyArray<SeatCandidate>;
} {
  const weighed: Array<SeatCandidate> = [];
  const current = context.currentModelSelection;
  const seat = providers.find((provider) => provider.instanceId === current.instanceId);
  // A removed seat is no longer listed; its driver then comes from the chain entry naming its model.
  if (seat === undefined && dead === undefined) return { target: null, weighed };
  const currentModel =
    seat?.models.find(
      (model) => model.slug === current.model || model.aliases?.includes(current.model),
    )?.slug ?? current.model;
  const driver =
    seat?.driver ??
    chain.find((entry) => entry.model === current.model)?.driver ??
    // A removed seat lists no models: another seat the thread ran on names its model's driver.
    providers.find(
      (provider) =>
        context.threadInstances?.includes(provider.instanceId) === true &&
        provider.models.some(
          (model) => model.slug === current.model || model.aliases?.includes(current.model),
        ),
    )?.driver;
  const group = dead === undefined ? seatGroups.get(context.failedInstanceId) : dead.group;
  // A seat without a group has no other seat: the thread may only change model on it.
  const inGroup = (instanceId: string) =>
    group === undefined
      ? instanceId === context.failedInstanceId
      : seatGroups.get(instanceId) === group;
  const deadOn = (instanceId: ProviderInstanceId) =>
    dead?.instanceIds.has(instanceId) || context.deadInstances?.includes(instanceId);
  const limitedOn = (instanceId: string) =>
    instanceId === context.failedInstanceId ||
    context.limitedInstances.some(
      (entry) => entry.instanceId === instanceId && Date.parse(entry.resetAt) > nowMs,
    );
  const isCurrent = (entry: ModelChainEntry) =>
    driver !== undefined &&
    (chainEntryNamesModel(entry, driver, currentModel) ||
      chainEntryNamesModel(entry, driver, current.model)) &&
    (seat === undefined || chainEntryServedBy(entry, seat, seatGroups.get(seat.instanceId)));
  const own =
    driver !== undefined && (dead !== undefined || (rule.move && group !== undefined))
      ? [
          {
            driver,
            model: current.model,
            ...(current.options === undefined ? {} : { options: current.options }),
            sameModel: true,
          },
        ]
      : [];
  const others = chain
    .filter((entry) => !isCurrent(entry))
    .map((entry) => ({ ...entry, sameModel: false }));
  const pick = pickBySeatRoom([...own, ...others], (entry) =>
    entryCandidates(entry, context, providers, nowMs, seatGroups, inGroup, rule.enabledInProject)
      .filter(
        // The model it hit its limit on, on that seat, is no move; a dead seat serves no model.
        (candidate) =>
          !deadOn(candidate.instanceId) &&
          !(
            limitedOn(candidate.instanceId) &&
            (entry.sameModel || candidate.selection.model === currentModel)
          ),
      )
      .map((candidate) => {
        weighed.push(candidate);
        return candidate;
      }),
  );
  if (pick !== null)
    return {
      target: { selection: pick.candidate.selection, sameModel: pick.entry.sameModel },
      weighed,
    };
  if (!rule.tryOtherSeats) return { target: null, weighed };

  const otherCandidates = providers.flatMap((provider) => {
    const { instanceId } = provider;
    if (deadOn(instanceId) || !canRecoverOnSeat(provider, context, inGroup, rule.enabledInProject))
      return [];
    return provider.models
      .toSorted((left, right) => Number(right.isDefault === true) - Number(left.isDefault === true))
      .filter(
        (model) =>
          recoveryModelAvailable(provider, model) &&
          (!limitedOn(instanceId) || model.slug !== currentModel),
      )
      .map((model) => ({
        provider,
        instanceId,
        selection: { instanceId, model: model.slug },
        room: roomBesideLimits(provider, model.slug, context, nowMs),
      }));
  });
  weighed.push(...otherCandidates);
  const fallback = pickBySeatRoom(otherCandidates, (candidate) => [candidate]);
  return {
    target:
      fallback === null ? null : { selection: fallback.candidate.selection, sameModel: false },
    weighed,
  };
}

/**
 * Epoch ms when `model` on `provider` can take the thread again: the later of the reset of the
 * window its readings show spent and the resets of the thread's own limits on that seat. Null
 * when the readings show it spent without a reset, so the time is not known.
 */
function seatFreesAt(
  provider: ServerProvider,
  model: string,
  context: ProjectionStore.ProjectionSeatMoveContext,
  ownResetMs: number | null,
  nowMs: number,
): number | null {
  const usage = modelUsageState(provider, model, nowMs);
  if (usage.state === "full" && usage.resetsAt === undefined) return null;
  const times = [usage.state === "full" ? Date.parse(usage.resetsAt!) : nowMs];
  for (const limit of context.limitedInstances)
    if (limit.instanceId === provider.instanceId) times.push(Date.parse(limit.resetAt));
  if (provider.instanceId === context.failedInstanceId) {
    if (ownResetMs === null) return null;
    times.push(ownResetMs);
  }
  const at = Math.max(...times);
  return Number.isFinite(at) ? at : null;
}

/** The time and seat a limited thread waits for, set while it continues by itself. */
export interface LimitedThreadContinuation {
  readonly at: string;
  readonly instanceId: ProviderInstanceId;
}

/**
 * Where and when a usage-limited thread no seat can take now continues: the seat of its group
 * or chain that frees first, its own seat included, by the seats' readings and the thread's own
 * limits. Null while a seat can take it now, or when no seat's free time is known.
 */
export function limitedThreadContinuation(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  seatGroups: ReadonlyMap<string, string>,
  rule: LimitedThreadRule,
): LimitedThreadContinuation | null {
  const current = context.currentModelSelection;
  const ownSeat = providers.find((provider) => provider.instanceId === current.instanceId);
  if (ownSeat === undefined || current.instanceId !== context.failedInstanceId) return null;
  // A seat that cannot run never frees for this thread, whatever its readings say.
  const ownWaits = seatReady(ownSeat) && !context.deadInstances?.includes(ownSeat.instanceId);
  const ownResetMs = thread.usageLimitResetAt == null ? null : Date.parse(thread.usageLimitResetAt);
  const manuallyChanged =
    context.failedModel !== undefined &&
    current.model !== context.failedModel &&
    context.movedByServer !== true;
  const plan = limitedThreadPlan(
    context,
    providers,
    nowMs,
    seatGroups,
    manuallyChanged ? { ...rule, tryOtherSeats: false } : rule,
    manuallyChanged ? [] : (rule.chain ?? []),
  );
  if (plan.target !== null) return null;
  const seats = [
    ...(ownWaits ? [{ provider: ownSeat, model: current.model }] : []),
    ...plan.weighed.map((candidate) => ({
      provider: candidate.provider,
      model: candidate.selection.model,
    })),
  ];
  let first: { readonly at: number; readonly instanceId: ProviderInstanceId } | null = null;
  for (const seat of seats) {
    const at = seatFreesAt(seat.provider, seat.model, context, ownResetMs, nowMs);
    if (at !== null && at > nowMs && (first === null || at < first.at))
      first = { at, instanceId: seat.provider.instanceId };
  }
  return first === null
    ? null
    : {
        at: DateTime.formatIso(DateTime.makeUnsafe(first.at)),
        instanceId: first.instanceId,
      };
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
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    // A snooze the user set parks the thread; only the one a limit set itself moves with it.
    (thread.snoozedUntil != null &&
      DateTime.toEpochMillis(thread.snoozedUntil) > nowMs &&
      thread.limitRecovery?.snooze !== true)
  )
    return null;
  // A limit that reports no reset time cannot be waited out, but a move needs none.
  const resetMs = thread.usageLimitResetAt == null ? null : Date.parse(thread.usageLimitResetAt);
  if (resetMs === null) {
    const endedMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
    if (nowMs - endedMs > ProjectionStore.UNKNOWN_RESET_HOLD_MS) return null;
  } else if (!Number.isFinite(resetMs)) {
    return null;
  }
  // With seat moves or the chain on, the thread continues by itself on the first seat that
  // frees, its own included; otherwise a passed reset is the plain resume's job.
  const continuesItself = rule.move || rule.tryOtherSeats === true;
  const resetPassed = resetMs !== null && resetMs <= nowMs;
  if (resetPassed && !continuesItself) return null;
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
      context.deadInstances?.includes(currentSeat.instanceId) ||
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
    !context.deadInstances?.includes(currentSeat.instanceId) &&
    roomBesideLimits(currentSeat, current.model, context, nowMs)._tag !== "full"
  )
    return [continueCommand(thread.id, thread.latestRunId)];
  if (
    resetPassed &&
    currentSeat !== undefined &&
    seatReady(currentSeat) &&
    !context.deadInstances?.includes(currentSeat.instanceId) &&
    seatModelRoom(currentSeat, current.model, nowMs)._tag !== "full"
  )
    return [continueCommand(thread.id, thread.latestRunId)];
  if (!resetPassed && resetMs !== null && resetMs - nowMs <= rule.waitForResetMs) return null;
  // A model the user picked is never swapped for another model of the chain; one the chain
  // picked walks on.
  const manuallyChanged = modelChanged && context.movedByServer !== true;
  const target = limitedThreadTarget(
    context,
    providers,
    nowMs,
    seatGroups,
    manuallyChanged ? { ...rule, tryOtherSeats: false } : rule,
    manuallyChanged ? [] : (rule.chain ?? []),
  );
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

/** What a thread on a dead seat does next: commands that move and continue it, or nowhere to go. */
export type SeatFailurePlan =
  | { readonly type: "continue"; readonly commands: ReadonlyArray<OrchestrationV2Command> }
  | { readonly type: "exhausted" }
  | { readonly type: "unknown-group" };

/**
 * The group a seat failure's move stays in: the failed seat's own, else (a removed seat keeps no
 * entry) the one group the thread's other seats agree on. Never a group the thread was not in.
 */
function removedSeatGroup(
  context: ProjectionStore.ProjectionSeatMoveContext,
  seatGroups: ReadonlyMap<string, string>,
): string | undefined {
  const own = seatGroups.get(context.failedInstanceId);
  if (own !== undefined) return own;
  const groups = new Set(
    (context.threadInstances ?? []).flatMap((instanceId) => {
      const group = seatGroups.get(instanceId);
      return group === undefined ? [] : [group];
    }),
  );
  return groups.size === 1 ? [...groups][0] : undefined;
}

/**
 * Commands for a thread whose latest run failed because its seat is unusable, null while it waits.
 * A dead seat never serves the thread again, so no seat-move setting gates the move: its own model
 * on another seat of its group, then down the chain. With nowhere left the plan is `exhausted`.
 */
export function seatFailureCommands(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  context: ProjectionStore.ProjectionSeatMoveContext,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  seatGroups: ReadonlyMap<string, string>,
  rule: LimitedThreadRule,
): SeatFailurePlan | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "seat_unavailable" ||
    !thread.latestRunId ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const dead = new Set<string>([context.failedInstanceId, ...(context.deadInstances ?? [])]);
  const current = context.currentModelSelection;
  const currentSeat = providers.find((provider) => provider.instanceId === current.instanceId);
  const continues = [continueCommand(thread.id, thread.latestRunId, "seat-failure-resume")];
  if (current.instanceId !== context.failedInstanceId) {
    // The thread already left the failed seat (the user, or an earlier sweep whose continue
    // did not land): continue there once it can take the thread, never move it again.
    if (
      currentSeat === undefined ||
      dead.has(currentSeat.instanceId) ||
      !seatReady(currentSeat) ||
      seatModelRoom(currentSeat, current.model, nowMs)._tag === "full"
    )
      return null;
    return { type: "continue", commands: continues };
  }
  const group =
    currentSeat === undefined
      ? removedSeatGroup(context, seatGroups)
      : seatGroups.get(context.failedInstanceId);
  if (currentSeat === undefined && group === undefined) return { type: "unknown-group" };
  const target = limitedThreadTarget(
    context,
    providers,
    nowMs,
    seatGroups,
    rule,
    rule.chain ?? [],
    { instanceIds: dead, group },
  );
  if (target === null) return { type: "exhausted" };
  return {
    type: "continue",
    commands: [
      {
        type: "provider.switch",
        commandId: CommandId.make(
          `${ProjectionStore.SEAT_FAILURE_COMMAND_PREFIX}${thread.id}:${thread.latestRunId}:${target.selection.instanceId}:${target.selection.model}`,
        ),
        threadId: thread.id,
        modelSelection: target.selection,
        expectedModelSelection: current,
      },
      ...continues,
    ],
  };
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
  prefix = "seat-move-resume",
): OrchestrationV2Command {
  const identity = `${threadId}:${runId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`${prefix}:${identity}`),
    messageId: MessageId.make(`${prefix}:${identity}`),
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
  const infos = yield* Notices.Notices;
  const hubPools = yield* HubPoolReadings;
  // The link in a hold item names this environment; without it the item is left out.
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  // New usage readings can open a seat for a thread that waits on its reset, the user's pick included.
  yield* forkParked(Stream.runForEach(providerRegistry.streamChanges, () => due.invalidate));
  /**
   * Command ids of seat moves the orchestrator refused, by thread. Their ids derive from the failed
   * run and the target, so the next sweep plans the same refused command; a new failure plans anew.
   */
  const refusedPlans = new Map<string, Set<string>>();
  /**
   * Set once the thread continues off the limited seat, with the seat it was moved to when this
   * sweep moved it; null leaves it to the reset path.
   */
  const moveSeat = Effect.fn("UsageLimitRecoveryWorker.moveSeat")(
    function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
      now: DateTime.Utc,
      providers: ReadonlyArray<ServerProvider>,
      seatGroups: ReadonlyMap<string, string>,
      rule: LimitedThreadRule,
    ) {
      if (thread.latestRunId === null) return null;
      const context = yield* projections.getSeatMoveContext({
        threadId: thread.id,
        runId: thread.latestRunId,
        now,
      });
      if (context === null) return null;
      const nowMs = DateTime.toEpochMillis(now);
      const commands = seatMoveCommands(thread, context, providers, nowMs, seatGroups, rule);
      if (commands === null) {
        if (rule.move || rule.tryOtherSeats === true)
          yield* recordContinuation(
            thread,
            limitedThreadContinuation(thread, context, providers, nowMs, seatGroups, rule),
          );
        return null;
      }
      const refused = refusedPlans.get(thread.id);
      if (commands.some((command) => refused?.has(command.commandId))) return null;
      for (const command of commands) {
        const accepted = yield* threads.dispatch(command).pipe(
          Effect.as(true),
          // The orchestrator's guard turned the plan down (the thread started work since, or a
          // receipt holds the refusal): the plan is stale, never an error to retry.
          Effect.catchTags({
            OrchestratorDispatchError: (error) => planRefused(thread, command, error.message),
            OrchestratorCommandPreviouslyRejectedError: (error) =>
              planRefused(thread, command, error.detail),
          }),
        );
        if (!accepted) return null;
      }
      const moved = commands.find((command) => command.type === "provider.switch");
      return { moved: moved?.type === "provider.switch" ? moved.modelSelection : null };
    },
    (effect, thread) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.seat-move-failed", {
            threadId: thread.id,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  /**
   * Moves a thread whose seat is unusable to the next live seat and continues it. Returns true when
   * it acted; a thread with nowhere to go is told to the user once per failed run.
   */
  const exhaustedRuns = new Set<string>();
  const recoverDeadSeat = Effect.fn("UsageLimitRecoveryWorker.recoverDeadSeat")(
    function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
      now: DateTime.Utc,
      providers: ReadonlyArray<ServerProvider>,
      seatGroups: ReadonlyMap<string, string>,
      rule: LimitedThreadRule,
      exhaustedKeys: Set<string>,
    ) {
      if (thread.latestRunId === null) return false;
      const context = yield* projections.getSeatMoveContext({
        threadId: thread.id,
        runId: thread.latestRunId,
        now,
      });
      if (context === null) return false;
      const plan = seatFailureCommands(
        thread,
        context,
        providers,
        DateTime.toEpochMillis(now),
        seatGroups,
        rule,
      );
      if (plan === null) return false;
      if (plan.type !== "continue") {
        const key = seatFailureInfoKey(thread.id);
        exhaustedKeys.add(key);
        const runKey = `${thread.id}:${thread.latestRunId}`;
        if (exhaustedRuns.has(runKey) || Option.isNone(environment)) return false;
        exhaustedRuns.add(runKey);
        const live = (yield* infos.listLive()).items;
        if (live.some((item) => item.key === key)) return false;
        const seat = providers.find((provider) => provider.instanceId === context.failedInstanceId);
        const record = yield* projections.getThreadRecords(thread.id, []);
        yield* infos.tell({
          threadId: thread.id,
          source: "t3",
          input: {
            kind: "failure",
            key,
            text:
              plan.type === "unknown-group"
                ? `Thread "${record.thread.title}" stopped because the removed seat’s group is unknown.`
                : `Thread "${record.thread.title}" stopped: ${seat?.displayName ?? context.failedInstanceId} cannot run it and no other live seat of its group in the model chain can. Fix or add a seat, then send it a message.`,
            url: hostedThreadLink({
              environmentId: yield* environment.value.getEnvironmentId,
              threadId: thread.id,
            }),
          },
        });
        return false;
      }
      const refused = refusedPlans.get(thread.id);
      if (plan.commands.some((command) => refused?.has(command.commandId))) return false;
      for (const command of plan.commands) {
        const accepted = yield* threads.dispatch(command).pipe(
          Effect.as(true),
          Effect.catchTags({
            OrchestratorDispatchError: (error) => planRefused(thread, command, error.message),
            OrchestratorCommandPreviouslyRejectedError: (error) =>
              planRefused(thread, command, error.detail),
          }),
        );
        if (!accepted) return false;
      }
      return true;
    },
    (effect, thread) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.seat-failure-recovery.failed", {
            threadId: thread.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
  );

  /** Seat frees the sweep waits for, by epoch ms, so it wakes at the first. */
  let continuationWakes: Array<number> = [];
  const recordContinuation = Effect.fn("UsageLimitRecoveryWorker.recordContinuation")(
    function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
      plan: LimitedThreadContinuation | null,
    ) {
      if (thread.latestRunId === null) return;
      if (plan !== null) continuationWakes.push(Date.parse(plan.at));
      const current = thread.limitContinuation ?? null;
      const next = plan === null ? null : { runId: thread.latestRunId, ...plan };
      if (
        current?.runId === next?.runId &&
        current?.at === next?.at &&
        current?.instanceId === next?.instanceId
      )
        return;
      if (next === null && current?.runId !== thread.latestRunId) return;
      yield* threads.dispatch({
        type: "thread.limit-continuation.set",
        commandId: CommandId.make(
          `limit-continuation:${thread.id}:${thread.latestRunId}:${next?.at ?? "none"}:${next?.instanceId ?? "none"}`,
        ),
        threadId: thread.id,
        limitContinuation: next,
      });
    },
    (effect, thread) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.continuation-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      ),
  );

  const planRefused = (
    thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
    command: OrchestrationV2Command,
    detail: string,
  ) =>
    Effect.sync(() => {
      const refused = refusedPlans.get(thread.id) ?? new Set<string>();
      refused.add(command.commandId);
      refusedPlans.set(thread.id, refused);
    }).pipe(
      Effect.andThen(
        Effect.logInfo("orchestration-v2.limit-recovery.plan-refused", {
          threadId: thread.id,
          commandId: command.commandId,
          detail,
        }),
      ),
      Effect.as(false),
    );

  /** Tells a delegate's parent which limit stopped it, when it resets, and what T3 does about it. */
  const noticeParent = Effect.fn("UsageLimitRecoveryWorker.noticeParent")(
    function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
      providers: ReadonlyArray<ServerProvider>,
      plan: DelegateLimitPlan,
    ) {
      if (thread.latestRunId === null || thread.usageLimitResetAt == null) return;
      const child = yield* projections.getThreadRecords(thread.id, ["runs"], {
        runIds: [thread.latestRunId],
      });
      const parentThreadId = child.thread.lineage.parentThreadId;
      const run = child.runs[0];
      const taskId =
        run?.delegatedTaskId ??
        (child.thread.forkedFrom?.type === "node" ? child.thread.forkedFrom.nodeId : undefined);
      if (parentThreadId === null || run === undefined || taskId === undefined) return;
      const seat = providers.find((provider) => provider.instanceId === run.providerInstanceId);
      const notice = delegateLimitNotice({
        taskId,
        childThreadId: thread.id,
        seat: seat?.displayName ?? run.providerInstanceId,
        limitLabel: limitedWindowLabel(seat, thread.usageLimitResetAt),
        resetAt: thread.usageLimitResetAt,
        plan,
      });
      const key = `${thread.id}:${thread.usageLimitResetAt}:${plan.type === "moved" ? `moved:${plan.seat}` : plan.type}`;
      const messageId = MessageId.make(`message:delegated-task-limit:${key}`);
      const parent = yield* projections.getThreadRecords(
        parentThreadId,
        ["runs", "messages", "subagents"],
        { messageIds: [messageId], runStatuses: ["running"], subagentIds: [taskId] },
      );
      const task = parent.subagents.find((candidate) => candidate.id === taskId);
      if (
        parent.messages.some((message) => message.id === messageId) ||
        task === undefined ||
        task.result !== null
      )
        return;
      // A move changes what the parent should expect and a hold waits on the user, so either may
      // wake it; a resume or retry only says the task waits, which reaches a turn it runs anyway.
      const wakes = plan.type === "moved" || plan.type === "hold";
      const activeRun = parent.runs.find((candidate) => candidate.status === "running");
      if (!wakes && activeRun === undefined) return;
      const steers = !wakes && activeRun !== undefined;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(
          `server:delegated-task-limit:${key}${steers ? `:${activeRun.id}` : ""}`,
        ),
        threadId: parentThreadId,
        messageId,
        text: notice.text,
        // Only a queued message carries a notification; a steer joins the running turn as text.
        ...(steers
          ? { dispatchMode: { type: "steer_active" as const, targetRunId: activeRun.id } }
          : {
              notification: {
                source: {
                  kind: "delegated_task" as const,
                  taskIds: [taskId],
                  childThreadId: thread.id,
                },
                outcome: "updated" as const,
                summary: notice.summary,
              },
              dispatchMode: { type: "queue_after_active" as const },
            }),
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, thread) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.delegate-notice-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      ),
  );
  /**
   * Shows the user each delegate that holds until they resume it, on its parent's session with the
   * reset time, and takes the item away once it no longer holds.
   */
  let holdItemsShown = true;
  const syncHoldItems = Effect.fn("UsageLimitRecoveryWorker.syncHoldItems")(
    function* (held: ReadonlyMap<string, ProjectionStore.ProjectionLimitRecoveryCandidate>) {
      if (held.size === 0 && !holdItemsShown) return;
      const live = (yield* infos.listLive()).items.filter(
        (item) => item.source === "t3" && item.key?.startsWith(DELEGATE_HOLD_INFO_KEY) === true,
      );
      for (const [key, thread] of held) {
        if (live.some((item) => item.key === key) || thread.usageLimitResetAt == null) continue;
        const child = yield* projections.getThreadRecords(thread.id, []);
        const parentThreadId = child.thread.lineage.parentThreadId;
        if (parentThreadId === null || Option.isNone(environment)) continue;
        yield* infos.tell({
          threadId: parentThreadId,
          source: "t3",
          input: {
            kind: "act",
            key,
            text: `Subagent "${child.thread.title}" hit its usage limit and waits for you: resume it after the reset by sending it a message.`,
            url: hostedThreadLink({
              environmentId: yield* environment.value.getEnvironmentId,
              threadId: thread.id,
            }),
          },
          knownEta: thread.usageLimitResetAt,
        });
      }
      for (const item of live)
        if (item.key !== undefined && !held.has(item.key)) yield* infos.endKey(item.key);
      holdItemsShown = held.size > 0;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.limit-recovery.hold-items-failed", { cause }),
    ),
  );
  /** Takes an exhausted thread's item away once the thread is no longer stuck. */
  let seatFailureItemsShown = true;
  const syncSeatFailureItems = Effect.fn("UsageLimitRecoveryWorker.syncSeatFailureItems")(
    function* (stuck: ReadonlySet<string>) {
      if (stuck.size === 0 && !seatFailureItemsShown) return;
      const live = (yield* infos.listLive()).items.filter(
        (item) => item.source === "t3" && item.key?.startsWith(SEAT_FAILURE_INFO_KEY) === true,
      );
      for (const item of live)
        if (item.key !== undefined && !stuck.has(item.key)) yield* infos.endKey(item.key);
      seatFailureItemsShown = stuck.size > 0;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.seat-failure-recovery.items-failed", { cause }),
    ),
  );
  // A delegate whose wait ended without a resume gets its task ended once per run, per process.
  const endedDelegateRuns = new Set<string>();
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    continuationWakes = [];
    const preferences = yield* settings.getSettings;
    // Walking the chain moves running work across models and providers, so it is its own setting.
    const walksChain = preferences.continueLimitedThreadsDownModelChain;
    const chain = walksChain ? preferences.modelChain : [];
    const found = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      move: preferences.moveLimitedThreads || walksChain,
    });
    const candidates = found.filter((thread) => thread.lastErrorClass !== "seat_unavailable");
    const seatFailures = found.filter((thread) => thread.lastErrorClass === "seat_unavailable");
    for (const threadId of refusedPlans.keys())
      if (
        !candidates.some((thread) => thread.id === threadId) &&
        !seatFailures.some((thread) => thread.id === threadId)
      )
        refusedPlans.delete(threadId);
    let acted = false;
    const rule = {
      move: preferences.moveLimitedThreads,
      waitForResetMs: preferences.limitWaitForResetMinutes * 60_000,
      chain,
      tryOtherSeats: walksChain,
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
    const providers =
      candidates.some(readsSeats) || seatFailures.length > 0
        ? yield* Effect.flatMap(providerRegistry.getProviders, (read) =>
            hubPools.apply(read, nowMs),
          )
        : [];
    const seatGroups = new Map(
      rule.move || walksChain || seatFailures.length > 0
        ? Object.entries(preferences.providerInstances).flatMap(([instanceId, instance]) =>
            instance.seatGroup === undefined ? [] : [[instanceId, instance.seatGroup] as const],
          )
        : [],
    );
    // Delegate notices name the limited seat even where seat moves read no seats.
    let noticeProviders: ReadonlyArray<ServerProvider> | null =
      providers.length > 0 ? providers : null;
    const readNoticeProviders = Effect.gen(function* () {
      noticeProviders ??= yield* providerRegistry.getProviders;
      return noticeProviders;
    });
    let delegateRecheckAt = Infinity;
    // Delegates that wait on the user to resume them, by their info item key.
    const heldForUser = new Map<string, ProjectionStore.ProjectionLimitRecoveryCandidate>();
    for (const thread of candidates) {
      const delegate = thread.delegate === true;
      if (readsSeats(thread)) {
        const handed = yield* moveSeat(thread, now, providers, seatGroups, rule);
        if (handed !== null) {
          acted = true;
          const seat = handed.moved;
          if (delegate && seat !== null) {
            const target = providers.find((provider) => provider.instanceId === seat.instanceId);
            yield* noticeParent(thread, providers, {
              type: "moved",
              seat: target?.displayName ?? seat.instanceId,
              model: seat.model,
            });
          }
          continue;
        }
      }
      if (delegate && thread.latestRunId !== null && thread.usageLimitResetAt != null) {
        const runId = thread.latestRunId;
        const endedMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
        const hold = delegateLimitHold({
          runId,
          endedMs,
          resetAt: thread.usageLimitResetAt,
          limitRecovery: thread.limitRecovery,
          autoResume: preferences.autoResumeLimitedThreads,
          nowMs,
        });
        if (!hold.holds) {
          // Stop and the user's choices end the task themselves; a hold that ran out needs this.
          if (hold.reason === undefined || endedDelegateRuns.has(runId)) continue;
          endedDelegateRuns.add(runId);
          yield* orchestrator.recoverDelegatedTask(thread.id, { sourceRunId: runId }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.limit-recovery.delegate-end-failed", {
                threadId: thread.id,
                cause,
              }),
            ),
          );
          continue;
        }
        delegateRecheckAt = Math.min(delegateRecheckAt, hold.recheckAt);
        // A provider can refuse a delegate past the reset it reported; nothing would arm then.
        if (Date.parse(thread.usageLimitResetAt) <= endedMs) {
          const retryAt = delegateRefusedRetryAt(endedMs);
          if (retryAt > nowMs) {
            yield* noticeParent(thread, yield* readNoticeProviders, {
              type: "retry",
              retryAt: DateTime.formatIso(DateTime.makeUnsafe(retryAt)),
              until: DateTime.formatIso(
                DateTime.makeUnsafe(Date.parse(thread.usageLimitResetAt) + MAX_OVERDUE_ARM_MS),
              ),
            });
            continue;
          }
          acted = true;
          yield* threads.dispatch(continueCommand(thread.id, runId, "limit-retry")).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
                threadId: thread.id,
                cause,
              }),
            ),
          );
          continue;
        }
        if (!preferences.autoResumeLimitedThreads) {
          yield* noticeParent(thread, yield* readNoticeProviders, { type: "hold" });
          heldForUser.set(holdInfoKey(thread.id), thread);
        } else if (thread.limitRecovery?.runId === runId && thread.limitRecovery.autoResume)
          yield* noticeParent(thread, yield* readNoticeProviders, { type: "resume_at_reset" });
      }
      // A delegate is never snoozed: its recovery choice for a run is then only the resume, or
      // the Stop, settle or user choice that turns it off and ends its task.
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads && !delegate,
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
          if (delegate && command.limitRecovery.autoResume === true)
            yield* noticeParent(thread, yield* readNoticeProviders, { type: "resume_at_reset" });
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
    // Threads on a seat that cannot run them move to the next live seat, chain-first as limits do.
    const exhaustedKeys = new Set<string>();
    for (const thread of seatFailures) {
      if (yield* recoverDeadSeat(thread, now, providers, seatGroups, rule, exhaustedKeys))
        acted = true;
    }
    yield* syncSeatFailureItems(exhaustedKeys);
    yield* syncHoldItems(heldForUser);
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    // A thread waiting on a chain wakes when the first seat of the chain resets.
    const seatResetAt =
      providers.length > 0 ? earliestChainSeatReset(chain, providers, nowMs) : null;
    yield* due.record(
      readVersion,
      Math.min(
        wakeAt ?? Infinity,
        seatResetAt ?? Infinity,
        delegateRecheckAt,
        ...continuationWakes,
      ),
      nowMs,
    );
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
