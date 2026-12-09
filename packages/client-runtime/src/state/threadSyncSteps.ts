import type { SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentThreadStatus } from "./threadState.ts";

/**
 * What a client measured on its way to a live thread: the connection stages, the thread
 * request, the first items of its catch-up, a wait before the next connection attempt, and
 * the thread subscription failing.
 */
export type ThreadSyncStep =
  | "route"
  | "socket"
  | "config"
  | "request"
  | "apply"
  | "retry"
  | "failed";

export interface ThreadSyncMark {
  readonly step: ThreadSyncStep;
  /** Epoch ms. */
  readonly at: number;
}

/** One attempt's marks, oldest first. */
export type ThreadSyncAttempt = ReadonlyArray<ThreadSyncMark>;

export interface ThreadSyncRecord {
  readonly current: ThreadSyncAttempt;
  /** The attempt before `current`, kept only when it failed, so its steps stay visible. */
  readonly previous?: ThreadSyncAttempt;
}

export type ThreadSyncStepState = "pending" | "active" | "done" | "slow" | "failed";

/** Connect, host, messages. */
export type ThreadSyncSteps = readonly [
  ThreadSyncStepState,
  ThreadSyncStepState,
  ThreadSyncStepState,
];

export type ThreadSyncView =
  | {
      readonly kind: "connecting" | "waiting" | "slow" | "loading";
      readonly steps: ThreadSyncSteps;
      readonly elapsedMs: number;
    }
  | { readonly kind: "retry"; readonly retryInMs: number; readonly retryFraction: number }
  | { readonly kind: "failed"; readonly steps: ThreadSyncSteps };

/** The host has had this long to answer once nothing came back; past it the wait is the host's. */
const HOST_SLOW_AFTER_MS = 5_000;

const ALL_STEPS: ReadonlySet<ThreadSyncStep> = new Set([
  "route",
  "socket",
  "config",
  "request",
  "apply",
  "retry",
  "failed",
]);

// Which earlier step each step continues; anything else begins a new attempt. A retry wait
// and a failure end the attempt they belong to.
const CONTINUES: Record<ThreadSyncStep, ReadonlySet<ThreadSyncStep>> = {
  route: new Set(),
  socket: new Set(["route"]),
  config: new Set(["route", "socket"]),
  request: new Set(["route", "socket", "config"]),
  apply: new Set(["request"]),
  retry: ALL_STEPS,
  failed: ALL_STEPS,
};

const endedInFailure = (attempt: ThreadSyncAttempt) => {
  const last = attempt.at(-1)?.step;
  return last === "retry" || last === "failed";
};

export function recordThreadSyncMark(
  sync: ThreadSyncRecord | undefined,
  step: ThreadSyncStep,
  at: number,
): ThreadSyncRecord | undefined {
  const last = sync?.current.at(-1);
  if (sync !== undefined && last?.step === step) return sync;
  if (sync !== undefined && last !== undefined && CONTINUES[step].has(last.step)) {
    return { ...sync, current: [...sync.current, { step, at }] };
  }
  // Items without a request in this attempt are live updates, not a catch-up.
  if (step === "apply") return sync;
  const current = [{ step, at }];
  return sync !== undefined && endedInFailure(sync.current)
    ? { previous: sync.current, current }
    : { current };
}

/** The step a connection state marks, or null when it starts none. */
export function connectionSyncStep(
  connection: Pick<SupervisorConnectionState, "phase" | "stage">,
): ThreadSyncStep | null {
  if (connection.phase === "backoff") return "retry";
  if (connection.phase !== "connecting") return null;
  switch (connection.stage) {
    case "opening":
      return "socket";
    case "synchronizing":
      return "config";
    case "preparing":
    case null:
      return "route";
  }
}

const firstAt = (
  attempt: ThreadSyncAttempt | undefined,
  steps: ReadonlyArray<ThreadSyncStep>,
  now: number,
) => attempt?.find((mark) => steps.includes(mark.step))?.at ?? now;

export function threadSyncView(input: {
  readonly status: EnvironmentThreadStatus;
  readonly hasError: boolean;
  readonly connection: Pick<SupervisorConnectionState, "phase" | "stage" | "retryAt">;
  readonly attempt: ThreadSyncAttempt | undefined;
  readonly now: number;
}): ThreadSyncView | null {
  const { attempt, connection, now } = input;
  if (input.status === "live" || input.status === "deleted") return null;
  if (input.hasError) return { kind: "failed", steps: ["done", "failed", "pending"] };
  const since = (steps: ReadonlyArray<ThreadSyncStep>) =>
    Math.max(0, now - firstAt(attempt, steps, now));
  switch (connection.phase) {
    case "offline":
    case "blocked":
    case "available":
      return null;
    case "backoff": {
      if (connection.retryAt === null) return null;
      const retryInMs = Math.max(0, connection.retryAt - now);
      const waitMs = connection.retryAt - firstAt(attempt, ["retry"], now);
      return {
        kind: "retry",
        retryInMs,
        retryFraction: waitMs > 0 ? Math.min(1, retryInMs / waitMs) : 0,
      };
    }
    case "connecting":
      return connection.stage === "synchronizing"
        ? waiting(since(["config"]))
        : {
            kind: "connecting",
            steps: ["active", "pending", "pending"],
            elapsedMs: since(["route", "socket"]),
          };
    case "connected":
      return attempt?.at(-1)?.step === "apply"
        ? { kind: "loading", steps: ["done", "done", "active"], elapsedMs: since(["apply"]) }
        : waiting(since(["config", "request"]));
  }
}

function waiting(elapsedMs: number): ThreadSyncView {
  return elapsedMs >= HOST_SLOW_AFTER_MS
    ? { kind: "slow", steps: ["done", "slow", "pending"], elapsedMs }
    : { kind: "waiting", steps: ["done", "active", "pending"], elapsedMs };
}

export type ThreadSyncTimelineStep = "route" | "socket" | "config" | "messages" | "retry";

export interface ThreadSyncTimelineRow {
  readonly step: ThreadSyncTimelineStep;
  readonly durationMs: number;
  readonly state: Exclude<ThreadSyncStepState, "pending">;
}

export interface ThreadSyncTimelineAttempt {
  readonly totalMs: number;
  readonly rows: ReadonlyArray<ThreadSyncTimelineRow>;
}

function attemptRows(
  attempt: ThreadSyncAttempt,
  endAt: number,
  open: ThreadSyncTimelineRow["state"],
): ThreadSyncTimelineAttempt {
  const starts: Array<{ readonly step: ThreadSyncTimelineStep; readonly at: number }> = [];
  let failedAt: number | undefined;
  for (const mark of attempt) {
    if (mark.step === "failed") {
      failedAt = mark.at;
      break;
    }
    const step = mark.step === "request" || mark.step === "apply" ? "messages" : mark.step;
    if (starts.at(-1)?.step !== step) starts.push({ step, at: mark.at });
  }
  const rows = starts.map((start, index): ThreadSyncTimelineRow => {
    const next = starts[index + 1];
    const end = next?.at ?? failedAt ?? endAt;
    const state =
      next === undefined
        ? failedAt === undefined
          ? open
          : "failed"
        : next.step === "retry"
          ? "failed"
          : "done";
    return { step: start.step, durationMs: Math.max(0, end - start.at), state };
  });
  return { totalMs: starts.length === 0 ? 0 : Math.max(0, endAt - starts[0]!.at), rows };
}

/**
 * One row per measured step of the current attempt, the open step running until `now`, and
 * the failed attempt before it, ending where the current one began.
 */
export function threadSyncTimeline(
  sync: ThreadSyncRecord | undefined,
  now: number,
  kind: ThreadSyncView["kind"],
): ThreadSyncTimelineAttempt & { readonly previous?: ThreadSyncTimelineAttempt } {
  const open: ThreadSyncTimelineRow["state"] =
    kind === "slow" ? "slow" : kind === "failed" ? "failed" : "active";
  const current = attemptRows(sync?.current ?? [], now, open);
  const previous = sync?.previous;
  const currentStart = sync?.current[0]?.at;
  return previous === undefined || currentStart === undefined
    ? current
    : { ...current, previous: attemptRows(previous, currentStart, "done") };
}
