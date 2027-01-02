// oxlint-disable effecttsgo/global-date -- the default clock formatter reads the local time zone.
import { mSource, msg, type M } from "gt-i18n";

import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import { startDeferralReasonText } from "./threadExecution.ts";
import { THREAD_STATUS_TEXT } from "./threadActivityAnnouncement.ts";
import { hasUnseenPermissionDenial, hasUnseenRunFailure } from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?:
    | Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest" | "startDeferral">
    | undefined;
  readonly startDeferral?: EnvironmentThreadShell["startDeferral"];
  readonly modelSelection?: EnvironmentThreadShell["modelSelection"] | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?:
    | Pick<
        EnvironmentThreadShell["source"],
        "latestRunQuiet" | "lastResultAt" | "attention" | "unansweredMessageIds"
      >
    | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput &
  ThreadUnseenCompletionInput &
  Parameters<typeof hasUnseenPermissionDenial>[0];

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  const attention = thread.source?.attention;
  const current = attention && attention.runId === thread.latestRun?.runId ? attention : null;
  if (current && current.kind !== "result") return false;
  // A later automated receipt must neither acknowledge an unread result nor announce it twice.
  const carried = current && current.sourceRunId !== current.runId;
  // A scheduled check that said nothing has no result to mark Done, but the one before it may.
  const completedAtMs = carried
    ? current.sourceCompletedAtMs
    : thread.source?.latestRunQuiet === true
      ? thread.source.lastResultAt?.epochMilliseconds
      : Date.parse(thread.latestRun?.completedAt ?? "");
  if (completedAtMs == null || !Number.isFinite(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return current !== null;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
export function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export function resolveThreadRequest(thread: ThreadListStatusInput) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return waitsOnlyOnUserAction(thread) ? "action" : "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  return null;
}

export type HeldStartDeferral = {
  readonly reason: NonNullable<
    NonNullable<EnvironmentThreadShell["source"]["startDeferral"]>
  >["reason"];
};

/** The deferral holding this thread's starting run, from whichever shape carried it. */
export function heldStartDeferral(
  thread: Pick<ThreadListStatusInput, "runtime" | "source" | "startDeferral">,
): HeldStartDeferral | null {
  if (
    thread.runtime !== null &&
    thread.runtime !== undefined &&
    thread.runtime.status !== "starting"
  ) {
    return null;
  }
  const held =
    thread.runtime?.startDeferral ?? thread.startDeferral ?? thread.source?.startDeferral;
  return held ?? null;
}

/** A held start's row label: waiting, and why. Null when the run is not held. */
export function heldStartDeferralLabel(
  thread: Pick<ThreadListStatusInput, "runtime" | "source" | "startDeferral">,
  resolve: M = mSource,
): string | null {
  const held = heldStartDeferral(thread);
  if (held === null) return null;
  return resolve(
    msg({
      context: "thread status: waiting for its turn to start, with the reason it waits",
    })`Waiting: ${{ reason: startDeferralReasonText(held.reason) }}`,
  );
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (heldStartDeferral(thread) !== null) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    if (thread.runtime.lastErrorClass !== "usage_limit") return "failed";
    // A thread moved to another instance is no longer held by the one that ran out.
    const moved =
      thread.modelSelection !== undefined &&
      thread.modelSelection.instanceId !== thread.runtime.providerInstanceId;
    return moved ? "ready" : "limited";
  }
  return "ready";
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  if ((status === "ready" || status === "failed") && thread.source?.unansweredMessageIds?.length)
    return "failed";
  // To everything but the row, a run that ended on blocked tool calls is a finished one.
  if (status === "ready" && hasUnseenPermissionDenial(thread)) return "action";
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}

/**
 * A limit's time in the reader's zone: the clock alone today, with the weekday on a later day
 * so a reset days ahead never reads as tonight.
 */
export function formatLimitClock(
  iso: string,
  nowMs: number,
  locale?: string,
  timeZone?: string,
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const day = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "short" });
  const sameDay = day.format(date) === day.format(new Date(nowMs));
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    ...(sameDay ? {} : { weekday: "short" }),
  }).format(date);
}

const defaultFormatClock = (iso: string) => formatLimitClock(iso, Date.now());

/**
 * When a limited thread can continue next: the seat the server plans to continue its latest
 * run on, else its own limit's reset.
 */
export function limitedThreadContinuesAt(thread: {
  readonly latestRun?: { readonly runId: string } | null;
  readonly runtime?: { readonly usageLimitResetAt?: string | null } | null;
  readonly limitContinuation?: { readonly runId: string; readonly at: string } | null;
}): string | null {
  const plan = thread.limitContinuation;
  if (plan != null && plan.runId === thread.latestRun?.runId) return plan.at;
  return thread.runtime?.usageLimitResetAt ?? null;
}

/**
 * A limited thread's status, with the time its limit resets when that is known and still ahead
 * (see `limitResetAhead`): the time it can continue, and with auto-resume armed the time it does.
 */
export function limitedThreadStatusLabel(input: {
  readonly resetAheadAt: string | null | undefined;
  readonly formatClock?: ((iso: string) => string) | undefined;
  readonly resolve?: M | undefined;
}): string {
  const resolve = input.resolve ?? mSource;
  const clock = input.resetAheadAt
    ? (input.formatClock ?? defaultFormatClock)(input.resetAheadAt)
    : "";
  return clock
    ? resolve(
        msg({
          context: "thread status: usage limited until the time its limit resets",
        })`Limited · ${{ time: clock }}`,
      )
    : resolve(msg({ context: "thread status: usage limited" })`Limited`);
}

/** Whether a limited thread's reset is still ahead; a row subscribes to this, not the clock. */
export function limitResetAhead(resetAt: string | null | undefined, nowMs: number): boolean {
  return resetAt ? Date.parse(resetAt) > nowMs : false;
}

/**
 * Plain standalone state summary for an opened thread whose latest completed turn declared
 * why it needs the user (`input` or `result`). Keeps an ask or result readable on open even
 * when the last message references an earlier turn.
 */
export function activeThreadAttentionSummary(
  thread:
    | Pick<EnvironmentThreadShell, "latestRun" | "settledOverride" | "source">
    | null
    | undefined,
) {
  if (!thread || thread.settledOverride === "settled") return null;
  if (thread.latestRun?.status !== "completed") return null;
  const attention = thread.source.attention;
  if (!attention || attention.runId !== thread.latestRun.runId) return null;
  if (attention.kind !== "input" && attention.kind !== "result") return null;
  const summary = attention.summary?.trim();
  if (!summary) return null;
  return {
    kind: attention.kind,
    label: attention.kind === "input" ? THREAD_STATUS_TEXT.input : THREAD_STATUS_TEXT.done,
    summary,
  } as const;
}
