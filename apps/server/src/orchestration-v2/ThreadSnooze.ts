import type { ThreadJobHold } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export const snoozeSignals = [
  "signal:job",
  "signal:pr-watch",
  "signal:background-wake",
  "signal:usage-limit-reset",
  "signal:user-resume",
] as const;

export function isSnoozeSignal(reason: string | null | undefined) {
  return snoozeSignals.some((signal) => signal === reason);
}

export function jobWakesThread(job: ThreadJobHold, completedAtMs: number | null): boolean {
  if (job.wake !== "pending") return false;
  // A receipt-only success clears the wake in storage. A failed job still owes its wake.
  if (job.running) return job.receiptOnlyOnSuccess !== true;
  return job.endedAtMs === null || completedAtMs === null || job.endedAtMs >= completedAtMs;
}
