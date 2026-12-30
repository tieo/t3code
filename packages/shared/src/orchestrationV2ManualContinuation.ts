import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

import { latestRootProviderFailure } from "./orchestrationV2ThreadError.ts";

export function unsentManualContinuationSource(
  run: Pick<OrchestrationV2Run, "manualContinuationOfRunId"> | undefined,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
) {
  let sourceId = run?.manualContinuationOfRunId;
  if (sourceId === undefined) return undefined;
  const runs = new Map(projection.runs.map((source) => [source.id, source]));
  const acceptedAttempts = new Set(
    projection.providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const latestAttempt = (
    runId: OrchestrationV2Run["id"],
    matches: (attempt: (typeof projection.attempts)[number]) => boolean,
  ) =>
    Math.max(
      0,
      ...projection.attempts
        .filter((attempt) => attempt.runId === runId && matches(attempt))
        .map((attempt) => attempt.attemptOrdinal),
    );
  const visited = new Set<OrchestrationV2Run["id"]>();
  while (sourceId !== undefined && !visited.has(sourceId)) {
    visited.add(sourceId);
    const source = runs.get(sourceId);
    if (source === undefined) return undefined;
    const accepted = latestAttempt(sourceId, (attempt) => acceptedAttempts.has(attempt.id));
    // An accepted attempt delivered everything before it; only a later steering restart's message is unsent.
    const restarted = latestAttempt(sourceId, (attempt) => attempt.reason === "steering_restart");
    if (restarted > accepted) return source;
    if (accepted > 0) return undefined;
    if (source.manualContinuationOfRunId === undefined) return source;
    sourceId = source.manualContinuationOfRunId;
  }
  return undefined;
}

/** Turn items that record a run's bookkeeping rather than work the agent did. */
const NO_WORK_ITEM_TYPES: ReadonlySet<string> = new Set([
  "user_message",
  "reasoning",
  "error",
  "system_notice",
  "notification",
  "checkpoint",
  "compaction",
  "handoff",
  "run_interrupt_request",
  "run_interrupt_result",
]);

/** What a continuation sends a session without native resume once a run did work. */
export const USAGE_LIMIT_CONTINUE_TEXT = "Continue where you left off.";

/**
 * The run whose message a usage limit refused, for a continuation of it. Continuations the limit
 * refused in turn lead back to the first message; any other failure on the way names none.
 * `didWork` says a run on the way left assistant output or tool work, which a message sent again
 * would repeat.
 */
export function usageLimitRefusedContinuationSource(
  run: Pick<OrchestrationV2Run, "manualContinuationOfRunId"> | undefined,
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly turnItems: ReadonlyArray<
      Parameters<typeof latestRootProviderFailure>[1][number] & { readonly runId?: unknown }
    >;
  },
): { readonly run: OrchestrationV2Run; readonly didWork: boolean } | undefined {
  const runs = new Map(projection.runs.map((source) => [source.id, source]));
  const visited = new Set<OrchestrationV2Run["id"]>();
  const sourceId = run?.manualContinuationOfRunId;
  let source = sourceId === undefined ? undefined : runs.get(sourceId);
  while (source !== undefined && !visited.has(source.id)) {
    visited.add(source.id);
    if (latestRootProviderFailure(source, projection.turnItems)?.class !== "usage_limit")
      return undefined;
    if (source.manualContinuationOfRunId === undefined) {
      const didWork = projection.turnItems.some(
        (item) =>
          typeof item.runId === "string" &&
          visited.has(item.runId as OrchestrationV2Run["id"]) &&
          !NO_WORK_ITEM_TYPES.has(item.type),
      );
      return { run: source, didWork };
    }
    source = runs.get(source.manualContinuationOfRunId);
  }
  return undefined;
}
