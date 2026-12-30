import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";

import type { HostHealth } from "./hostHealth.ts";

export interface WakeBurstLimiterConfig {
  /** One-minute load/CPU ratio above which automatic wakes are paced (strictly greater). */
  readonly highLoadPerCpu: number;
  /** Load/CPU ratio at or above which tighter host-wide caps apply (also when host is saturated). */
  readonly severeLoadPerCpu: number;
  /** Maximum distinct other threads one sender thread may start per host within windowMs while load/CPU > highLoadPerCpu. */
  readonly maxOtherThreadsPerSenderPerWindow: number;
  /** Maximum concurrent automatic wake starts when load/CPU > highLoadPerCpu. */
  readonly maxConcurrentHighLoad: number;
  /** Maximum concurrent automatic wake starts under severe load or saturated host health. */
  readonly maxConcurrentSevereLoad: number;
  /** Maximum admitted automatic wakes host-wide per sliding window under high load. */
  readonly maxPerMinuteHighLoad: number;
  /** Maximum admitted automatic wakes host-wide per sliding window under severe load. */
  readonly maxPerMinuteSevereLoad: number;
  /** Sliding window duration in milliseconds. */
  readonly windowMs: number;
  /** Spacing between staggered deferred wakes in milliseconds. */
  readonly paceIntervalMs: number;
  /** Upper bound on a single deferral delay in milliseconds. */
  readonly maxDeferDelayMs: number;
}

export const DEFAULT_WAKE_BURST_LIMITER_CONFIG: WakeBurstLimiterConfig = {
  highLoadPerCpu: 1.0,
  severeLoadPerCpu: 2.5,
  maxOtherThreadsPerSenderPerWindow: 3,
  maxConcurrentHighLoad: 3,
  maxConcurrentSevereLoad: 2,
  maxPerMinuteHighLoad: 6,
  maxPerMinuteSevereLoad: 3,
  windowMs: 60_000,
  paceIntervalMs: 5_000,
  maxDeferDelayMs: 60_000,
};

export interface SenderTargetWake {
  readonly targetThreadId: ThreadId;
  readonly timestampMs: number;
}

export interface WakeBurstLimiterState {
  readonly inFlight: number;
  readonly recentWakeTimestampsMs: ReadonlyArray<number>;
  readonly recentBySender: ReadonlyMap<string, ReadonlyArray<SenderTargetWake>>;
  readonly nextPacedSlotMs: number;
}

export const initialWakeBurstLimiterState: WakeBurstLimiterState = {
  inFlight: 0,
  recentWakeTimestampsMs: [],
  recentBySender: new Map(),
  nextPacedSlotMs: 0,
};

export interface WakeBurstTarget {
  readonly targetThreadId: ThreadId;
  /** Sender identity (local thread, linked environment thread, scheduled task, or system). */
  readonly senderKey: string;
  /** True when the sender is waking a different thread (counts toward the per-sender other-threads cap). */
  readonly isOtherThread: boolean;
  /**
   * True for a pinned or recently human-driven target thread. Priority wakes are admitted
   * past every burst cap (they still record their timestamps, so they count for later
   * non-priority wakes): a worker restart burst must never starve the thread a person
   * is actively driving behind the caps meant for discretionary wakes.
   */
  readonly priority?: boolean;
  /**
   * True when the run being woken has already waited past AGED_WAKE_PRIORITY_MS for its start.
   * Aged wakes pass the sender-thread and rate caps (a start deferred for minutes is no longer
   * a burst) but still wait behind the concurrency cap, so a saturated host keeps its bound on
   * simultaneous provider starts while no aged run starves indefinitely behind pacing.
   */
  readonly aged?: boolean;
  readonly hostHasRoom?: boolean;
}

/** How recent a human-authored message must be for its thread's wakes to count as priority. */
export const HUMAN_ACTIVE_WAKE_PRIORITY_WINDOW_MS = 12 * 60 * 60_000;

export function isPriorityWakeTarget(input: {
  readonly pinned: boolean;
  /** True when the thread is listed in the server's `startPriorityThreadIds` setting. */
  readonly listed?: boolean;
  readonly latestUserAuthoredAtMs: number | null;
  readonly nowMs: number;
}): boolean {
  if (input.pinned || input.listed === true) return true;
  if (input.latestUserAuthoredAtMs === null) return false;
  const ageMs = input.nowMs - input.latestUserAuthoredAtMs;
  return ageMs >= 0 && ageMs < HUMAN_ACTIVE_WAKE_PRIORITY_WINDOW_MS;
}

/** How long a run may wait for its start before its wake counts as aged. */
export const AGED_WAKE_PRIORITY_MS = 10 * 60_000;

/**
 * Deferred wakes retry without spending attempts, so pacing alone can starve a run for as long
 * as the host stays elevated. Once a run's start has waited past this bound it is admitted past
 * the sender and rate caps; the concurrency cap still bounds simultaneous starts.
 */
export function isAgedWakePriorityTarget(input: {
  readonly runRequestedAtMs: number | null;
  readonly nowMs: number;
}): boolean {
  if (input.runRequestedAtMs === null) return false;
  const ageMs = input.nowMs - input.runRequestedAtMs;
  return ageMs >= AGED_WAKE_PRIORITY_MS;
}

export type WakeBurstDeferReason = "sender_thread_cap" | "concurrency_cap" | "rate_cap";

export type WakeBurstAdmission =
  | {
      readonly allowed: true;
      readonly nextState: WakeBurstLimiterState;
    }
  | {
      readonly allowed: false;
      readonly reason: WakeBurstDeferReason;
      readonly retryDelayMs: number;
      readonly detail: string;
      readonly nextState: WakeBurstLimiterState;
    };

/**
 * Direct human user messages (`createdBy === "user"` without a `scheduledTaskId`)
 * are exempt from wake-burst pacing so the user is never rate-limited.
 */
export function isAutomaticWakeMessage(
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "scheduledTaskId"> | undefined,
): boolean {
  if (message === undefined) return false;
  return message.createdBy !== "user" || message.scheduledTaskId !== undefined;
}

/**
 * Host-pressure deferral shares the burst caps' exemption: a direct human message or a
 * priority (pinned / recently human-driven) thread's turn never waits out pressure.
 */
export function wakeBurstPressureExempt(input: {
  readonly message:
    | Pick<OrchestrationV2ConversationMessage, "createdBy" | "scheduledTaskId">
    | undefined;
  readonly priority: boolean;
}): boolean {
  return input.priority || (input.message !== undefined && !isAutomaticWakeMessage(input.message));
}

export function wakeBurstTargetForMessage(
  targetThreadId: ThreadId,
  message: Pick<
    OrchestrationV2ConversationMessage,
    "senderThreadId" | "linkedSender" | "scheduledTaskId" | "createdBy"
  >,
  options?: { readonly priority?: boolean; readonly aged?: boolean },
): WakeBurstTarget {
  const priority = options?.priority === true ? { priority: true as const } : {};
  const aged = options?.aged === true ? { aged: true as const } : {};
  if (message.linkedSender !== undefined) {
    return {
      targetThreadId,
      senderKey: `linked:${message.linkedSender.environmentId}:${message.linkedSender.threadId}`,
      isOtherThread: true,
      ...priority,
      ...aged,
    };
  }
  if (message.senderThreadId !== undefined) {
    return {
      targetThreadId,
      senderKey: `thread:${message.senderThreadId}`,
      isOtherThread: message.senderThreadId !== targetThreadId,
      ...priority,
      ...aged,
    };
  }
  if (message.scheduledTaskId !== undefined) {
    return {
      targetThreadId,
      senderKey: `scheduled:${message.scheduledTaskId}`,
      isOtherThread: true,
      ...priority,
      ...aged,
    };
  }
  return {
    targetThreadId,
    senderKey: `system:${message.createdBy}`,
    isOtherThread: true,
    ...priority,
    ...aged,
  };
}

function pruneSenderMap(
  recentBySender: ReadonlyMap<string, ReadonlyArray<SenderTargetWake>>,
  cutoff: number,
  maxTracked: number,
): Map<string, ReadonlyArray<SenderTargetWake>> {
  const next = new Map<string, ReadonlyArray<SenderTargetWake>>();
  for (const [senderKey, entries] of recentBySender) {
    const kept = entries.filter((entry) => entry.timestampMs > cutoff);
    if (kept.length > 0) {
      next.set(senderKey, kept.length > maxTracked ? kept.slice(kept.length - maxTracked) : kept);
    }
  }
  return next;
}

function recordSenderWake(
  recentBySender: Map<string, ReadonlyArray<SenderTargetWake>>,
  target: WakeBurstTarget,
  nowMs: number,
  maxTracked: number,
): Map<string, ReadonlyArray<SenderTargetWake>> {
  if (!target.isOtherThread) return recentBySender;
  const existing = recentBySender.get(target.senderKey) ?? [];
  const nextEntries = [...existing, { targetThreadId: target.targetThreadId, timestampMs: nowMs }];
  recentBySender.set(
    target.senderKey,
    nextEntries.length > maxTracked
      ? nextEntries.slice(nextEntries.length - maxTracked)
      : nextEntries,
  );
  return recentBySender;
}

function earliestDistinctTargetExpiryMs(
  entries: ReadonlyArray<SenderTargetWake>,
  windowMs: number,
  fallbackNowMs: number,
): number {
  const latestByTarget = new Map<ThreadId, number>();
  for (const entry of entries) {
    const prev = latestByTarget.get(entry.targetThreadId);
    if (prev === undefined || entry.timestampMs > prev) {
      latestByTarget.set(entry.targetThreadId, entry.timestampMs);
    }
  }
  let earliest = Number.POSITIVE_INFINITY;
  for (const latestTs of latestByTarget.values()) {
    const expiry = latestTs + windowMs;
    if (expiry < earliest) earliest = expiry;
  }
  return Number.isFinite(earliest) ? earliest : fallbackNowMs + windowMs;
}

function computeStaggeredDelay(
  nowMs: number,
  baseTargetMs: number,
  nextPacedSlotMs: number,
  config: WakeBurstLimiterConfig,
): { readonly retryDelayMs: number; readonly nextPacedSlotMs: number } {
  const targetMs = Math.max(baseTargetMs, nextPacedSlotMs + config.paceIntervalMs);
  const retryDelayMs = Math.min(
    config.maxDeferDelayMs,
    Math.max(config.paceIntervalMs, targetMs - nowMs),
  );
  return {
    retryDelayMs,
    nextPacedSlotMs: Math.min(nowMs + config.maxDeferDelayMs, targetMs),
  };
}

export function evaluateWakeBurstAdmission(
  state: WakeBurstLimiterState,
  health: HostHealth,
  nowMs: number,
  target: WakeBurstTarget,
  config: WakeBurstLimiterConfig = DEFAULT_WAKE_BURST_LIMITER_CONFIG,
): WakeBurstAdmission {
  const cutoff = nowMs - config.windowMs;
  const maxTracked = Math.max(config.maxPerMinuteHighLoad, config.maxPerMinuteSevereLoad, 64);
  const pruned = state.recentWakeTimestampsMs.filter((ts) => ts > cutoff);
  const bounded = pruned.length > maxTracked ? pruned.slice(pruned.length - maxTracked) : pruned;
  const prunedSenders = pruneSenderMap(state.recentBySender, cutoff, maxTracked);

  const severe = health.saturated || health.loadPerCpu >= config.severeLoadPerCpu;
  const elevated = severe || health.loadPerCpu > config.highLoadPerCpu;

  if (!elevated && !target.hostHasRoom) {
    const nextTimestamps = [...bounded, nowMs];
    return {
      allowed: true,
      nextState: {
        inFlight: state.inFlight + 1,
        recentWakeTimestampsMs:
          nextTimestamps.length > maxTracked
            ? nextTimestamps.slice(nextTimestamps.length - maxTracked)
            : nextTimestamps,
        recentBySender: recordSenderWake(prunedSenders, target, nowMs, maxTracked),
        nextPacedSlotMs: nowMs,
      },
    };
  }

  const pace = !target.hostHasRoom && !target.priority && !target.aged;
  if (target.isOtherThread && pace) {
    const senderEntries = prunedSenders.get(target.senderKey) ?? [];
    const distinctTargets = new Set(senderEntries.map((entry) => entry.targetThreadId));
    if (
      !distinctTargets.has(target.targetThreadId) &&
      distinctTargets.size >= config.maxOtherThreadsPerSenderPerWindow
    ) {
      const windowResetMs = earliestDistinctTargetExpiryMs(senderEntries, config.windowMs, nowMs);
      const baseTarget = Math.max(nowMs + config.paceIntervalMs, windowResetMs);
      const { retryDelayMs, nextPacedSlotMs } = computeStaggeredDelay(
        nowMs,
        baseTarget,
        state.nextPacedSlotMs,
        config,
      );
      return {
        allowed: false,
        reason: "sender_thread_cap",
        retryDelayMs,
        detail: `wake burst paced (${distinctTargets.size}/${config.maxOtherThreadsPerSenderPerWindow} other threads for ${target.senderKey} in ${Math.round(config.windowMs / 1_000)}s, load/cpu ${health.loadPerCpu.toFixed(2)})`,
        nextState: {
          inFlight: state.inFlight,
          recentWakeTimestampsMs: bounded,
          recentBySender: prunedSenders,
          nextPacedSlotMs,
        },
      };
    }
  }

  const maxConcurrent = severe ? config.maxConcurrentSevereLoad : config.maxConcurrentHighLoad;
  const maxPerMinute = severe ? config.maxPerMinuteSevereLoad : config.maxPerMinuteHighLoad;

  if (target.priority !== true && state.inFlight >= maxConcurrent) {
    const baseTarget = nowMs + config.paceIntervalMs;
    const { retryDelayMs, nextPacedSlotMs } = computeStaggeredDelay(
      nowMs,
      baseTarget,
      state.nextPacedSlotMs,
      config,
    );
    return {
      allowed: false,
      reason: "concurrency_cap",
      retryDelayMs,
      detail: `wake burst paced (concurrency ${state.inFlight}/${maxConcurrent}, load/cpu ${health.loadPerCpu.toFixed(2)})`,
      nextState: {
        inFlight: state.inFlight,
        recentWakeTimestampsMs: bounded,
        recentBySender: prunedSenders,
        nextPacedSlotMs,
      },
    };
  }

  if (pace && bounded.length >= maxPerMinute) {
    const oldestRelevantTs = bounded[bounded.length - maxPerMinute] ?? nowMs;
    const windowResetMs = oldestRelevantTs + config.windowMs;
    const baseTarget = Math.max(nowMs + config.paceIntervalMs, windowResetMs);
    const { retryDelayMs, nextPacedSlotMs } = computeStaggeredDelay(
      nowMs,
      baseTarget,
      state.nextPacedSlotMs,
      config,
    );
    return {
      allowed: false,
      reason: "rate_cap",
      retryDelayMs,
      detail: `wake burst paced (${bounded.length}/${maxPerMinute} per ${Math.round(config.windowMs / 1_000)}s, load/cpu ${health.loadPerCpu.toFixed(2)})`,
      nextState: {
        inFlight: state.inFlight,
        recentWakeTimestampsMs: bounded,
        recentBySender: prunedSenders,
        nextPacedSlotMs,
      },
    };
  }

  const nextTimestamps = [...bounded, nowMs];
  return {
    allowed: true,
    nextState: {
      inFlight: state.inFlight + 1,
      recentWakeTimestampsMs:
        nextTimestamps.length > maxTracked
          ? nextTimestamps.slice(nextTimestamps.length - maxTracked)
          : nextTimestamps,
      recentBySender: recordSenderWake(prunedSenders, target, nowMs, maxTracked),
      nextPacedSlotMs: Math.max(state.nextPacedSlotMs, nowMs),
    },
  };
}

export function releaseWakeBurstSlot(state: WakeBurstLimiterState): WakeBurstLimiterState {
  return {
    ...state,
    inFlight: Math.max(0, state.inFlight - 1),
  };
}
