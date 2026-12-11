/**
 * When a turn that a lost connection stopped is resumed. Pure rules; NetworkRecoveryWorker applies
 * them to stored state. An attempt is a probe that failed or a resume that was sent, so a
 * server restart in between neither repeats nor forgets one.
 */
export const NETWORK_RESUME_MAX_ATTEMPTS = 6;
/** The first try comes this long after the failure, so a blip that already passed is not probed at once. */
export const NETWORK_RESUME_FIRST_DELAY_MS = 60_000;
export const NETWORK_RESUME_MAX_DELAY_MS = 15 * 60_000;
/** An outage that cuts many threads must not restart them in one second. */
export const NETWORK_RESUME_STARTS_PER_WINDOW = 2;
export const NETWORK_RESUME_WINDOW_MS = 10_000;
/** More threads than this resuming together get one announcement with their count. */
export const NETWORK_RESUME_ANNOUNCE_ABOVE = 3;
/** A resumed run that fails again by network within this window continues the attempt count. */
export const NETWORK_RESUME_CHAIN_WINDOW_MS = 60 * 60_000;

/** Delay before the next try after `attempts` attempts: 2, 4, 8, 15, 15 minutes. */
export const networkResumeDelayMs = (attempts: number): number =>
  Math.min(NETWORK_RESUME_FIRST_DELAY_MS * 2 ** Math.max(1, attempts), NETWORK_RESUME_MAX_DELAY_MS);

export interface NetworkResumeFacts {
  readonly archived: boolean;
  readonly deleted: boolean;
  /** Settled by the user; a delegated task is exempt while its parent waits on it. */
  readonly settled: boolean;
  readonly snoozedUntilMs: number | null;
  readonly pendingRuntimeRequest: boolean;
  /** A run newer than the failed one exists. */
  readonly newerRun: boolean;
  /** The user, or the parent that delegated the task, stopped the run. */
  readonly stopRequested: boolean;
  /** Delegated task: whether the parent still waits on its result. Absent for a plain thread. */
  readonly parentWaits?: boolean | undefined;
}

export type NetworkResumeBlock =
  | "archived"
  | "deleted"
  | "settled"
  | "snoozed"
  | "pending_request"
  | "newer_run"
  | "stopped"
  | "parent_done";

/** Why this thread is not resumed, or null when it may be. */
export function networkResumeBlock(
  facts: NetworkResumeFacts,
  nowMs: number,
): NetworkResumeBlock | null {
  if (facts.deleted) return "deleted";
  if (facts.archived) return "archived";
  if (facts.newerRun) return "newer_run";
  if (facts.stopRequested) return "stopped";
  if (facts.parentWaits === false) return "parent_done";
  if (facts.settled && facts.parentWaits !== true) return "settled";
  if (facts.snoozedUntilMs !== null && facts.snoozedUntilMs > nowMs) return "snoozed";
  if (facts.pendingRuntimeRequest) return "pending_request";
  return null;
}

export interface NetworkResumeState {
  readonly runId: string;
  readonly attempts: number;
  readonly nextAttemptAtMs: number;
  readonly gaveUp: boolean;
}

/** The state of a run seen for the first time. `previous` is the row of the run it continues. */
export function initialNetworkResumeState(
  runId: string,
  failedAtMs: number,
  previous: (NetworkResumeState & { readonly resumedAtMs: number | null }) | undefined,
  nowMs: number,
): NetworkResumeState {
  const chained =
    previous !== undefined &&
    previous.runId !== runId &&
    previous.resumedAtMs !== null &&
    nowMs - previous.resumedAtMs <= NETWORK_RESUME_CHAIN_WINDOW_MS;
  const attempts = chained ? previous.attempts : 0;
  return {
    runId,
    attempts,
    nextAttemptAtMs:
      failedAtMs +
      (attempts === 0 ? NETWORK_RESUME_FIRST_DELAY_MS : networkResumeDelayMs(attempts)),
    gaveUp: attempts >= NETWORK_RESUME_MAX_ATTEMPTS,
  };
}

/** The state after one attempt that did not resume the thread (the probe failed). */
export function afterFailedAttempt(state: NetworkResumeState, nowMs: number): NetworkResumeState {
  const attempts = state.attempts + 1;
  return {
    runId: state.runId,
    attempts,
    nextAttemptAtMs: nowMs + networkResumeDelayMs(attempts),
    gaveUp: attempts >= NETWORK_RESUME_MAX_ATTEMPTS,
  };
}

/** The state when a resume is about to be sent: counted first, so a crash after it repeats nothing. */
export function afterClaimedResume(state: NetworkResumeState, nowMs: number): NetworkResumeState {
  return afterFailedAttempt(state, nowMs);
}

/** How many threads may start now, given when the last batch started. */
export function networkResumeStartsAllowed(lastStartMs: number | null, nowMs: number): number {
  return lastStartMs === null || nowMs - lastStartMs >= NETWORK_RESUME_WINDOW_MS
    ? NETWORK_RESUME_STARTS_PER_WINDOW
    : 0;
}
