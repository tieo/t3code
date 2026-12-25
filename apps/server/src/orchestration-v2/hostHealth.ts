// Host health reader and the session-start circuit breaker. A start failing
// into a saturated host fails again however often retried, so the breaker
// refuses starts while open (naming saturation) until load falls, a cooldown
// passes, and one probe start succeeds. Three failures open it regardless.

import * as NodeOS from "node:os";

export interface HostHealthProbes {
  readonly loadavg: () => ReadonlyArray<number>;
  readonly availableParallelism: () => number;
}

export const systemHostHealthProbes: HostHealthProbes = {
  loadavg: () => NodeOS.loadavg(),
  availableParallelism: () => NodeOS.availableParallelism(),
};

export interface HostHealth {
  /** One-minute load average. */
  readonly load1: number;
  /** CPUs this server may use (cgroup quota aware). */
  readonly cpus: number;
  readonly loadPerCpu: number;
  readonly saturated: boolean;
  readonly reason: string | null;
}

// Matches the severe CPU grade HostResources derives from loadPerCpu.
export const HOST_SATURATION_LOAD_PER_CPU = 3;

export function classifyHostHealth(load1: number, cpus: number): HostHealth {
  const usableCpus = Math.max(1, Math.floor(cpus) || 1);
  const loadPerCpu = load1 / usableCpus;
  const saturated = loadPerCpu >= HOST_SATURATION_LOAD_PER_CPU;
  return {
    load1,
    cpus: usableCpus,
    loadPerCpu,
    saturated,
    reason: saturated
      ? `host saturated: load ${load1.toFixed(1)} on ${usableCpus} usable CPU(s) is ${loadPerCpu.toFixed(1)} per CPU`
      : null,
  };
}

/** Instantaneous host-health reading; no sampling, safe to call per start attempt. */
export function readHostHealth(probes: HostHealthProbes = systemHostHealthProbes): HostHealth {
  const load1 = probes.loadavg()[0] ?? 0;
  return classifyHostHealth(load1, probes.availableParallelism());
}

export const START_FAILURES_TO_OPEN_BREAKER = 3;
export const START_BREAKER_COOLDOWN_MS = 30_000;
/** How long a refused start waits before the worker claims it again. */
export const START_BREAKER_RETRY_DELAY_MS = 60_000;

export interface StartCircuitBreakerState {
  readonly consecutiveFailures: number;
  readonly openSinceMs: number | null;
}

export const closedStartCircuitBreaker: StartCircuitBreakerState = {
  consecutiveFailures: 0,
  openSinceMs: null,
};

/**
 * Why a start must not be attempted now, or null when it may proceed. An open
 * breaker stays open while the host is saturated; once the load falls it
 * still holds for the cooldown, then lets a start through as a probe.
 */
export function startCircuitBreakerRefusal(
  state: StartCircuitBreakerState,
  health: HostHealth,
  nowMs: number,
): string | null {
  if (state.openSinceMs === null) return null;
  if (health.saturated) {
    return `start circuit breaker open: ${health.reason}`;
  }
  if (nowMs - state.openSinceMs < START_BREAKER_COOLDOWN_MS) {
    return "start circuit breaker open: cooling down after repeated start failures";
  }
  return null;
}

export function recordStartFailure(
  state: StartCircuitBreakerState,
  health: HostHealth,
  nowMs: number,
): StartCircuitBreakerState {
  const consecutiveFailures = state.consecutiveFailures + 1;
  // A failure while open is a failed probe: it reopens from its own time.
  const opens =
    state.openSinceMs !== null ||
    health.saturated ||
    consecutiveFailures >= START_FAILURES_TO_OPEN_BREAKER;
  return {
    consecutiveFailures,
    // A failure while open (the probe) reopens from now.
    openSinceMs: opens ? nowMs : state.openSinceMs,
  };
}

export function recordStartSuccess(): StartCircuitBreakerState {
  return closedStartCircuitBreaker;
}

export function isStartCircuitBreakerOpen(state: StartCircuitBreakerState): boolean {
  return state.openSinceMs !== null;
}
