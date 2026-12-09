import type { SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentThreadStatus } from "./threadState.ts";

/**
 * What a client measured on its way to a live thread: the connection stages, the thread
 * request, the first items of its catch-up, and a wait before the next connection attempt.
 */
export type ThreadSyncStep = "route" | "socket" | "config" | "request" | "apply" | "retry";

export interface ThreadSyncMark {
  readonly step: ThreadSyncStep;
  /** Epoch ms. */
  readonly at: number;
}

/** One attempt's marks, oldest first. */
export type ThreadSyncAttempt = ReadonlyArray<ThreadSyncMark>;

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
export const HOST_SLOW_AFTER_MS = 5_000;

// Which earlier step each step continues; anything else begins a new attempt.
const CONTINUES: Record<ThreadSyncStep, ReadonlySet<ThreadSyncStep>> = {
  route: new Set(),
  socket: new Set(["route"]),
  config: new Set(["route", "socket"]),
  request: new Set(["route", "socket", "config"]),
  apply: new Set(["request"]),
  retry: new Set(),
};

export function recordThreadSyncMark(
  attempt: ThreadSyncAttempt | undefined,
  step: ThreadSyncStep,
  at: number,
): ThreadSyncAttempt | undefined {
  const last = attempt?.at(-1);
  if (attempt !== undefined && last?.step === step) return attempt;
  if (attempt !== undefined && last !== undefined && CONTINUES[step].has(last.step)) {
    return [...attempt, { step, at }];
  }
  // Items without a request in this attempt are live updates, not a catch-up.
  if (step === "apply") return attempt;
  return [{ step, at }];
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

/** One row per measured step of the attempt; the open step runs until `now`. */
export function threadSyncTimeline(
  attempt: ThreadSyncAttempt | undefined,
  now: number,
  kind: ThreadSyncView["kind"],
): { readonly totalMs: number; readonly rows: ReadonlyArray<ThreadSyncTimelineRow> } {
  const starts: Array<{ readonly step: ThreadSyncTimelineStep; readonly at: number }> = [];
  for (const mark of attempt ?? []) {
    const step = mark.step === "request" || mark.step === "apply" ? "messages" : mark.step;
    if (starts.at(-1)?.step !== step) starts.push({ step, at: mark.at });
  }
  const open: ThreadSyncTimelineRow["state"] =
    kind === "slow" ? "slow" : kind === "failed" ? "failed" : "active";
  const rows = starts.map((start, index) => {
    const next = starts[index + 1];
    return {
      step: start.step,
      durationMs: Math.max(0, (next?.at ?? now) - start.at),
      state: next === undefined ? open : ("done" as const),
    };
  });
  return { totalMs: starts.length === 0 ? 0 : Math.max(0, now - starts[0]!.at), rows };
}
