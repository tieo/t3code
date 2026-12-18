import * as Effect from "effect/Effect";

let requested = false;

export const isServerShutdownRequested = () => requested;

export const markServerShutdownRequested = () => {
  requested = true;
};

/** Test seam: the flag is process-wide. */
export const resetServerShutdownForTests = () => {
  requested = false;
};

const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/**
 * Child processes (Claude Code) die with the server's cgroup before the server's own fibers are
 * interrupted, so their exit is seen while the server is already stopping. The signal is the
 * earliest point the server knows.
 */
export const watchServerShutdown = Effect.acquireRelease(
  Effect.sync(() => {
    for (const signal of SIGNALS) process.on(signal, markServerShutdownRequested);
  }),
  () =>
    Effect.sync(() => {
      for (const signal of SIGNALS) process.off(signal, markServerShutdownRequested);
    }),
);

/**
 * A failure that the server stopping caused is expected and goes to the log at info, never to
 * error reporting. Any other failure keeps its level.
 */
export const logFailure =
  (level: "Warning" | "Error") =>
  (...message: ReadonlyArray<unknown>) =>
    Effect.suspend(() =>
      requested
        ? Effect.logInfo(...message)
        : level === "Error"
          ? Effect.logError(...message)
          : Effect.logWarning(...message),
    );
