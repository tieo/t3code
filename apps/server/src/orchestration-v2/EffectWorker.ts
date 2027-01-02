import { CommandId, EventId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { defaultMaxConcurrentRuns } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2StartDeferralReason,
} from "@t3tools/contracts/orchestrationV2";
import { causeErrorTag, errorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlError from "effect/sql/SqlError";

import * as RunPlacement from "../scheduling/RunPlacement.ts";
import * as ErrorReporting from "../observability/ErrorReporting.ts";
import {
  increment,
  metricAttributes,
  orchestrationEffectClaimsTotal,
  orchestrationEffectQueueWait,
} from "../observability/Metrics.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import { DelegateLaunches, type LaunchSlot } from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { declareAttentionMarker } from "./attentionMarker.ts";
import * as ServerSettings from "../serverSettings.ts";
import { logFailure } from "../serverShutdown.ts";
import { forkParked } from "../serverActivation.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import { reportUnstartedSend } from "./StartFailureReport.ts";
import { startNeedsAWait, startRetryDelayMs } from "./StartRetry.ts";
import {
  closedStartCircuitBreaker,
  type HostHealth,
  isStartCircuitBreakerOpen,
  memoryStartLimit,
  readHostHealth,
  recordStartFailure,
  recordStartSuccess,
  START_BREAKER_RETRY_DELAY_MS,
  startCircuitBreakerRefusal,
} from "./hostHealth.ts";
import {
  AGED_WAKE_PRIORITY_MS,
  DEFAULT_WAKE_BURST_LIMITER_CONFIG,
  evaluateWakeBurstAdmission,
  initialWakeBurstLimiterState,
  isAgedWakePriorityTarget,
  isAutomaticWakeMessage,
  isPriorityWakeTarget,
  releaseWakeBurstSlot,
  wakeBurstPressureExempt,
  wakeBurstTargetForMessage,
  type WakeBurstDeferReason,
  type WakeBurstLimiterConfig,
} from "./wakeBurstLimiter.ts";

const isProviderTurnControlError = Schema.is(ProviderTurnControlService.ProviderTurnControlError);

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    /** The wait the failed effect asked for before its next attempt, overriding the default. */
    retryDelayMs: Schema.optional(Schema.Number),
    /** True when the effect was intentionally deferred (e.g. wake-burst pacing) rather than failed. */
    deferred: Schema.optional(Schema.Boolean),
    roomRetry: Schema.optional(
      Schema.Literals(["pressure_hold", "local_turn_limit", "concurrency_cap"]),
    ),
  },
) {}

const isOrchestrationEffectExecutionError = Schema.is(OrchestrationEffectExecutionError);

// Pressure deferrals back off exponentially (deferred retries preserve
// attemptCount, so the streak count lives here keyed by effect id).
const PRESSURE_DEFERRAL_BASE_MS = 3_000;
export const PRESSURE_DEFERRAL_MAX_MS = 240_000;

export const pressureDeferralRetryDelayMs = (consecutiveDeferrals: number): number =>
  Math.min(
    PRESSURE_DEFERRAL_MAX_MS,
    PRESSURE_DEFERRAL_BASE_MS * 2 ** Math.max(0, consecutiveDeferrals - 1),
  );

const LONG_START_DEFERRAL_REPORT_MS = 300_000;
const AGED_START_PRESSURE_BYPASS_MS = 600_000;

// A retry is the first opportunity to apply the age exemption. Keep the
// normal backoff for gates that still apply after the threshold.
export function startRetryBeforeExemption(
  reason: OrchestrationV2StartDeferralReason | WakeBurstDeferReason,
  delayMs: number,
  ageMs: number | undefined,
): number {
  if (ageMs === undefined) return delayMs;
  let threshold: number;
  switch (reason) {
    case "pressure_hold":
      threshold = AGED_START_PRESSURE_BYPASS_MS;
      break;
    case "rate_cap":
    case "sender_thread_cap":
      threshold = AGED_WAKE_PRIORITY_MS;
      break;
    default:
      return delayMs;
  }
  return ageMs < threshold ? Math.min(delayMs, threshold - ageMs) : delayMs;
}

const isDeferredExecutionFailure = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists((error) => isOrchestrationEffectExecutionError(error) && error.deferred === true),
  );

/**
 * Do not apply this to `provider-turn.restart`: that compound effect also runs
 * detach and start. Swallowing a start failure that happens to mention
 * "is not active" would drop the outbox item without ever starting the
 * replacement turn.
 */
function isNonRetryableProviderTurnControlFailure(effectType: string, errorText: string): boolean {
  if (effectType !== "provider-turn.interrupt") {
    return false;
  }
  return (
    /is not active/i.test(errorText) ||
    /hard teardown is already in progress/i.test(errorText) ||
    /treating as already interrupted/i.test(errorText) ||
    /treating as already stopped/i.test(errorText)
  );
}

// Keep an owner for starting runs when persistence or restart cleanup fails.
const ownsStartingRun = (request: EffectOutbox.OrchestrationEffectV2["request"]) =>
  request.type === "provider-turn.start" ||
  request.type === "provider-turn.restart" ||
  (request.type === "provider-session.detach" && request.handoffRunId !== undefined);

const cannotSettleRun = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists(
      (error) =>
        isOrchestrationEffectExecutionError(error) &&
        ProviderTurnStartService.isProviderTurnStartRunStateMissingError(error.cause),
    ),
  );

// A start that hung before its attempt was captured carries no ids to settle by. Retries still
// get their attempts, but at the budget the row must terminalize instead of requeuing forever
// with the run stuck in `starting`.
const startFailureWithoutAttemptIds = (cause: Cause.Cause<unknown>) =>
  Cause.findErrorOption(cause).pipe(
    Option.exists((error) => {
      if (!isOrchestrationEffectExecutionError(error)) return false;
      const inner = error.cause;
      return (
        ProviderTurnStartService.isProviderTurnStartError(inner) && inner.attemptId === undefined
      );
    }),
  );

export interface OrchestrationEffectExecutorV2Shape {
  readonly freeStartSlots?: Effect.Effect<number>;
  readonly execute: (
    effect: EffectOutbox.OrchestrationEffectV2,
    options?: { readonly willRetry: boolean; readonly launchSlot?: LaunchSlot },
  ) => Effect.Effect<void, OrchestrationEffectExecutionError>;
}

export class OrchestrationEffectExecutorV2 extends Context.Service<
  OrchestrationEffectExecutorV2,
  OrchestrationEffectExecutorV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectExecutorV2") {}

export interface OrchestrationEffectExecutorOptions {
  readonly pressureRoomTime?: Effect.Effect<number | undefined>;
  readonly pressureHoldTime?: Effect.Effect<number | undefined>;
  readonly readHostHealth?: () => HostHealth;
  readonly wakeBurstConfig?: Partial<WakeBurstLimiterConfig>;
}

export const layerExecutorWithOptions = (
  executorOptions: OrchestrationEffectExecutorOptions = {},
): Layer.Layer<
  OrchestrationEffectExecutorV2,
  never,
  | EventSink.EventSinkV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunFinalizationService.RunFinalizationService
  | CheckpointRollbackService.CheckpointRollbackServiceV2
  | ProviderTurnControlService.ProviderTurnControlServiceV2
  | ProviderTurnStartService.ProviderTurnStartServiceV2
  | RuntimeRequestService.RuntimeRequestServiceV2
  | ThreadTitleRegenerationService.ThreadTitleRegenerationService
  | ThreadManagementService.ThreadManagementService
  | ProjectionStore.ProjectionStoreV2
  | ProjectionMaintenance.ProjectionMaintenanceV2
  | ServerSettings.ServerSettingsService
> => {
  const make = Effect.gen(function* () {
    const runFinalization = yield* RunFinalizationService.RunFinalizationService;
    const resourceCleanup = yield* ResourceCleanupService.ResourceCleanupService;
    const checkpointRollback = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const providerTurnControl = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
    const providerTurnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
    const runtimeRequests = yield* RuntimeRequestService.RuntimeRequestServiceV2;
    const threadTitleRegeneration =
      yield* ThreadTitleRegenerationService.ThreadTitleRegenerationService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const placement = yield* Effect.serviceOption(RunPlacement.RunPlacement);
    const eventSink = yield* EventSink.EventSinkV2;
    const holdTime = executorOptions.pressureHoldTime ?? (yield* RunPlacement.PressureHoldTime);
    const roomTime = executorOptions.pressureRoomTime ?? (yield* RunPlacement.PressureRoomTime);
    const startPressure = RunPlacement.startPressure(holdTime, roomTime);
    const readHealth = executorOptions.readHostHealth ?? readHostHealth;
    const wakeBurstConfig: WakeBurstLimiterConfig = {
      ...DEFAULT_WAKE_BURST_LIMITER_CONFIG,
      ...executorOptions.wakeBurstConfig,
    };
    // Session-start circuit breaker: opens on a failure into a saturated host or after
    // repeated start failures, and refuses new starts until the host recovers.
    const startBreaker = yield* Ref.make(closedStartCircuitBreaker);
    // Wake-burst limiter: paces automatic wakes (snooze-expiry, scheduled, agent/MCP)
    // when host load/CPU is elevated while leaving direct human user messages exempt.
    const wakeLimiter = yield* Ref.make(initialWakeBurstLimiterState);
    const pressureDeferrals = yield* Ref.make(
      new Map<string, { consecutive: number; sinceMs: number; reported: boolean }>(),
    );
    const wakeDeferrals = yield* Ref.make(
      new Map<string, { consecutive: number; sinceMs: number; reported: boolean }>(),
    );
    // A turn is "starting" both while deferred and while the provider connects.
    // Reserve only admitted starts, until the durable running write takes over.
    const admitting = yield* Semaphore.make(1);
    const connecting = Option.getOrElse(
      yield* Effect.serviceOption(RunPlacement.ConnectingTurns),
      () => new Set<RunId>(),
    );
    const localCapacity = Effect.fnUntraced(function* (health: HostHealth) {
      const countLimit =
        (yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined)))
          ?.hostMaxConcurrentRuns ?? defaultMaxConcurrentRuns(health.cpus);
      const limit = Math.min(countLimit, memoryStartLimit(health.memAvailableBytes));
      const occupied = new Set(connecting);
      for (const id of yield* projectionStore.getRunningRunIds()) occupied.add(id);
      return { limit, occupied };
    });
    const freeStartSlots = Effect.gen(function* () {
      if ((yield* startPressure) !== "open") return 0;
      if ((yield* breakerRefusalNow) !== null) return 0;
      const health = readHealth();
      const { limit, occupied } = yield* localCapacity(health);
      const concurrent =
        health.saturated || health.loadPerCpu >= wakeBurstConfig.severeLoadPerCpu
          ? wakeBurstConfig.maxConcurrentSevereLoad
          : wakeBurstConfig.maxConcurrentHighLoad;
      return Math.min(limit - occupied.size, concurrent - (yield* Ref.get(wakeLimiter)).inFlight);
    }).pipe(
      Effect.timeout("1 second"),
      Effect.catch((cause) =>
        Effect.logWarning("Unable to probe deferred start capacity", cause).pipe(Effect.as(0)),
      ),
    );
    const reserveLocal = (runId: RunId, priorityExempt: boolean, hostHasRoom: boolean) =>
      admitting.withPermits(1)(
        Effect.gen(function* () {
          const health = readHealth();
          if (
            !priorityExempt &&
            (hostHasRoom || health.saturated || health.loadPerCpu > wakeBurstConfig.highLoadPerCpu)
          ) {
            const { limit, occupied } = yield* localCapacity(health);
            if (!occupied.has(runId) && occupied.size >= limit) {
              return {
                reason: "local_turn_limit" as const,
                occupied: occupied.size,
                limit,
                load1: health.load1,
              };
            }
          }
          yield* Effect.acquireRelease(
            Effect.sync(() => connecting.add(runId)),
            () =>
              Effect.sync(() => {
                connecting.delete(runId);
              }),
          );
          return undefined;
        }),
      );
    const recordBreakerFailure = Effect.gen(function* () {
      const health = readHealth();
      const nowMs = yield* Clock.currentTimeMillis;
      yield* Ref.update(startBreaker, (state) => recordStartFailure(state, health, nowMs));
      return health;
    });
    const breakerRefusalNow = Effect.gen(function* () {
      const state = yield* Ref.get(startBreaker);
      const nowMs = yield* Clock.currentTimeMillis;
      return startCircuitBreakerRefusal(state, readHealth(), nowMs);
    });
    // The waiting run carries why it waits and when it is next tried, so the composer can
    // say both instead of a bare "Waiting to start". Best effort: a failed write never
    // blocks the start loop.
    const writeStartDeferral = Effect.fnUntraced(function* (
      effect: EffectOutbox.OrchestrationEffectV2,
      runId: RunId,
      reason: OrchestrationV2StartDeferralReason,
      retryDelayMs: number,
      consecutive: number,
    ) {
      const runOption = yield* projectionStore.getRun(effect.threadId, runId).pipe(Effect.option);
      if (Option.isNone(runOption)) return;
      const run = runOption.value;
      if (run === undefined || run.status !== "starting") return;
      const now = yield* DateTime.now;
      yield* eventSink
        .write({
          events: [
            {
              id: EventId.make(`event:start-deferral:${effect.id}:${consecutive}`),
              type: "run.updated",
              threadId: effect.threadId,
              runId,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                ...run,
                startDeferral: {
                  reason,
                  retryAt: DateTime.addDuration(now, Duration.millis(retryDelayMs)),
                },
              },
            },
          ],
        })
        .pipe(Effect.catchCause(() => Effect.void));
    });
    const clearStartDeferral = Effect.fnUntraced(function* (
      effect: EffectOutbox.OrchestrationEffectV2,
      runId: RunId,
    ) {
      const runOption = yield* projectionStore.getRun(effect.threadId, runId).pipe(Effect.option);
      if (Option.isNone(runOption)) return;
      const run = runOption.value;
      if (run === undefined || run.startDeferral === undefined) return;
      const { startDeferral: _cleared, ...rest } = run;
      const now = yield* DateTime.now;
      yield* eventSink
        .write({
          events: [
            {
              id: EventId.make(`event:start-deferral-clear:${effect.id}`),
              type: "run.updated",
              threadId: effect.threadId,
              runId,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: rest,
            },
          ],
        })
        .pipe(Effect.catchCause(() => Effect.void));
    });
    const startRun = Effect.fn("OrchestrationEffectExecutorV2.startRun")(function* (
      effect: EffectOutbox.OrchestrationEffectV2,
      runId: RunId,
      willRetry: boolean,
      launchSlot?: LaunchSlot,
    ) {
      const shell = yield* projectionStore
        .getThreadShell(effect.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      const runMessage = yield* projectionStore
        .getRunMessage(effect.threadId, runId)
        .pipe(Effect.orElseSucceed(() => undefined));
      const localDelegate =
        shell?.handoff === undefined &&
        (shell?.delegatedFrom != null ||
          (shell?.lineage?.relationshipToParent === "subagent" &&
            shell.lineage.parentThreadId != null));
      const delegateFirstTurn =
        localDelegate && Option.isSome(placement) && effect.request.type === "provider-turn.start"
          ? yield* projectionStore.getRun(effect.threadId, runId).pipe(
              Effect.flatMap((run) =>
                RunPlacement.isFirstTurnUnbound(projectionStore, effect.threadId, run),
              ),
              Effect.orElseSucceed(() => false),
            )
          : false;
      if (
        Option.isSome(placement) &&
        (!localDelegate || delegateFirstTurn) &&
        effect.request.type === "provider-turn.start" &&
        runMessage !== undefined &&
        runMessage.role === "user"
      ) {
        const place = yield* Deferred.await(placement.value);
        if (
          yield* place(
            effect.threadId,
            runId,
            runMessage,
            effect.request.fromQueue ? "queued" : "immediate",
            effect.attemptCount > 1,
          )
        )
          return;
      }
      // A deleted thread's start is done: deletion cancels pending starts, but an
      // effect claimed at that moment reschedules into deferral retries forever.
      // Swallow it here so nothing keeps deferring for a thread that is gone.
      if (shell?.deletedAt != null) {
        yield* Ref.update(pressureDeferrals, (counts) => {
          if (!counts.has(effect.id)) return counts;
          const updated = new Map(counts);
          updated.delete(effect.id);
          return updated;
        });
        return;
      }
      // A failed settings read treats the thread as not listed; it must never fail the start.
      const startPriorityThreadIds = yield* settings.getSettings.pipe(
        Effect.map((current) => current.startPriorityThreadIds),
        Effect.orElseSucceed(() => [] as ReadonlyArray<ThreadId>),
      );
      // A pinned or human thread's start is never paced: burst caps, host pressure,
      // and the local turn limit all yield to it, because the person driving that
      // thread must not wait behind discretionary load.
      const wakePriority = isPriorityWakeTarget({
        pinned: shell?.pinnedAt != null,
        listed: startPriorityThreadIds.includes(effect.threadId),
        latestUserAuthoredAtMs:
          shell?.latestUserAuthoredMessageAt == null
            ? null
            : DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt),
        nowMs: yield* Clock.currentTimeMillis,
      });
      const startExempt = wakeBurstPressureExempt({
        message: runMessage,
        priority: wakePriority,
      });
      // Age is durable from the run's requested time: the in-memory streak resets
      // whenever the start effect is requeued or redispatched, which stranded
      // aged starts behind pressure forever.
      const runRow = yield* projectionStore.getRun(effect.threadId, runId).pipe(Effect.option);
      const requestedAtMs =
        Option.isSome(runRow) && runRow.value !== undefined
          ? DateTime.toEpochMillis(runRow.value.requestedAt)
          : undefined;
      const nowForAgeMs = yield* Clock.currentTimeMillis;
      const priorDeferral = (yield* Ref.get(pressureDeferrals)).get(effect.id);
      const agedPastPressure =
        requestedAtMs !== undefined
          ? nowForAgeMs - requestedAtMs >= AGED_START_PRESSURE_BYPASS_MS
          : priorDeferral !== undefined &&
            nowForAgeMs - priorDeferral.sinceMs >= AGED_START_PRESSURE_BYPASS_MS;
      const pressureExempt = startExempt || agedPastPressure;
      const pressure =
        effect.request.type === "provider-turn.start" && !startExempt
          ? yield* startPressure
          : "unknown";
      const hostHasRoom = pressure === "open";
      // Aged turns keep first-in-line FIFO order via wakeDeferredStarts rather
      // than bypassing the per-host turn cap and piling past it under load.
      const hold: { readonly reason: OrchestrationV2StartDeferralReason } | undefined =
        effect.request.type !== "provider-turn.start"
          ? undefined
          : !pressureExempt && pressure === "held"
            ? { reason: "pressure_hold" }
            : yield* reserveLocal(runId, startExempt, hostHasRoom).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Unable to check local turn capacity", { cause }).pipe(
                    Effect.as({ reason: "capacity_unavailable" as const }),
                  ),
                ),
              );
      // The last attempt must reach the provider start so it terminalizes the run;
      // deferring it would strand the run in starting with no attempt left to spend.
      if (hold && willRetry) {
        const nowMs = yield* Clock.currentTimeMillis;
        const entry = yield* Ref.modify(pressureDeferrals, (counts) => {
          const prior = counts.get(effect.id);
          const next = {
            consecutive: (prior?.consecutive ?? 0) + 1,
            sinceMs: prior?.sinceMs ?? nowMs,
            reported: prior?.reported ?? false,
          };
          const updated = new Map(counts);
          updated.set(effect.id, next);
          return [next, updated] as const;
        });
        const retryDelayMs = startRetryBeforeExemption(
          hold.reason,
          pressureDeferralRetryDelayMs(entry.consecutive),
          requestedAtMs === undefined
            ? hold.reason === "pressure_hold"
              ? nowMs - entry.sinceMs
              : undefined
            : nowMs - requestedAtMs,
        );
        yield* Effect.logInfo("Deferring local provider start under host pressure", {
          ...hold,
          threadId: effect.threadId,
          runId,
          retryDelayMs,
          ...(localDelegate ? { affinity: "parent_thread" } : {}),
        });
        yield* writeStartDeferral(effect, runId, hold.reason, retryDelayMs, entry.consecutive);
        const waitedMs = nowMs - entry.sinceMs;
        if (waitedMs >= LONG_START_DEFERRAL_REPORT_MS && !entry.reported) {
          yield* Ref.update(pressureDeferrals, (counts) => {
            const current = counts.get(effect.id);
            if (current === undefined) return counts;
            const updated = new Map(counts);
            updated.set(effect.id, { ...current, reported: true });
            return updated;
          });
          yield* Effect.logWarning("Provider start deferred for over 5 minutes", {
            reason: hold.reason,
            threadId: effect.threadId,
            runId,
            waitedMs,
            consecutiveDeferrals: entry.consecutive,
          });
        }
        return yield* new OrchestrationEffectExecutionError({
          effectId: effect.id,
          effectType: effect.request.type,
          cause: hold.reason,
          ...(hold.reason === "pressure_hold" || hold.reason === "local_turn_limit"
            ? { roomRetry: hold.reason }
            : {}),
          retryDelayMs,
          deferred: true,
        });
      }
      // Past the pressure gate the deferral streak is over.
      yield* Ref.update(pressureDeferrals, (counts) => {
        if (!counts.has(effect.id)) return counts;
        const updated = new Map(counts);
        updated.delete(effect.id);
        return updated;
      });
      const refusal = yield* breakerRefusalNow;
      // A direct human start is exempt from ordinary pressure holds. Its breaker
      // hold survives a restart even though the in-memory breaker does not.
      const priorHold = Option.getOrUndefined(runRow)?.startDeferral;
      const recovering =
        runMessage?.createdBy === "user" &&
        runMessage.scheduledTaskId === undefined &&
        priorHold?.reason === "pressure_hold";
      const remaining = recovering ? DateTime.toEpochMillis(priorHold.retryAt) - nowForAgeMs : 0;
      if (refusal !== null || (recovering && (remaining > 0 || readHealth().saturated))) {
        const retryDelayMs = remaining > 0 ? remaining : START_BREAKER_RETRY_DELAY_MS;
        // A refusal never reached the provider. Keep the same outbox entry and
        // its carried job results without spending a provider attempt.
        if (remaining <= 0) {
          yield* writeStartDeferral(effect, runId, "pressure_hold", retryDelayMs, nowForAgeMs);
        }
        return yield* new OrchestrationEffectExecutionError({
          effectId: effect.id,
          effectType: effect.request.type,
          cause: refusal ?? "Waiting for host recovery.",
          retryDelayMs,
          deferred: true,
        });
      }
      // The run-visible deferral stays until the provider turn exists: clearing
      // it here would blank the waiting reason if the start below defers again.
      const automaticWake = runMessage !== undefined && isAutomaticWakeMessage(runMessage);
      if (automaticWake) {
        const health = readHealth();
        const nowMs = yield* Clock.currentTimeMillis;
        // A run still waiting for its start long after it was requested is no longer a burst
        // wake: deferred retries spend no attempts, so without aging it starves behind the
        // caps for as long as the host stays elevated, holding its thread's queue with it.
        const startingRun = yield* projectionStore
          .getRun(effect.threadId, runId)
          .pipe(Effect.orElseSucceed(() => null));
        const aged =
          startingRun?.status === "starting" &&
          isAgedWakePriorityTarget({
            runRequestedAtMs: DateTime.toEpochMillis(startingRun.requestedAt),
            nowMs,
          });
        const target = wakeBurstTargetForMessage(effect.threadId, runMessage, {
          ...(wakePriority ? { priority: true as const } : {}),
          ...(aged ? { aged: true as const } : {}),
        });
        const admission = yield* Ref.modify(wakeLimiter, (state) => {
          const decision = evaluateWakeBurstAdmission(
            state,
            health,
            nowMs,
            { ...target, hostHasRoom },
            wakeBurstConfig,
          );
          return [decision, decision.nextState] as const;
        });
        if (!admission.allowed) {
          // Under severe load the paced delay alone keeps hundreds of deferred wakes cycling
          // every minute or so, each re-entering admission. Stretch it so the queue churn
          // stops sustaining the overload that keeps deferring it.
          const severeDeferral = startRetryBeforeExemption(
            admission.reason,
            health.saturated || health.loadPerCpu >= 2.5
              ? Math.min(240_000, admission.retryDelayMs * 4)
              : admission.retryDelayMs,
            startingRun?.status === "starting"
              ? nowMs - DateTime.toEpochMillis(startingRun.requestedAt)
              : undefined,
          );
          yield* Effect.logInfo("Deferring automatic wake under elevated host load", {
            effectId: effect.id,
            threadId: effect.threadId,
            runId,
            senderKey: target.senderKey,
            reason: admission.reason,
            retryDelayMs: severeDeferral,
            load1: health.load1,
            cpus: health.cpus,
            loadPerCpu: health.loadPerCpu,
          });
          // Same run-visible deferral as the pressure gate: without it a paced
          // wake sits in `starting` with no reason or next-try time shown.
          const wakeEntry = yield* Ref.modify(wakeDeferrals, (counts) => {
            const prior = counts.get(effect.id);
            const entry = {
              consecutive: (prior?.consecutive ?? 0) + 1,
              sinceMs: prior?.sinceMs ?? nowMs,
              reported: prior?.reported ?? false,
            };
            const updated = new Map(counts);
            updated.set(effect.id, entry);
            return [entry, updated] as const;
          });
          yield* writeStartDeferral(
            effect,
            runId,
            admission.reason,
            severeDeferral,
            wakeEntry.consecutive,
          );
          return yield* new OrchestrationEffectExecutionError({
            effectId: effect.id,
            effectType: effect.request.type,
            cause: admission.detail,
            ...(hostHasRoom && admission.reason === "concurrency_cap"
              ? { roomRetry: admission.reason }
              : {}),
            retryDelayMs: severeDeferral,
            deferred: true,
          });
        }
        // Admitted past the wake caps: drop the wake deferral streak. The
        // run-visible deferral clears only once the provider turn starts.
        yield* Ref.update(wakeDeferrals, (counts) => {
          if (!counts.has(effect.id)) return counts;
          const updated = new Map(counts);
          updated.delete(effect.id);
          return updated;
        });
      }
      const releaseWakeSlot = automaticWake
        ? Ref.update(wakeLimiter, releaseWakeBurstSlot)
        : Effect.void;
      return yield* providerTurnStart
        .start({
          threadId: effect.threadId,
          runId,
          willRetry,
          launchSlot,
          declareAttention: (marker) =>
            declareAttentionMarker(threads.dispatch, {
              threadId: effect.threadId,
              runId,
              marker,
            }).pipe(
              Effect.timeout("10 seconds"),
              Effect.catchCause((cause) =>
                Effect.logError("Failed to record a reply's attention marker", {
                  threadId: effect.threadId,
                  runId,
                  cause,
                }),
              ),
            ),
        })
        .pipe(
          Effect.ensuring(releaseWakeSlot),
          Effect.tap(() => clearStartDeferral(effect, runId)),
          Effect.tap(() => Ref.set(startBreaker, recordStartSuccess())),
          Effect.catchIf(
            (failure) => failure.admissionDeferred === true,
            () =>
              Effect.gen(function* () {
                const retryDelayMs = PRESSURE_DEFERRAL_BASE_MS;
                yield* writeStartDeferral(
                  effect,
                  runId,
                  "concurrency_cap",
                  retryDelayMs,
                  yield* Clock.currentTimeMillis,
                );
                return yield* new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: "Waiting for delegate admission.",
                  retryDelayMs,
                  deferred: true,
                });
              }),
          ),
          // A failure this start retries counts against that run's own budget, not the
          // host breaker, unless the host is saturated: a start failing into saturation
          // is what opens the breaker that preserves its final attempt until healthy.
          Effect.tapCause((cause) =>
            (willRetry && !readHealth().saturated) ||
            Cause.hasInterruptsOnly(cause) ||
            isDeferredExecutionFailure(cause)
              ? Effect.void
              : recordBreakerFailure,
          ),
          // A start that failed before reaching the provider shows its retry on the run, and the
          // retries a run already spent on later failures count against the same budget.
          Effect.catchCauseIf(
            (cause) =>
              willRetry &&
              effect.request.type === "provider-turn.start" &&
              !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.gen(function* () {
                const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
                if (
                  !ProviderTurnStartService.isProviderTurnStartError(failure) ||
                  failure.attemptId === undefined ||
                  failure.rootNodeId === undefined ||
                  !(
                    startNeedsAWait(failure) ||
                    ProviderTurnStartService.refusedBeforePrompt(failure)
                  )
                ) {
                  return yield* Effect.failCause(cause);
                }
                const ids = {
                  threadId: effect.threadId,
                  runId,
                  attemptId: failure.attemptId,
                  rootNodeId: failure.rootNodeId,
                };
                const retry = yield* providerTurnStart
                  .recordStartRetry({ ...ids, cause: failure })
                  .pipe(
                    Effect.catchCause((recordCause) =>
                      Effect.logWarning(
                        "Could not record a run start retry",
                        { runId },
                        recordCause,
                      ).pipe(Effect.as({ attempt: effect.attemptCount })),
                    ),
                  );
                if (retry === "exhausted") {
                  const message = ProviderTurnStartService.startFailureMessage(failure);
                  const reporting = Option.getOrElse(
                    yield* Effect.serviceOption(ErrorReporting.ErrorReporting),
                    () => ErrorReporting.disabled,
                  );
                  reporting.report({
                    kind: "run-start-retry-exhausted",
                    level: "error",
                    message: `Turn start failed after exhausting retries on thread ${effect.threadId}: ${message}`,
                    fingerprint: ["run-start-retry-exhausted"],
                    tags: {
                      threadId: effect.threadId,
                      runId,
                    },
                  });
                  return yield* providerTurnStart.failStartingRun({
                    ...ids,
                    message,
                  });
                }
                // The failure just recorded may have opened the breaker: refuse the
                // re-enqueue instead of spending another start on a saturated host.
                const breakerState = yield* Ref.get(startBreaker);
                if (isStartCircuitBreakerOpen(breakerState)) {
                  const nowMs = yield* Clock.currentTimeMillis;
                  const refusal =
                    startCircuitBreakerRefusal(breakerState, readHealth(), nowMs) ??
                    "start circuit breaker open after repeated start failures";
                  return yield* new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause: refusal,
                    retryDelayMs: START_BREAKER_RETRY_DELAY_MS,
                  });
                }
                return yield* new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: failure,
                  retryDelayMs: startRetryDelayMs(retry.attempt),
                });
              }),
          ),
          Effect.catchCauseIf(
            (cause) =>
              !willRetry && !Cause.hasInterruptsOnly(cause) && !isDeferredExecutionFailure(cause),
            (cause) =>
              logFailure("Error")(
                "Last run start attempt failed",
                { effectId: effect.id, effectType: effect.request.type, runId },
                cause,
              ).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
                    if (!ProviderTurnStartService.isProviderTurnStartError(failure)) {
                      return Effect.failCause(cause);
                    }
                    const message = ProviderTurnStartService.startFailureMessage(failure).trim();
                    const settle = (
                      attemptId: NonNullable<typeof failure.attemptId>,
                      rootNodeId: NonNullable<typeof failure.rootNodeId>,
                    ) =>
                      providerTurnStart.failStartingRun({
                        threadId: effect.threadId,
                        runId,
                        attemptId,
                        rootNodeId,
                        // The cause's text tells a removed or disabled instance apart from a plain failure.
                        ...(message === "" ? {} : { message }),
                      });
                    if (failure.attemptId !== undefined && failure.rootNodeId !== undefined) {
                      return settle(failure.attemptId, failure.rootNodeId);
                    }
                    // The start hung before its attempt was captured, so the failure carries no
                    // ids. The durable run does: settle by those ids when it is still starting,
                    // instead of leaving retry ownership to loop on a run nobody settles.
                    return Effect.gen(function* () {
                      const run = yield* projectionStore.getRun(effect.threadId, runId);
                      if (
                        run?.status !== "starting" ||
                        run.activeAttemptId == null ||
                        run.rootNodeId == null
                      ) {
                        return yield* Effect.failCause(cause);
                      }
                      return yield* settle(run.activeAttemptId, run.rootNodeId);
                    });
                  }),
                ),
              ),
          ),
        );
    }, Effect.scoped);
    const failUnreleasedHandoff = Effect.fn("OrchestrationEffectExecutorV2.failUnreleasedHandoff")(
      function* (
        threadId: ThreadId,
        run: OrchestrationV2Run | undefined,
        cause: unknown,
        unreleasedProviderThread?: OrchestrationV2ProviderThread,
      ) {
        const attemptId = run?.activeAttemptId;
        const rootNodeId = run?.rootNodeId;
        if (run?.status !== "starting" || attemptId == null || rootNodeId == null) return;
        yield* Effect.logWarning("Provider account handoff could not release the source thread", {
          runId: run.id,
          cause,
        });
        yield* providerTurnStart.failStartingRun({
          threadId,
          runId: run.id,
          attemptId,
          rootNodeId,
          message:
            "The previous provider did not release this conversation. Wait a moment and try again.",
          ...(unreleasedProviderThread === undefined ? {} : { unreleasedProviderThread }),
        });
      },
    );
    return OrchestrationEffectExecutorV2.of({
      freeStartSlots,
      execute: Effect.fn("OrchestrationEffectExecutorV2.execute")(function (effect, options) {
        const willRetry = options?.willRetry ?? false;
        switch (effect.request.type) {
          case "provider-runtime.continue": {
            const sourceRunId = effect.request.sourceRunId;
            return continueRestartedRun({
              threadId: effect.threadId,
              sourceRunId,
              ...(effect.request.processLossCount === undefined
                ? {}
                : { processLossCount: effect.request.processLossCount }),
              ...(effect.request.unheldQueuedRunIds === undefined
                ? {}
                : { unheldQueuedRunIds: effect.request.unheldQueuedRunIds }),
              ...(effect.request.cause === undefined ? {} : { cause: effect.request.cause }),
            }).pipe(
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.provideService(ServerSettings.ServerSettingsService, settings),
              Effect.tapError(() =>
                willRetry
                  ? Effect.void
                  : threads.recoverDelegatedTask(effect.threadId, { sourceRunId }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.detach": {
            const { handoffRunId } = effect.request;
            const detach = providerSessions.detach({
              providerSessionId: effect.request.providerSessionId,
              threadId: effect.threadId,
              ...(effect.request.detail === undefined ? {} : { detail: effect.request.detail }),
              ...(effect.request.revokeMcpCredential === undefined
                ? {}
                : { revokeMcpCredential: effect.request.revokeMcpCredential }),
              ...(effect.request.handoffProviderThread === undefined
                ? {}
                : { handoffProviderThread: effect.request.handoffProviderThread }),
            });
            return Effect.gen(function* () {
              if (handoffRunId === undefined) return yield* detach;
              const run = yield* projectionStore.getRun(effect.threadId, handoffRunId);
              if (run?.status !== "starting") return;
              yield* detach.pipe(
                Effect.catch((cause) => failUnreleasedHandoff(effect.threadId, run, cause)),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "provider-session.apply-model-selection":
            return providerTurnControl
              .applyModelSelection({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                modelSelection: effect.request.modelSelection,
              })
              .pipe(
                Effect.mapError((cause) =>
                  isOrchestrationEffectExecutionError(cause)
                    ? cause
                    : new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                ),
              );
          case "provider-session.apply-thread-title":
            return providerTurnControl
              .applyThreadTitle({ threadId: effect.threadId, title: effect.request.title })
              .pipe(
                Effect.mapError((cause) =>
                  isOrchestrationEffectExecutionError(cause)
                    ? cause
                    : new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                ),
              );
          case "provider-turn.start":
            return startRun(effect, effect.request.runId, willRetry, options?.launchSlot).pipe(
              Effect.mapError((cause) =>
                isOrchestrationEffectExecutionError(cause)
                  ? cause
                  : new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
              ),
            );
          case "provider-turn.interrupt": {
            const request = effect.request;
            return providerTurnControl
              .interrupt({
                threadId: effect.threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                ...(request.subagent === undefined
                  ? {}
                  : {
                      subagent: {
                        ...request.subagent,
                        requestedAt: DateTime.makeUnsafe(effect.createdAt),
                      },
                    }),
              })
              .pipe(
                Effect.tapError((cause) =>
                  request.subagent === undefined
                    ? Effect.void
                    : Effect.logWarning("orchestration-v2.subagent-stop-failed", {
                        effectId: effect.id,
                        cause,
                      }),
                ),
                Effect.map((outcome) => ({ unresponsive: false, outcome }) as const),
                // Settling here would end the run while the agent may still be running; the
                // user decides with Force stop instead.
                Effect.catchIf(
                  (cause) => request.subagent === undefined && cause.unresponsive === true,
                  () => Effect.succeed({ unresponsive: true, outcome: undefined } as const),
                ),
                Effect.catchIf(
                  (cause) =>
                    request.subagent === undefined &&
                    isNonRetryableProviderTurnControlFailure(
                      request.type,
                      Cause.pretty(Cause.fail(cause)),
                    ),
                  () => Effect.succeed({ unresponsive: false, outcome: undefined } as const),
                ),
                Effect.andThen(({ unresponsive, outcome }) =>
                  unresponsive
                    ? threads.dispatch({
                        type: "thread.interrupt.unresponsive",
                        commandId: CommandId.make(`${effect.id}:unresponsive`),
                        threadId: effect.threadId,
                        providerThreadId: request.providerThreadId,
                        providerTurnId: request.providerTurnId,
                      })
                    : request.subagent !== undefined && outcome === undefined
                      ? Effect.void
                      : threads.dispatch({
                          type: "thread.background-work.settle",
                          commandId: CommandId.make(`${effect.id}:background-work-settled`),
                          ...(request.subagent === undefined || outcome === undefined
                            ? {}
                            : {
                                subagent: {
                                  id: request.subagent.id,
                                  stoppedAt: DateTime.makeUnsafe(effect.createdAt),
                                  outcome,
                                },
                              }),
                          threadId: effect.threadId,
                          providerThreadId: request.providerThreadId,
                          providerTurnId: request.providerTurnId,
                          ...(request.keepDelegatedTasks === undefined
                            ? {}
                            : { keepDelegatedTasks: request.keepDelegatedTasks }),
                        }),
                ),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: request.type,
                      cause,
                    }),
                ),
              );
          }
          case "provider-turn.steer":
            return providerTurnControl
              .steer({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                providerThreadId: effect.request.providerThreadId,
                providerTurnId: effect.request.providerTurnId,
                messageId: effect.request.messageId,
                ...(effect.request.modelSelection === undefined
                  ? {}
                  : { modelSelection: effect.request.modelSelection }),
              })
              .pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if (effect.request.type !== "provider-turn.steer") return;
                    const messageId = effect.request.messageId;
                    const projection = yield* threads.getThreadRecords(
                      effect.threadId,
                      ["messages"],
                      { messageIds: [effect.request.messageId] },
                    );
                    const message = projection.messages.find((row) => row.id === messageId);
                    if (message?.delegatedCompletion === undefined) return;
                    yield* threads.dispatch({
                      type: "notification.delivery.accept",
                      commandId: CommandId.make(`command:mailbox-accepted:${effect.id}`),
                      threadId: effect.threadId,
                      messageId: message.id,
                    });
                  }),
                ),
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    if (
                      !isProviderTurnControlError(error) ||
                      (!error.turnCompleted && !error.steerDeclined) ||
                      effect.request.type !== "provider-turn.steer"
                    ) {
                      return yield* error;
                    }
                    const projection = yield* threads.getThreadRecords(
                      effect.threadId,
                      ["messages", "runs"],
                      {
                        messageIds: [effect.request.messageId],
                        runForMessageId: effect.request.messageId,
                      },
                    );
                    const messageId = effect.request.messageId;
                    const message = projection.messages.find((item) => item.id === messageId);
                    const run = projection.runs.find((item) => item.id === message?.runId);
                    if (message === undefined || run === undefined) return yield* error;
                    // The end of the turn already requeued this steer as its own run.
                    if (run.userMessageId === message.id) return;
                    // A turn can complete while Stop is in flight. Keep the source run so the
                    // orchestrator checks its Stop marker instead of treating this as a new send.
                    yield* threads
                      .dispatch({
                        type: "message.dispatch",
                        commandId: CommandId.make(`command:steer-follow-up:${effect.id}`),
                        threadId: effect.threadId,
                        messageId: message.id,
                        steerFollowUpOfRunId: run.id,
                        ...(effect.request.steerFollowUpAfterRunOrdinal !== undefined
                          ? {
                              steerFollowUpAfterRunOrdinal:
                                effect.request.steerFollowUpAfterRunOrdinal,
                            }
                          : {}),
                        text: message.text,
                        ...(message.context ? { context: message.context } : {}),
                        attachments: message.attachments,
                        ...(error.steerDeclined && effect.request.modelSelection !== undefined
                          ? { modelSelection: effect.request.modelSelection }
                          : message.delegatedCompletion === undefined
                            ? {}
                            : { modelSelection: run.modelSelection }),
                        dispatchMode: { type: "queue_after_active" },
                        createdBy: message.createdBy,
                        creationSource: message.creationSource,
                        ...(message.delegatedCompletion === undefined
                          ? {}
                          : { delegatedCompletion: message.delegatedCompletion }),
                        ...(message.notification === undefined
                          ? {}
                          : { notification: message.notification }),
                        ...(message.scheduledTaskId === undefined
                          ? {}
                          : { scheduledTaskId: message.scheduledTaskId }),
                        ...(message.senderThreadId === undefined
                          ? {}
                          : { senderThreadId: message.senderThreadId }),
                        ...(message.linkedSender === undefined
                          ? {}
                          : { linkedSender: message.linkedSender }),
                      })
                      .pipe(
                        // A disabled instance cannot retry this completed turn; its result stands.
                        Effect.catchTags({
                          ThreadManagementProviderInstanceDisabledError: (disabledError) =>
                            Effect.logInfo(
                              "orchestration-v2.effect-worker.steer-follow-up-disabled",
                              {
                                threadId: effect.threadId,
                                messageId: message.id,
                                projectId: disabledError.projectId,
                                instanceId: disabledError.instanceId,
                              },
                            ),
                        }),
                      );
                  }),
                ),
                Effect.mapError((cause) =>
                  isOrchestrationEffectExecutionError(cause)
                    ? cause
                    : new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                ),
              );
          case "provider-turn.restart": {
            const { request, threadId } = effect;
            const transition = request.sessionTransition;
            return Effect.gen(function* () {
              yield* providerTurnControl.interruptAndAwaitTerminal({
                threadId,
                providerSessionId: request.providerSessionId,
                providerThreadId: request.providerThreadId,
                providerTurnId: request.providerTurnId,
                interruptedAttemptId: request.interruptedAttemptId,
                ...(transition?.type === "replace"
                  ? { replacementProviderSessionId: transition.replacementProviderSessionId }
                  : {}),
              });
              if (transition?.type === "detach") {
                yield* providerSessions.detach({
                  providerSessionId: request.providerSessionId,
                  threadId,
                  detail: "Provider thread handoff replaced this session binding.",
                });
              } else if (transition?.type === "replace") {
                const handoff = transition.handoffProviderThread;
                const released = yield* Effect.result(
                  providerSessions.detach({
                    providerSessionId: request.providerSessionId,
                    threadId,
                    detail: "Selection change requires a provider session restart.",
                    ...(handoff === undefined ? {} : { handoffProviderThread: handoff }),
                  }),
                );
                if (Result.isFailure(released)) {
                  if (handoff === undefined) return yield* released.failure;
                  const run = yield* projectionStore.getRun(threadId, request.runId);
                  return yield* failUnreleasedHandoff(threadId, run, released.failure, handoff);
                }
              }
              // Failed interruption or detach must not report the old process stopped.
              yield* startRun(effect, request.runId, willRetry, options?.launchSlot);
            }).pipe(
              Effect.mapError((cause) =>
                isOrchestrationEffectExecutionError(cause)
                  ? cause
                  : new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
              ),
            );
          }
          case "runtime-request.respond": {
            const requestId = effect.request.requestId;
            return runtimeRequests
              .respond({
                threadId: effect.threadId,
                providerSessionId: effect.request.providerSessionId,
                requestId: effect.request.requestId,
                ...(effect.request.decision === undefined
                  ? {}
                  : { decision: effect.request.decision }),
                ...(effect.request.feedback === undefined
                  ? {}
                  : { feedback: effect.request.feedback }),
                ...(effect.request.answers === undefined
                  ? {}
                  : { answers: effect.request.answers }),
              })
              .pipe(
                Effect.tapCause((cause) =>
                  willRetry || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : threads
                        .dispatch({
                          type: "runtime-request.delivery.fail",
                          commandId: CommandId.make(`${effect.commandId}:delivery-failed`),
                          threadId: effect.threadId,
                          requestId,
                        })
                        .pipe(
                          Effect.catchCause((recordCause) =>
                            Effect.logWarning("Failed to record answer delivery failure", {
                              effectId: effect.id,
                              cause: recordCause,
                            }),
                          ),
                        ),
                ),
                Effect.mapError((cause) =>
                  isOrchestrationEffectExecutionError(cause)
                    ? cause
                    : new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                ),
              );
          }
          case "provider-thread.rollback":
            return checkpointRollback
              .execute({
                threadId: effect.threadId,
                providerThreadId: effect.request.providerThreadId,
                checkpointId: effect.request.checkpointId,
                scopeId: effect.request.scopeId,
                requestId: effect.commandId,
                requestedAt: DateTime.makeUnsafe(effect.createdAt),
                ...(effect.request.restoreFiles === undefined
                  ? {}
                  : { restoreFiles: effect.request.restoreFiles }),
              })
              .pipe(
                Effect.tapCause((cause) =>
                  willRetry || Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : threads
                        .dispatch({
                          type: "checkpoint.rollback.fail",
                          commandId: CommandId.make(`${effect.commandId}:rollback-failed`),
                          threadId: effect.threadId,
                          requestId: effect.commandId,
                          message: Option.match(Cause.findErrorOption(cause), {
                            onNone: () => CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
                            onSome: CheckpointRollbackService.rollbackFailureClientMessage,
                          }),
                        })
                        .pipe(
                          Effect.catchCause((recordCause) =>
                            Effect.logWarning("Failed to record rollback failure", {
                              effectId: effect.id,
                              cause: recordCause,
                            }),
                          ),
                        ),
                ),
                Effect.mapError((cause) =>
                  isOrchestrationEffectExecutionError(cause)
                    ? cause
                    : new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                ),
              );
          case "checkpoint.capture":
            return runFinalization
              .finalize({
                threadId: effect.threadId,
                runId: effect.request.runId,
                scopeId: effect.request.scopeId,
              })
              .pipe(
                // Completion bookkeeping must survive a missed live run update, including capture retries.
                Effect.andThen(
                  threads.recoverDelegatedTask(effect.threadId, {
                    completedRunId: effect.request.runId,
                  }),
                ),
                Effect.mapError((cause) =>
                  isOrchestrationEffectExecutionError(cause)
                    ? cause
                    : new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                ),
              );
          case "scheduled-tasks.cleanup":
            return resourceCleanup.cleanupScheduledTasks(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          // Archive and delete queue this one per-thread teardown, so it also releases the
          // thread's device claims; the devices stay booted for other threads.
          case "terminal.cleanup":
            return Effect.partition(
              [
                resourceCleanup.cleanupTerminals(effect.threadId),
                resourceCleanup.cleanupDevices(effect.threadId),
              ],
              (cleanup) => cleanup,
            ).pipe(
              Effect.flatMap(([, [failure]]) =>
                failure === undefined ? Effect.void : Effect.fail(failure),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "preview.cleanup":
            return resourceCleanup.cleanupPreviews(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "attachment.cleanup": {
            const request = effect.request;
            return Effect.gen(function* () {
              // Another message or answer may share the file, or a stale queued edit may restore it.
              const referenced = new Set(
                request.skipReferenced
                  ? yield* projectionStore.getThreadAttachmentIds(effect.threadId, {
                      includeShownByLiveFork: true,
                    })
                  : [],
              );
              yield* resourceCleanup.cleanupAttachments(
                request.attachmentIds.filter((id) => !referenced.has(id)),
              );
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          }
          case "thread-content.purge":
            return projectionMaintenance.purgeDeletedThread(effect.threadId).pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "thread-title.generate":
            return threadTitleRegeneration
              .execute({
                threadId: effect.threadId,
                requestId: effect.commandId,
                kind: effect.request.kind,
              })
              .pipe(
                Effect.mapError((cause) =>
                  isOrchestrationEffectExecutionError(cause)
                    ? cause
                    : new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                ),
              );
          case "run.start-failure.report":
            return reportUnstartedSend({
              threadId: effect.threadId,
              runId: effect.request.runId,
            }).pipe(
              Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "queue.job-results-start":
            return threads.startQueuedRuns(effect.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "queue.failure-retry":
            return threads.retryFailureHold(effect.threadId, effect.request.failedRunId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "queue.failure-continue":
            return threads.retryFailureContinue(effect.threadId, effect.request.failedRunId).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause,
                  }),
              ),
            );
          case "delegated-tasks.stop":
            return threads
              .stopDelegatedTasks({
                threadId: effect.threadId,
                commandId: effect.commandId,
                reason: effect.request.reason,
              })
              .pipe(
                Effect.mapError((cause) =>
                  isOrchestrationEffectExecutionError(cause)
                    ? cause
                    : new OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause,
                      }),
                ),
              );
        }
      }),
    });
  });
  return Layer.effect(OrchestrationEffectExecutorV2, make);
};

export const layerExecutor = layerExecutorWithOptions();

const retryDelayMs = (effect: EffectOutbox.OrchestrationEffectV2, cause: Cause.Cause<unknown>) => {
  const requested = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (isOrchestrationEffectExecutionError(requested) && requested.retryDelayMs !== undefined) {
    return requested.retryDelayMs;
  }
  // A provider start that fails transiently, as when the service manager agents launch under
  // restarts, needs seconds to clear, not the milliseconds other effects retry in.
  return effect.request.type === "provider-turn.start" && startNeedsAWait(requested)
    ? startRetryDelayMs(effect.attemptCount)
    : Math.min(30_000, 100 * 2 ** Math.max(0, effect.attemptCount - 1));
};

// A running effect blocks later work on its thread and its lease is never reclaimed in-process,
// so a stop that hangs must give up and fall through to the normal retry/fail path.
const DELEGATED_TASKS_STOP_TIMEOUT = Duration.seconds(30);
// Outer guard past the turn start's own 120 s bound: a start that never answers must
// fall through to the retry/fail path instead of holding its thread forever.
const TURN_START_EXECUTION_TIMEOUT = Duration.seconds(150);

const boundExecution =
  (effect: EffectOutbox.OrchestrationEffectV2) =>
  (execution: Effect.Effect<void, OrchestrationEffectExecutionError>) => {
    const timeout =
      effect.request.type === "delegated-tasks.stop"
        ? DELEGATED_TASKS_STOP_TIMEOUT
        : effect.request.type === "provider-turn.start" ||
            effect.request.type === "provider-turn.restart"
          ? TURN_START_EXECUTION_TIMEOUT
          : undefined;
    return timeout === undefined
      ? execution
      : execution.pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: `Timed out after ${Duration.format(timeout)}.`,
                }),
              ),
          }),
        );
  };

export class OrchestrationEffectWorkerError extends Schema.TaggedError<OrchestrationEffectWorkerError>()(
  "OrchestrationEffectWorkerError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectWorkerError = Schema.is(OrchestrationEffectWorkerError);

const SQLITE_FULL = 13;

// Only the claiming worker settles its row, and a running row blocks every later effect on its
// thread until the server restarts. onError masks interruption, so retries must restore it.
const isLocked = ({ cause }: EffectOutbox.EffectOutboxError) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";
const isLockedOrFull = (error: EffectOutbox.EffectOutboxError) =>
  isLocked(error) ||
  (SqlError.isSqlError(error.cause) &&
    Predicate.hasProperty(error.cause.reason.cause, "errcode") &&
    error.cause.reason.cause.errcode === SQLITE_FULL);
const settlementRetrySchedule = Schedule.spaced(Duration.millis(100));
const retryWhile =
  (waitsOut: (error: EffectOutbox.EffectOutboxError) => boolean) =>
  <A>(settlement: Effect.Effect<A, EffectOutbox.EffectOutboxError>) =>
    Effect.interruptible(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- an unsettled row blocks its thread until restart, so this waits out the lock or the full disk
      Effect.retry(settlement, { schedule: settlementRetrySchedule, while: waitsOut }),
    );
const retryWhileLocked = retryWhile(isLocked);
const retryWhileLockedOrFull = retryWhile(isLockedOrFull);

type ClaimFilter = Omit<
  Parameters<EffectOutbox.EffectOutboxV2Shape["claimNext"]>[0],
  "workerId"
> & {
  readonly launchSlot?: LaunchSlot | undefined;
};

export interface OrchestrationEffectWorkerV2Shape {
  readonly awaitStartRoom?: Effect.Effect<void>;
  readonly wakeDeferredStarts?: Effect.Effect<void>;
  readonly awaitWork: (lane: EffectOutbox.EffectLane) => Effect.Effect<void>;
  readonly runOnce: (
    input?: Omit<ClaimFilter, "excludeRestartContinuations">,
  ) => Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly runRecoveryOnce: Effect.Effect<boolean, OrchestrationEffectWorkerError>;
  readonly nextClaimableAt: (
    input?: EffectOutbox.ClaimOptions,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, OrchestrationEffectWorkerError>;
  readonly drain: (maxEffects?: number) => Effect.Effect<number, OrchestrationEffectWorkerError>;
}

export class OrchestrationEffectWorkerV2 extends Context.Service<
  OrchestrationEffectWorkerV2,
  OrchestrationEffectWorkerV2Shape
>()("t3/orchestration-v2/EffectWorker/OrchestrationEffectWorkerV2") {}

export interface OrchestrationEffectWorkerOptions {
  readonly workerId?: string;
  readonly maxAttempts?: number;
}

export const layerWithOptions = (
  options: OrchestrationEffectWorkerOptions = {},
): Layer.Layer<
  OrchestrationEffectWorkerV2,
  never,
  EffectOutbox.EffectOutboxV2 | OrchestrationEffectExecutorV2
> =>
  Layer.effect(
    OrchestrationEffectWorkerV2,
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const executor = yield* OrchestrationEffectExecutorV2;
      const workerId = options.workerId ?? `orchestration-v2:${process.pid}`;
      const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
      // Scan once after restart. New deferrals rearm the probe after committing their retry.
      let probeNeeded = true;
      const wasCancelled = (effectId: string) =>
        outbox.get(effectId).pipe(
          Effect.map(
            Option.match({
              onNone: () => false,
              onSome: (effect) => effect.status === "cancelled",
            }),
          ),
        );
      const requeueClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : outbox
              .retry({
                effectId: effect.id,
                workerId,
                error: `Worker failed before settling the claimed effect: ${Cause.pretty(cause)}`,
                delayMs: 0,
              })
              .pipe(
                retryWhileLockedOrFull,
                Effect.flatMap((requeued) =>
                  requeued
                    ? Effect.logWarning("Requeued effect after unexpected worker failure", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      })
                    : Effect.logWarning("Could not requeue effect after worker lost its lease", {
                        effectId: effect.id,
                        effectType: effect.request.type,
                      }),
                ),
                Effect.catchCause((requeueCause) =>
                  Effect.logError("Failed to requeue effect after unexpected worker failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                    error: Cause.pretty(requeueCause),
                  }),
                ),
              );
      const terminalizeClaim = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return outbox
          .fail({
            effectId: effect.id,
            workerId,
            error: `Worker failed to settle a process-bound effect after execution started: ${Cause.pretty(cause)}`,
          })
          .pipe(
            retryWhileLockedOrFull,
            Effect.flatMap((failed) =>
              failed
                ? Effect.logError("Terminalized process-bound effect after settlement failure", {
                    effectId: effect.id,
                    effectType: effect.request.type,
                  })
                : Effect.logWarning(
                    "Could not terminalize process-bound effect after worker lost its lease",
                    {
                      effectId: effect.id,
                      effectType: effect.request.type,
                    },
                  ),
            ),
            Effect.catchCause((failCause) =>
              Effect.logError(
                "Failed to terminalize process-bound effect after settlement failure",
                {
                  effectId: effect.id,
                  effectType: effect.request.type,
                  error: Cause.pretty(failCause),
                },
              ),
            ),
          );
      };
      const recoverPostSuccessSettlement = (
        effect: EffectOutbox.OrchestrationEffectV2,
        cause: Cause.Cause<unknown>,
      ) =>
        EffectOutbox.REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.some(
          (effectType) => effectType === effect.request.type,
        )
          ? requeueClaim(effect, cause)
          : terminalizeClaim(effect, cause);

      // The worker probes for work repeatedly, including when the outbox is empty.
      const runOnce = Effect.fnUntraced(
        function* ({ launchSlot, ...filter }: ClaimFilter = {}) {
          const claimExit = yield* Effect.exit(outbox.claimNext({ workerId, ...filter }));
          yield* increment(orchestrationEffectClaimsTotal, {
            result: Exit.isFailure(claimExit)
              ? "error"
              : Option.isNone(claimExit.value)
                ? "empty"
                : "claimed",
          });
          if (Exit.isFailure(claimExit)) return yield* Effect.failCause(claimExit.cause);
          const claimed = claimExit.value;
          if (Option.isNone(claimed)) {
            return false;
          }
          const effect = claimed.value;
          // Arm cancellation before rereading durable state to close the read-to-registration race.
          const cancellation = outbox
            .awaitCancellation(effect.id)
            .pipe(Effect.as("cancelled" as const));
          const cancelledBeforeExecution = yield* Effect.gen(function* () {
            const claimedAt = DateTime.toEpochMillis(yield* DateTime.now);
            const eligibleAt = Math.max(
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.createdAt)),
              DateTime.toEpochMillis(DateTime.makeUnsafe(effect.availableAt)),
            );
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationEffectQueueWait,
                metricAttributes({ effect_type: effect.request.type }),
              ),
              Duration.millis(Math.max(0, claimedAt - eligibleAt)),
            );
            // Recheck durable cancellation after registering the Deferred; cancellation may have committed after claim.
            if (yield* wasCancelled(effect.id)) {
              yield* outbox.clearCancellation(effect.id);
              return true;
            }
            return false;
          }).pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (cancelledBeforeExecution) return true;

          const slot =
            launchSlot &&
            effect.request.type === "provider-turn.start" &&
            effect.attemptCount === 1 &&
            effect.commandId === `command:restart-resend:${effect.request.runId}`
              ? {
                  ...launchSlot,
                  setResendWaiting: (waiting: boolean) =>
                    // Holds a launch slot, so it does not wait for disk space.
                    retryWhileLocked(
                      outbox.setResendWaiting({ effectId: effect.id, workerId, waiting }),
                    ),
                }
              : launchSlot;
          const execution = executor
            .execute(effect, {
              willRetry: effect.attemptCount < maxAttempts,
              ...(slot && { launchSlot: slot }),
            })
            .pipe(boundExecution(effect), Effect.as("executed" as const));
          const exit = yield* Effect.exit(Effect.raceFirst(execution, cancellation)).pipe(
            Effect.ensuring(outbox.clearCancellation(effect.id)),
          );
          if (Exit.isSuccess(exit) && exit.value === "cancelled") {
            return true;
          }
          if (Exit.isSuccess(exit)) {
            return yield* Effect.gen(function* () {
              const completed = yield* outbox.succeed({ effectId: effect.id, workerId });
              if (!completed) {
                if (yield* wasCancelled(effect.id)) return true;
                return yield* new OrchestrationEffectWorkerError({
                  operation: "complete",
                  effectId: effect.id,
                  cause: "The worker no longer owns the effect lease.",
                });
              }
              return true;
            }).pipe(Effect.onError((cause) => recoverPostSuccessSettlement(effect, cause)));
          }

          const error = Cause.pretty(exit.cause);
          const deferred = isDeferredExecutionFailure(exit.cause);
          const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          const roomRetry =
            deferred && isOrchestrationEffectExecutionError(failure)
              ? failure.roomRetry
              : undefined;
          const nonRetryable =
            !deferred && isNonRetryableProviderTurnControlFailure(effect.request.type, error);
          if (deferred) {
            // Intentional deferral (e.g. wake-burst pacing) already logged at the gate.
          } else if (effect.request.type !== "provider-runtime.continue") {
            yield* logFailure("Warning")("Orchestration effect execution failed", {
              effectId: effect.id,
              effectType: effect.request.type,
              attemptCount: effect.attemptCount,
              nonRetryable,
              error,
            });
          } else if (!Cause.hasInterruptsOnly(exit.cause)) {
            const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
            yield* Effect.logWarning("orchestration-v2.restart-continuation.failed", {
              effectId: effect.id,
              threadId: effect.threadId,
              sourceRunId: effect.request.sourceRunId,
              errorTag:
                failure?.cause == null ? causeErrorTag(exit.cause) : errorTag(failure.cause),
              attemptCount: effect.attemptCount,
              willRetry: effect.attemptCount < maxAttempts,
            });
          }
          const updated = nonRetryable
            ? yield* outbox
                .succeed({ effectId: effect.id, workerId })
                .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
            : !deferred &&
                effect.attemptCount >= maxAttempts &&
                (!ownsStartingRun(effect.request) ||
                  cannotSettleRun(exit.cause) ||
                  startFailureWithoutAttemptIds(exit.cause))
              ? yield* outbox
                  .fail({ effectId: effect.id, workerId, error })
                  .pipe(Effect.onError((cause) => terminalizeClaim(effect, cause)))
              : yield* outbox
                  .retry({
                    effectId: effect.id,
                    workerId,
                    error: roomRetry ?? error,
                    delayMs: retryDelayMs(effect, exit.cause),
                    preserveAttemptCount: deferred,
                  })
                  .pipe(Effect.onError((cause) => requeueClaim(effect, cause)));
          if (updated && roomRetry) probeNeeded = true;
          if (!updated) {
            if (yield* wasCancelled(effect.id)) return true;
            return yield* new OrchestrationEffectWorkerError({
              operation: "reschedule",
              effectId: effect.id,
              cause: "The worker no longer owns the effect lease.",
            });
          }
          return true;
        },
        (effect, _filter?: ClaimFilter) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isOrchestrationEffectWorkerError(cause)
                ? cause
                : new OrchestrationEffectWorkerError({ operation: "run", cause }),
            ),
          ),
      );

      return OrchestrationEffectWorkerV2.of({
        ...(outbox.awaitStartRoom ? { awaitStartRoom: outbox.awaitStartRoom } : {}),
        wakeDeferredStarts: Effect.gen(function* () {
          if (!probeNeeded || !executor.freeStartSlots) return;
          probeNeeded = false;
          if (!(yield* outbox.hasDeferredStarts)) return;
          probeNeeded = true;
          const slots = yield* executor.freeStartSlots;
          if (slots > 0) yield* outbox.wakeDeferredStarts(slots);
        }).pipe(
          Effect.catch((cause) => {
            probeNeeded = true;
            return Effect.logWarning("Unable to wake deferred starts", cause);
          }),
        ),
        awaitWork: outbox.awaitAvailable,
        runOnce,
        runRecoveryOnce: runOnce({ excludeRestartContinuations: true }),
        // Idle workers poll this; a span per poll would bury useful traces.
        nextClaimableAt: Effect.fnUntraced(
          function* (input) {
            return yield* outbox.nextClaimableAt(input);
          },
          Effect.mapError(
            (cause) =>
              new OrchestrationEffectWorkerError({
                operation: "next-claimable",
                cause,
              }),
          ),
        ),
        drain: Effect.fn("EffectWorker.drain")(function* (maxEffects = Number.MAX_SAFE_INTEGER) {
          let completed = 0;
          while (completed < maxEffects && (yield* runOnce())) {
            completed += 1;
          }
          return completed;
        }),
      });
    }),
  );

export const layer = layerWithOptions();

export interface OrchestrationEffectLaneOptions {
  readonly concurrency: number;
  readonly hardCap: number;
  readonly slotWait: Duration.Duration;
}

export interface OrchestrationEffectDaemonOptions {
  readonly livenessPollIntervalMs?: number;
  readonly lanes?: Partial<
    Record<EffectOutbox.EffectLane, Partial<OrchestrationEffectLaneOptions>>
  >;
}

const DEFAULT_EFFECT_LANE_OPTIONS: Record<EffectOutbox.EffectLane, OrchestrationEffectLaneOptions> =
  {
    control: { concurrency: 8, hardCap: 16, slotWait: Duration.seconds(30) },
    // A provider request can hang indefinitely; release the soft slot sooner while the hard
    // cap bounds this lane's in-flight executions.
    turns: { concurrency: 20, hardCap: 64, slotWait: Duration.seconds(10) },
    // Equal caps keep at most three generations running even after their slots time out.
    titles: { concurrency: 3, hardCap: 3, slotWait: Duration.seconds(30) },
    housekeeping: { concurrency: 4, hardCap: 8, slotWait: Duration.seconds(30) },
  };
const DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS = 30_000;

export const runDaemonWithOptions = (options: OrchestrationEffectDaemonOptions = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* OrchestrationEffectWorkerV2;
      const launches = Option.getOrUndefined(yield* Effect.serviceOption(DelegateLaunches));
      const scope = yield* Effect.scope;
      const requestedLivenessPollIntervalMs =
        options.livenessPollIntervalMs ?? DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;
      const livenessPollIntervalMs = Number.isFinite(requestedLivenessPollIntervalMs)
        ? Math.max(1, Math.floor(requestedLivenessPollIntervalMs))
        : DEFAULT_EFFECT_WORKER_LIVENESS_POLL_INTERVAL_MS;

      if (worker.wakeDeferredStarts) {
        // Completions wake the oldest starts immediately. Keep the timer for
        // changes to pressure and memory without a local run ending.
        const released =
          worker.awaitStartRoom?.pipe(Effect.timeoutOption("2 seconds")) ??
          Effect.sleep("2 seconds");
        yield* released.pipe(
          Effect.andThen(worker.wakeDeferredStarts),
          Effect.forever,
          Effect.forkIn(scope),
        );
      }

      // Each lane owns its own worker pool, hard fiber semaphore, and wakeup queue
      // so slow or wedged effects in one lane cannot starve control or unrelated turns.
      // Long-lived daemon loop: untraced so every worker claim starts its own span cleanly.
      const runLane = Effect.fnUntraced(function* (lane: EffectOutbox.EffectLane) {
        const override = options.lanes?.[lane];
        const config = { ...DEFAULT_EFFECT_LANE_OPTIONS[lane], ...override };
        const hardSemaphore = yield* Semaphore.make(config.hardCap);
        // Parked starts keep a hard permit. Leave room for other providers and a foreground turn.
        const delegateFilter = Effect.fnUntraced(function* (free: number) {
          if (lane !== "turns" || config.hardCap <= 1) return;
          if (free <= 1) return "foreground" as const;
          if (free === 2 && config.hardCap > 2) return launches ? yield* launches.quotaBlocks : [];
        });
        let inFlight = 0;

        const runWorker = Effect.gen(function* () {
          while (true) {
            // Masked so the permit always passes to the forked attempt, which releases it on exit.
            const outcome = yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                yield* restore(hardSemaphore.take(1));
                const free = config.hardCap - inFlight;
                inFlight++;
                const slot = yield* Deferred.make<"worked" | "idle" | "failed">();
                yield* restore(
                  worker
                    .runOnce({
                      lane,
                      delegateFilter: yield* delegateFilter(free),
                      launchSlot:
                        lane === "turns"
                          ? {
                              capacity: Math.max(
                                1,
                                Math.min(config.concurrency, config.hardCap) - 1,
                              ),
                              release: Deferred.succeed(slot, "worked"),
                            }
                          : undefined,
                    })
                    .pipe(
                      Effect.map((worked) => (worked ? ("worked" as const) : ("idle" as const))),
                      Effect.catchCause((cause) =>
                        Effect.logWarning("Orchestration effect worker failed", cause).pipe(
                          Effect.as("failed" as const),
                        ),
                      ),
                    ),
                ).pipe(
                  Effect.onExit((exit) => {
                    inFlight--;
                    return hardSemaphore
                      .release(1)
                      .pipe(
                        Effect.andThen(
                          Deferred.succeed(slot, Exit.isSuccess(exit) ? exit.value : "idle"),
                        ),
                      );
                  }),
                  Effect.forkIn(scope),
                );
                // After this wait the slot claims other work while the execution keeps its running
                // row (which blocks its own thread) and settles it later.
                return yield* restore(
                  Deferred.await(slot).pipe(
                    Effect.timeoutOption(config.slotWait),
                    Effect.map(Option.getOrElse(() => "worked" as const)),
                  ),
                );
              }),
            );

            if (outcome === "worked") {
              yield* Effect.yieldNow;
              continue;
            }
            if (outcome === "failed") {
              // Failed claims can leave overdue rows; cool off instead of rescheduling at the one-millisecond floor.
              yield* Effect.sleep(Duration.millis(Math.min(1_000, livenessPollIntervalMs)));
              continue;
            }

            const nextClaimableAt = yield* worker
              .nextClaimableAt({
                lane,
                delegateFilter: yield* delegateFilter(config.hardCap - inFlight),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "Failed to read the next orchestration effect deadline",
                    cause,
                  ).pipe(Effect.as(Option.none<DateTime.Utc>())),
                ),
              );
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            const sleepMs = Option.match(nextClaimableAt, {
              onNone: () => livenessPollIntervalMs,
              onSome: (availableAt) => {
                const untilAvailable = DateTime.toEpochMillis(availableAt) - now;
                return Math.min(livenessPollIntervalMs, untilAvailable > 0 ? untilAvailable : 25);
              },
            });
            yield* Effect.raceFirst(
              worker.awaitWork(lane).pipe(Effect.as("notified" as const)),
              Effect.sleep(Duration.millis(sleepMs)).pipe(Effect.as("scheduled" as const)),
            );
          }
        });

        return yield* Effect.all(
          Array.from({ length: config.concurrency }, () => runWorker),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      });

      return yield* Effect.forEach(EffectOutbox.EFFECT_LANES, runLane, {
        concurrency: "unbounded",
        discard: true,
      });
    }),
  );

export const runDaemon = runDaemonWithOptions();

/**
 * A start whose row is older than this, whose attempt still has no provider turn, and whose
 * row has stopped being updated has stopped making progress. Twenty minutes is far past the
 * 120 s start timeout and the bounded start-retry delays, so a live start never reaches it.
 * A start still cycling through those retries is requeued instead (see the active window).
 */
const STALE_START_AFTER = Duration.minutes(20);
/**
 * A stale start whose row was still updated within this window is cycling through deferral
 * retries (pressure retries at most 4 minutes out, breaker refusals every minute), not
 * wedged: the sweeper restarts its age window instead of failing the run.
 */
const STALE_START_ACTIVE_WINDOW_MS = 10 * 60_000;
const STALE_START_SWEEP_INTERVAL = Duration.minutes(1);
const STALE_START_MESSAGE =
  "T3 Code gave up starting this turn after it stopped making progress. Send the message again; if it keeps failing, check the server logs.";

/**
 * Fails starting runs whose start effect stopped progressing, then terminalizes the row so
 * queued runs behind it can proceed. Runs that already left `starting` are left alone: their
 * start effect may still be settling normally. A wedged worker loop cannot starve this sweep,
 * which runs on its own parked fiber.
 */
export const sweepStaleStarts = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const providerTurnStart = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const beforeIso = DateTime.formatIso(
    DateTime.subtractDuration(yield* DateTime.now, STALE_START_AFTER),
  );
  const stale = yield* outbox.listStaleStartEffects({ beforeIso });
  for (const effect of stale) {
    // The listing only returns start/restart rows, both of which carry the run id.
    const request = effect.request;
    if (request.type !== "provider-turn.start" && request.type !== "provider-turn.restart") {
      continue;
    }
    const runId = request.runId;
    yield* Effect.gen(function* () {
      const context = yield* projectionStore.getTurnStartContext(effect.threadId, runId);
      const run = context.runs.find((candidate) => candidate.id === runId);
      if (run !== undefined && run.status !== "starting") return;
      // A start can retry for a long time without progress: breaker refusals re-enter every
      // minute with the attempt still pending and no provider turn assigned. Only an attempt
      // that left pending or holds a provider turn counts as progress worth waiting for.
      const attempt =
        run?.activeAttemptId !== null && run?.activeAttemptId !== undefined
          ? context.attempts.find((candidate) => candidate.id === run.activeAttemptId)
          : undefined;
      if (
        attempt !== undefined &&
        (attempt.status !== "pending" || attempt.providerTurnId !== null)
      ) {
        return;
      }
      // Still cycling through deferral retries (the row's own retry scheduling keeps
      // updating it): restart the age window so the turn starts by itself when load
      // settles, instead of failing a message the person would have to resend.
      const updatedMs = Date.parse(effect.updatedAt);
      if (
        run !== undefined &&
        Number.isFinite(updatedMs) &&
        (yield* DateTime.now).pipe(DateTime.toEpochMillis) - updatedMs <
          STALE_START_ACTIVE_WINDOW_MS
      ) {
        const refreshed = yield* outbox.refreshStaleStartEffect({
          effectId: effect.id,
          beforeIso,
        });
        if (refreshed) {
          yield* Effect.logWarning("Requeued actively retrying stale start", {
            effectId: effect.id,
            threadId: effect.threadId,
            runId,
            attemptCount: effect.attemptCount,
          });
        }
        // A worker can claim or settle the row between listing and refresh.
        // A missed refresh must never fail that worker's run.
        return;
      }
      if (run !== undefined && run.activeAttemptId !== null && run.rootNodeId !== null) {
        yield* providerTurnStart.failStartingRun({
          threadId: effect.threadId,
          runId,
          attemptId: run.activeAttemptId,
          rootNodeId: run.rootNodeId,
          message: STALE_START_MESSAGE,
        });
      }
      const terminalized = yield* outbox.terminalizeStaleStartEffect({
        effectId: effect.id,
        beforeIso,
        error: `Stale provider turn start swept after ${Duration.format(STALE_START_AFTER)} without progress.`,
      });
      if (terminalized) {
        yield* Effect.logWarning("Swept stale provider turn start", {
          effectId: effect.id,
          threadId: effect.threadId,
          runId,
          runStatus: run?.status ?? "missing",
          attemptCount: effect.attemptCount,
        });
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to sweep stale provider turn start", {
          effectId: effect.id,
          cause,
        }),
      ),
    );
  }
});

const SILENT_RUNNING_AFTER = Duration.minutes(30);

// The session watch needs a provider turn. Without one or any post-start activity,
// a deterministic interrupt lets the queue advance once.
export const sweepSilentRunningRuns = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const startedBeforeIso = DateTime.formatIso(DateTime.subtractDuration(now, SILENT_RUNNING_AFTER));
  const candidates = yield* projectionStore.listRunningRunRefs({ startedBeforeIso });
  for (const { threadId, runId } of candidates) {
    yield* Effect.gen(function* () {
      const { runs, attempts, turnItems } = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "attempts", "turnItems"],
        { turnItemRunIds: [runId] },
      );
      const run = runs.find((candidate) => candidate.id === runId);
      if (run === undefined || run.status !== "running" || run.startedAt === null) return;
      const attempt =
        run.activeAttemptId === null
          ? undefined
          : attempts.find((candidate) => candidate.id === run.activeAttemptId);
      if (attempt === undefined || attempt.providerTurnId !== null) return;
      const startedMs = DateTime.toEpochMillis(run.startedAt);
      if (turnItems.some((item) => DateTime.toEpochMillis(item.updatedAt) > startedMs)) return;
      yield* threads.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`command:system:silent-running-recovery:${run.id}`),
        threadId,
        runId: run.id,
        reason:
          "Provider turn never produced output; automatic recovery interrupted the silent run.",
      });
      yield* Effect.logWarning("Recovered silent running orphan", { threadId, runId });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to recover silent running orphan", { threadId, runId, cause }),
      ),
    );
  }
});

export const layerStaleStartSweeper = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* forkParked(
      sweepStaleStarts.pipe(
        Effect.catchCause((cause) => Effect.logWarning("Stale start sweep failed", { cause })),
        Effect.repeat(Schedule.spaced(STALE_START_SWEEP_INTERVAL)),
      ),
    );
    yield* forkParked(
      sweepSilentRunningRuns.pipe(
        Effect.catchCause((cause) => Effect.logWarning("Silent running sweep failed", { cause })),
        Effect.repeat(Schedule.spaced(STALE_START_SWEEP_INTERVAL)),
      ),
    );
  }),
);
