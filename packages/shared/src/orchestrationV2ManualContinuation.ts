import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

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

/**
 * The run whose message a usage limit refused, for a continuation of it: a session without native
 * resume has nothing to resume, so the continuation sends that message again. Continuations the
 * limit refused in turn lead back to the first message; any other failure on the way names none.
 */
export function usageLimitRefusedContinuationSource(
  run: Pick<OrchestrationV2Run, "manualContinuationOfRunId"> | undefined,
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
  },
) {
  const runs = new Map(projection.runs.map((source) => [source.id, source]));
  const visited = new Set<OrchestrationV2Run["id"]>();
  const sourceId = run?.manualContinuationOfRunId;
  let source = sourceId === undefined ? undefined : runs.get(sourceId);
  while (source !== undefined && !visited.has(source.id)) {
    visited.add(source.id);
    if (latestRootProviderFailure(source, projection.turnItems)?.class !== "usage_limit")
      return undefined;
    if (source.manualContinuationOfRunId === undefined) return source;
    source = runs.get(source.manualContinuationOfRunId);
  }
  return undefined;
}
