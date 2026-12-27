// Host health reader and the session-start circuit breaker. A start failing
// into a saturated host fails again however often retried, so the breaker
// refuses starts while open (naming saturation) until load falls, a cooldown
// passes, and one probe start succeeds. Three failures open it regardless.

// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous status probe outside Effect programs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

export interface HostHealthProbes {
  readonly loadavg: () => ReadonlyArray<number>;
  readonly availableParallelism: () => number;
  /** Parity dead-man status from /run/host-health.json, or null when absent. */
  readonly hostHealthStatus?: () => string | null;
  /** MemAvailable in bytes from /proc/meminfo, or null when unreadable. */
  readonly memAvailableBytes?: () => number | null;
}

export function parseMemAvailableBytes(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
  return match === null ? null : Number(match[1]) * 1024;
}

function systemMemAvailableBytes(): number | null {
  try {
    return parseMemAvailableBytes(NodeFS.readFileSync("/proc/meminfo", "utf8"));
  } catch {
    return null;
  }
}

/** Red statuses in the shared host-health file: placement and spawn refuse
 * alike on these; `busy` alone never counts as red. */
const HOST_HEALTH_RED_STATUSES: ReadonlySet<string> = new Set(["degraded", "probe-error"]);

function systemHostHealthStatus(): string | null {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync("/run/host-health.json", "utf8"));
    if (parsed === null || typeof parsed !== "object") return null;
    const status = (parsed as { readonly status?: unknown }).status;
    return typeof status === "string" ? status : null;
  } catch {
    return null;
  }
}

const systemHostHealthProbes: HostHealthProbes = {
  loadavg: () => NodeOS.loadavg(),
  availableParallelism: () => NodeOS.availableParallelism(),
  hostHealthStatus: systemHostHealthStatus,
};

export interface HostHealth {
  /** One-minute load average. */
  readonly load1: number;
  /** CPUs this server may use (cgroup quota aware). */
  readonly cpus: number;
  readonly loadPerCpu: number;
  readonly saturated: boolean;
  /** Status from the shared host-health file, or null when it is absent. */
  readonly hostHealthStatus: string | null;
  /** MemAvailable in bytes, or null when the host does not report it. */
  readonly memAvailableBytes: number | null;
  readonly reason: string | null;
}

// Matches the severe CPU grade HostResources derives from loadPerCpu.
const HOST_SATURATION_LOAD_PER_CPU = 3;

export function classifyHostHealth(
  load1: number,
  cpus: number,
  memAvailableBytes: number | null = null,
): HostHealth {
  const usableCpus = Math.max(1, Math.floor(cpus) || 1);
  const loadPerCpu = load1 / usableCpus;
  const saturated = loadPerCpu >= HOST_SATURATION_LOAD_PER_CPU;
  return {
    load1,
    cpus: usableCpus,
    loadPerCpu,
    saturated,
    hostHealthStatus: null,
    memAvailableBytes,
    reason: saturated
      ? `host saturated: load ${load1.toFixed(1)} on ${usableCpus} usable CPU(s) is ${loadPerCpu.toFixed(1)} per CPU`
      : null,
  };
}

/** Working set reserved per admitted start: measured muse sessions run 300-560 MB RSS before growth. */
export const START_MEMORY_RESERVE_BYTES = 640 * 1024 * 1024;
/** Headroom kept out of start admission for the server itself and non-provider growth. */
export const START_MEMORY_SAFETY_RESERVE_BYTES = 1024 * 1024 * 1024;

/**
 * How many starts memory admits: MemAvailable minus the safety reserve, in per-start
 * working sets. Unknown memory admits unbounded (the count limit decides); known-low
 * memory defers starts instead of piling residents into swap.
 */
export function memoryStartLimit(memAvailableBytes: number | null): number {
  if (memAvailableBytes === null) return Number.POSITIVE_INFINITY;
  return Math.max(
    0,
    Math.floor(
      (memAvailableBytes - START_MEMORY_SAFETY_RESERVE_BYTES) / START_MEMORY_RESERVE_BYTES,
    ),
  );
}

/**
 * Instantaneous host-health reading; no sampling, safe per start attempt.
 * When the shared host-health file reports a status it decides redness
 * (`degraded`/`probe-error` only; `busy` alone is never red). Without the
 * file, load at or above the saturation grade decides, as before.
 */
export function readHostHealth(probes: HostHealthProbes = systemHostHealthProbes): HostHealth {
  const load1 = probes.loadavg()[0] ?? 0;
  const byLoad = classifyHostHealth(
    load1,
    probes.availableParallelism(),
    probes.memAvailableBytes !== undefined ? probes.memAvailableBytes() : systemMemAvailableBytes(),
  );
  const status = probes.hostHealthStatus?.() ?? null;
  if (status === null) return byLoad;
  const red = HOST_HEALTH_RED_STATUSES.has(status);
  return {
    ...byLoad,
    saturated: red,
    hostHealthStatus: status,
    reason: red ? `host red: status ${status} in /run/host-health.json` : null,
  };
}

const START_FAILURES_TO_OPEN_BREAKER = 3;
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
