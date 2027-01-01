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
  | "accepted"
  | "apply"
  | "retry"
  | "silent"
  | "failed";

/**
 * Which part of a sync a failure came from: the host refused the request (`auth`), the host
 * answered it with an error (`host`), this client could not apply what arrived (`apply`), or
 * nothing tells (`unknown`).
 */
export type ThreadSyncFailure = "auth" | "host" | "apply" | "unknown";

export interface ThreadSyncMark {
  readonly step: ThreadSyncStep;
  /** Epoch ms. */
  readonly at: number;
  /** On a `failed` mark. */
  readonly failure?: ThreadSyncFailure;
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
      readonly kind: "connecting" | "waiting" | "slow" | "hostLoading" | "loading";
      readonly steps: ThreadSyncSteps;
      /** Epoch ms the shown step began, or null when no mark tells. */
      readonly since: number | null;
    }
  | { readonly kind: "retry"; readonly retryAt: number; readonly waitFrom: number | null }
  | {
      readonly kind: "failed";
      readonly steps: ThreadSyncSteps;
      readonly failure: ThreadSyncFailure;
      /** Restarting the thread subscription can help only while the connection is up. */
      readonly retryable: boolean;
    };

const ALL_STEPS: ReadonlySet<ThreadSyncStep> = new Set([
  "route",
  "socket",
  "config",
  "request",
  "accepted",
  "apply",
  "retry",
  "silent",
  "failed",
]);

// Which earlier step each step continues; anything else begins a new attempt. A retry wait
// and a failure end the attempt they belong to.
const CONTINUES: Record<ThreadSyncStep, ReadonlySet<ThreadSyncStep>> = {
  route: new Set(),
  socket: new Set(["route"]),
  config: new Set(["route", "socket"]),
  request: new Set(["route", "socket", "config"]),
  accepted: new Set(["request", "silent"]),
  apply: new Set(["request", "silent", "accepted"]),
  silent: new Set(["request"]),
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
  failure?: ThreadSyncFailure,
): ThreadSyncRecord | undefined {
  const mark: ThreadSyncMark = failure === undefined ? { step, at } : { step, at, failure };
  const last = sync?.current.at(-1);
  if (sync !== undefined && last?.step === step) return sync;
  if (sync !== undefined && last !== undefined && CONTINUES[step].has(last.step)) {
    return { ...sync, current: [...sync.current, mark] };
  }
  // Items without a request in this attempt are live updates, not a catch-up, and a silence
  // or an acknowledgement means something only while a request waits.
  if (step === "apply" || step === "silent" || step === "accepted") return sync;
  const current = [mark];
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

const firstAt = (attempt: ThreadSyncAttempt | undefined, steps: ReadonlyArray<ThreadSyncStep>) =>
  attempt?.find((mark) => steps.includes(mark.step))?.at ?? null;

function failedView(
  connection: Pick<SupervisorConnectionState, "phase">,
  attempt: ThreadSyncAttempt | undefined,
): ThreadSyncView {
  const failure = attempt?.findLast((mark) => mark.step === "failed")?.failure ?? "unknown";
  const connected = connection.phase === "connected";
  if (!connected) {
    return {
      kind: "failed",
      failure,
      steps: [connection.phase === "connecting" ? "active" : "failed", "pending", "pending"],
      retryable: false,
    };
  }
  const steps: ThreadSyncSteps =
    failure === "host" || failure === "auth"
      ? ["done", "failed", "pending"]
      : failure === "apply"
        ? ["done", "done", "failed"]
        : ["done", "pending", "pending"];
  return { kind: "failed", failure, steps, retryable: true };
}

/** What the sync row shows, from the connection and this attempt's marks only. */
export function threadSyncView(input: {
  readonly status: EnvironmentThreadStatus;
  readonly hasError: boolean;
  readonly connection: Pick<SupervisorConnectionState, "phase" | "stage" | "retryAt">;
  readonly attempt: ThreadSyncAttempt | undefined;
}): ThreadSyncView | null {
  const { attempt, connection } = input;
  if (input.status === "live" || input.status === "deleted") return null;
  if (input.hasError) return failedView(connection, attempt);
  switch (connection.phase) {
    case "offline":
    case "blocked":
    case "available":
      return null;
    case "backoff":
      return connection.retryAt === null
        ? null
        : { kind: "retry", retryAt: connection.retryAt, waitFrom: firstAt(attempt, ["retry"]) };
    case "connecting":
      return connection.stage === "synchronizing"
        ? {
            kind: "waiting",
            steps: ["done", "active", "pending"],
            since: firstAt(attempt, ["config"]),
          }
        : {
            kind: "connecting",
            steps: ["active", "pending", "pending"],
            since: firstAt(attempt, ["route", "socket"]),
          };
    case "connected": {
      const last = attempt?.at(-1)?.step;
      if (last === "apply") {
        return {
          kind: "loading",
          steps: ["done", "done", "active"],
          since: firstAt(attempt, ["apply"]),
        };
      }
      const since = firstAt(attempt, ["config", "request"]);
      // The host answered the request itself, so it is working on it, never silent.
      if (last === "accepted") {
        return { kind: "hostLoading", steps: ["done", "active", "pending"], since };
      }
      // Only a frame that came after the request proves the socket was free to carry the
      // answer; with none, a large answer may still be arriving.
      return last === "silent"
        ? { kind: "slow", steps: ["done", "slow", "pending"], since }
        : { kind: "waiting", steps: ["done", "active", "pending"], since };
    }
  }
}

/** Seconds since `since` for a step that is counting, or until `retryAt` for a retry wait. */
export function threadSyncSeconds(view: ThreadSyncView, now: number): number | null {
  switch (view.kind) {
    case "failed":
      return null;
    case "retry":
      return Math.max(0, Math.ceil((view.retryAt - now) / 1_000));
    default:
      return view.since === null ? null : Math.max(0, Math.floor((now - view.since) / 1_000));
  }
}

/** How much of the retry wait is left, 1 when it began and 0 at the retry. */
export function threadSyncRetryFraction(
  view: Extract<ThreadSyncView, { kind: "retry" }>,
  now: number,
): number {
  const total = view.waitFrom === null ? 0 : view.retryAt - view.waitFrom;
  return total > 0 ? Math.min(1, Math.max(0, (view.retryAt - now) / total)) : 0;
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
    const step =
      mark.step === "request" ||
      mark.step === "accepted" ||
      mark.step === "apply" ||
      mark.step === "silent"
        ? "messages"
        : mark.step;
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
