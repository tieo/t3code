import { MAX_OVERDUE_ARM_MS } from "./usageLimitRecovery.ts";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";

/**
 * A delegate whose provider still refuses it after the reset it reported tries again this
 * often: providers report a reset that has not reached every server yet.
 */
const DELEGATE_STALE_RESET_RETRY_MS = 15 * 60 * 1000;

export type DelegateLimitHold =
  /** The task stays open; T3 looks at it again at `recheckAt`. */
  | { readonly holds: true; readonly recheckAt: number }
  /** The task ends; `reason` says why when it ends on the hold rather than on Stop or a choice. */
  | { readonly holds: false; readonly reason: string | undefined };

/**
 * Whether a delegate's task stays open after its latest run ended on a usage limit. Before the
 * reset it waits. After it, it holds while a resume is armed, or by hand while auto-resume is off,
 * and a refusal past the reported reset retries; all of it for at most a day past the reset.
 * Stop, settle or turning the resume off ends it, as does a failure that names no reset.
 */
export function delegateLimitHold(input: {
  readonly runId: RunId;
  readonly endedMs: number;
  readonly resetAt: string | null | undefined;
  readonly limitRecovery: OrchestrationV2AppThread["limitRecovery"];
  /** `autoResumeLimitedThreads`. */
  readonly autoResume: boolean;
  readonly nowMs: number;
}): DelegateLimitHold {
  if (input.resetAt == null) return { holds: false, reason: undefined };
  const resetMs = Date.parse(input.resetAt);
  if (!Number.isFinite(resetMs)) return { holds: false, reason: undefined };
  const recovery = input.limitRecovery;
  const armed = recovery?.runId === input.runId && recovery.resetAt === input.resetAt;
  if (armed && !recovery.autoResume) return { holds: false, reason: undefined };
  const deadline = resetMs + MAX_OVERDUE_ARM_MS;
  if (input.nowMs > deadline)
    return {
      holds: false,
      reason: `It held for a day past its usage-limit reset at ${input.resetAt} and nobody resumed it, so T3 ended it.`,
    };
  if (resetMs <= input.endedMs)
    return {
      holds: true,
      recheckAt: Math.min(delegateRefusedRetryAt(input.endedMs), deadline),
    };
  if (resetMs > input.nowMs) return { holds: true, recheckAt: resetMs };
  if (armed || !input.autoResume) return { holds: true, recheckAt: deadline };
  return {
    holds: false,
    reason: `T3 could not resume it at its usage-limit reset at ${input.resetAt}, so it ended it.`,
  };
}

/** When a delegate the provider refused past the reset it reported tries again. */
export function delegateRefusedRetryAt(endedMs: number): number {
  return endedMs + DELEGATE_STALE_RESET_RETRY_MS;
}

/**
 * The window of `provider`'s readings that a usage-limit failure reset at `resetAt` most likely
 * hit: a full one resetting then, else any full one; undefined when the readings cannot say.
 */
export function limitedWindowLabel(
  provider: Pick<ServerProvider, "usageLimits"> | undefined,
  resetAt: string,
): string | undefined {
  const full = (provider?.usageLimits?.windows ?? []).filter((window) => window.usedPercent >= 100);
  const resetMs = Date.parse(resetAt);
  const distance = (window: (typeof full)[number]) =>
    window.resetsAt === undefined ? Infinity : Math.abs(Date.parse(window.resetsAt) - resetMs);
  return full.reduce<(typeof full)[number] | undefined>(
    (best, window) => (best === undefined || distance(window) < distance(best) ? window : best),
    undefined,
  )?.label;
}

export type DelegateLimitPlan =
  | { readonly type: "resume_at_reset" }
  | { readonly type: "hold" }
  | { readonly type: "retry"; readonly retryAt: string; readonly until: string }
  | { readonly type: "moved"; readonly seat: string; readonly model: string };

/** What a parent hears when its delegate hits a usage limit: the limit, its reset, T3's plan. */
export function delegateLimitNotice(input: {
  readonly taskId: string;
  readonly childThreadId: string;
  readonly seat: string;
  readonly limitLabel: string | undefined;
  readonly resetAt: string;
  readonly plan: DelegateLimitPlan;
}): { readonly text: string; readonly summary: string } {
  const limit =
    input.limitLabel === undefined ? "its usage limit" : `its "${input.limitLabel}" usage limit`;
  const head = `Delegated task ${input.taskId} in child thread ${input.childThreadId} hit ${limit} on ${input.seat}`;
  const result = "The task stays open and its result wakes this thread as usual.";
  switch (input.plan.type) {
    case "resume_at_reset":
      return {
        text: `${head}, which resets at ${input.resetAt}. T3 resumes it then. ${result} To run it elsewhere sooner, cancel it with task_cancel and delegate it again.`,
        summary: `Delegated task waits for its usage limit to reset at ${input.resetAt}`,
      };
    case "hold":
      return {
        text: `${head}, which resets at ${input.resetAt}. Resuming limited threads is turned off, so it holds until you resume it: send it a message in its thread once the limit resets. ${result} To run it elsewhere instead, cancel it with task_cancel and delegate it again.`,
        summary: `Delegated task holds on its usage limit until you resume it`,
      };
    case "retry":
      return {
        text: `${head}, and the provider still refused it after the reset it reported (${input.resetAt}). T3 retries it every ${DELEGATE_STALE_RESET_RETRY_MS / 60_000} minutes, next at ${input.plan.retryAt}, until ${input.plan.until}. ${result} To run it elsewhere sooner, cancel it with task_cancel and delegate it again.`,
        summary: `Delegated task retries its usage limit at ${input.plan.retryAt}`,
      };
    case "moved":
      return {
        text: `${head} (resets ${input.resetAt}). T3 moved it to ${input.plan.model} on ${input.plan.seat}, where it continues. ${result}`,
        summary: `Delegated task moved to ${input.plan.seat} after a usage limit`,
      };
  }
}
