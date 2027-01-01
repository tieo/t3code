import { isProviderStartFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Predicate from "effect/Predicate";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import {
  CommandId,
  type NodeId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

/**
 * Waits before each new start of a turn whose provider failed before it began. Long enough to
 * outlast a host restarting the service manager agents launch under, short enough that the
 * message still answers the conversation it was sent into.
 */
const START_RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 30_000] as const;
export const START_RETRY_MAX_ATTEMPTS = START_RETRY_DELAYS_MS.length;

/** The wait before retry `attempt` (1-based). */
export function startRetryDelayMs(attempt: number): number {
  const index = Math.min(Math.max(1, Math.floor(attempt)), START_RETRY_MAX_ATTEMPTS) - 1;
  return START_RETRY_DELAYS_MS[index] ?? START_RETRY_DELAYS_MS[0];
}

const sessionOpenFailed = (error: unknown): boolean =>
  Predicate.isTagged(error, "ProviderSessionOpenError") ||
  Predicate.isTagged(error, "ProviderAdapterOpenSessionError") ||
  (Predicate.hasProperty(error, "cause") && sessionOpenFailed(error.cause));

/**
 * Whether a failed start is worth these waits: the session never opened, or the provider process
 * exited before reading the turn. A provider that answered and refused, such as a fork whose
 * source session is gone, retries at once so the start reaches its fallback.
 */
export const startNeedsAWait = (error: unknown): boolean =>
  sessionOpenFailed(error) || isProviderStartFailure(error);

/** One row per run carries its start retries, so every attempt lands on the same line. */
export const startRetryItemId = (runId: RunId): TurnItemId =>
  IdAllocator.derive.runSignalTurnItem({ runId, signal: "provider-start-retry" });

/** One row per run marks a prompt the provider refused before accepting it. */
export const promptDroppedItemId = (runId: RunId): TurnItemId =>
  IdAllocator.derive.runSignalTurnItem({ runId, signal: "prompt-dropped" });

export type StartRetryItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }> & {
  readonly retry: OrchestrationV2ProviderRetry;
};

export function asStartRetryItem(
  item: OrchestrationV2TurnItem | null | undefined,
): StartRetryItem | undefined {
  return item?.type === "error" &&
    item.retry !== undefined &&
    item.runId !== null &&
    item.id === startRetryItemId(item.runId)
    ? (item as StartRetryItem)
    : undefined;
}

export type StartRetryStatus = Extract<
  OrchestrationV2TurnItem["status"],
  "running" | "completed" | "failed" | "interrupted"
>;

const TITLES: Record<StartRetryStatus, string> = {
  running: "Provider retry",
  completed: "Provider recovered",
  failed: "Provider error",
  interrupted: "Provider retry stopped",
};

export function makeStartRetryItem(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly ordinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly attempt: number;
  readonly status: StartRetryStatus;
  readonly startedAt: DateTime.Utc;
  readonly now: DateTime.Utc;
}): StartRetryItem {
  const running = input.status === "running";
  return {
    id: startRetryItemId(input.runId),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status,
    title: TITLES[input.status],
    startedAt: input.startedAt,
    completedAt: running ? null : input.now,
    updatedAt: input.now,
    type: "error",
    failure: input.failure,
    retry: {
      attempt: input.attempt,
      maxAttempts: START_RETRY_MAX_ATTEMPTS,
      retryDelayMs: running ? startRetryDelayMs(input.attempt) : null,
    },
  };
}

/** The same row, ended: a turn began (`completed`), or the retries stopped. */
export function settleStartRetryItem(
  item: StartRetryItem,
  status: Exclude<StartRetryStatus, "running">,
  now: DateTime.Utc,
): StartRetryItem {
  return {
    ...item,
    status,
    title: TITLES[status],
    completedAt: now,
    updatedAt: now,
    retry: { ...item.retry, retryDelayMs: null },
  };
}

/** The delayed start of a run's next attempt; ids follow the attempt, so a replay adds nothing. */
export function startRetryEffect(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attempt: number;
  readonly now: DateTime.Utc;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:start-retry:${input.runId}:${input.attempt}`,
    commandId: CommandId.make(`command:start-retry:${input.runId}:${input.attempt}`),
    threadId: input.threadId,
    request: { type: "provider-turn.start", runId: input.runId },
    availableAt: DateTime.add(input.now, { milliseconds: startRetryDelayMs(input.attempt) }),
  };
}

/** Tells the thread that sent the run's message, if another thread did, that it never ran. */
export function startFailureReportEffect(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:start-failure-report:${input.runId}`,
    commandId: CommandId.make(`command:effect:start-failure-report:${input.runId}`),
    threadId: input.threadId,
    request: { type: "run.start-failure.report", runId: input.runId },
  };
}
