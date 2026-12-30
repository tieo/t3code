import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { T3JobId, ThreadTendingObservation } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";

export const ThreadTendingGuard = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly expected: ThreadTendingObservation;
      readonly jobId?: T3JobId;
    }
  | undefined
>("t3/orchestration-v2/ThreadTendingGuard", { defaultValue: () => undefined });

export function tendingObservation(
  thread: OrchestrationV2ThreadShell,
  generation: number,
): ThreadTendingObservation {
  return {
    generation,
    latestRunId: thread.latestRunId,
    snooze:
      thread.snoozedUntil == null
        ? null
        : {
            reason: thread.snoozeReason ?? null,
            since: thread.snoozedAt == null ? null : DateTime.formatIso(thread.snoozedAt),
            until: DateTime.formatIso(thread.snoozedUntil),
          },
  };
}

export function sameTendingObservation(
  left: ThreadTendingObservation,
  right: ThreadTendingObservation,
): boolean {
  return (
    left.generation === right.generation &&
    left.latestRunId === right.latestRunId &&
    left.snooze?.reason === right.snooze?.reason &&
    left.snooze?.since === right.snooze?.since &&
    left.snooze?.until === right.snooze?.until
  );
}
