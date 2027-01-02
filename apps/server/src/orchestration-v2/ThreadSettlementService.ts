import {
  LAST_TURN_WAIT_HOLD_MS,
  backgroundTaskOwesWake,
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  jobHoldsCompletion,
  isPullRequestWatchTask,
  shellLastTurn,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveProjectScripts, settleProjectScript } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { CommandId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import type { ThreadPullRequestSnapshot } from "@t3tools/contracts/threadPullRequest";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as FiberMap from "effect/FiberMap";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as DeviceService from "../device/DeviceService.ts";
import * as GitManager from "../git/GitManager.ts";
import {
  ATTENTION_TURN_CHANGED_MESSAGE,
  decideThreadAttention,
  needsReview,
  protectsReview,
  resultReadDueAt,
  routineReceipt,
} from "./threadAttention.ts";
import { isDecisionQuestion } from "./decisionQuestion.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeForegroundWorkTracker } from "./foregroundWork.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  legacyThreadPullRequestKey,
  resolveThreadPullRequestChains,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import { makeNoPullRequestRechecks } from "./noPullRequestRechecks.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { QUIET_AFTER_MS, QUIET_SYNC_INTERVAL_MS } from "./PullRequestSyncReactor.ts";
import {
  DELEGATED_LIMIT_RECOVERY_WAIT_MESSAGE,
  pendingLimitRecoveryAutoResume,
} from "./usageLimitRecovery.ts";
import { isSnoozeSignal, jobWakesThread, snoozeNeedsUser } from "./ThreadSnooze.ts";
import { evaluateSettlementEvidence, settlementRefusalReason } from "./settlementEvidence.ts";

type SettlementPullRequest = Pick<ThreadPullRequestSnapshot, "state" | "closedAt" | "mergedAt"> & {
  readonly key?: string;
  readonly explicitlyLinked?: boolean;
};

const DAY_MS = 24 * 60 * 60 * 1_000;
const SETTLE_SCRIPT_SLOT_TIMEOUT = "5 minutes";

/** A restart continuation refuses settlement until it lands; the next sweep retries. */
const isRestartContinuationRefusal = (cause: Cause.Cause<unknown>): boolean => {
  const error = Cause.squash(cause) as { readonly _tag?: unknown; readonly cause?: unknown };
  return (
    error._tag === "OrchestratorDispatchError" &&
    error.cause === Orchestrator.RESTART_CONTINUATION_WAIT_MESSAGE
  );
};

function toMillis(value: DateTime.Utc | null | undefined): number | null {
  return value == null ? null : DateTime.toEpochMillis(value);
}

function latestMillis(values: ReadonlyArray<number | null>): number | null {
  let latest: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (latest === null || value > latest) latest = value;
  }
  return latest;
}

function threadActivityAtMs(thread: ProjectionStore.ProjectionSettlementCandidate): number {
  return (
    latestMillis([
      toMillis(thread.latestUserMessageAt),
      toMillis(thread.latestRunRequestedAt),
      toMillis(thread.latestRunStartedAt),
      toMillis(thread.latestRunCompletedAt),
    ]) ?? DateTime.toEpochMillis(thread.createdAt)
  );
}

function pullRequestMatchesProject(
  pullRequest: GitManager.GitBranchPullRequest,
  project: {
    readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
  },
): boolean {
  return (
    pullRequest.repositoryKey !== null &&
    project.repositoryIdentity != null &&
    sourceControlDefinitions.canonicalRepositoryKey(pullRequest.repositoryKey) ===
      sourceControlDefinitions.canonicalRepositoryKey(project.repositoryIdentity.canonicalKey)
  );
}

function branchPullRequestKey(pullRequest: GitManager.GitBranchPullRequest): string | null {
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(pullRequest.url)?.link;
  if (parsed !== undefined && parsed.number === pullRequest.number) {
    return threadPullRequestKeyOf(parsed);
  }
  const separator = pullRequest.repositoryKey?.indexOf("/") ?? -1;
  if (pullRequest.repositoryKey == null || separator <= 0) return null;
  return threadPullRequestKeyOf({
    host: pullRequest.repositoryKey.slice(0, separator),
    repository: pullRequest.repositoryKey.slice(separator + 1),
    number: pullRequest.number,
  });
}

const branchSettlementResult = <E, R>(
  pullRequest: GitManager.GitBranchPullRequest | null,
  explicitlyLinked: Effect.Effect<ReadonlySet<string>, E, R>,
): Effect.Effect<SettlementPullRequest | null, E, R> => {
  if (pullRequest === null || pullRequest.state === "open") return Effect.succeed(pullRequest);
  const key = branchPullRequestKey(pullRequest);
  if (key === null) return Effect.succeed(pullRequest);
  return Effect.map(explicitlyLinked, (linked) => ({
    ...pullRequest,
    key,
    explicitlyLinked: linked.has(key),
  }));
};

type SettlementPullRequestLink = NonNullable<
  ProjectionStore.ProjectionSettlementCandidate["pullRequests"]
>[number];

function terminalTimeMs(value: string | null | undefined): number {
  if (value == null) return Number.NEGATIVE_INFINITY;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp;
}

/** When the linked pull request merged or closed, or -Infinity if it has not. */
function linkTerminalAtMs({ snapshot }: SettlementPullRequestLink): number {
  return terminalTimeMs(snapshot?.state === "merged" ? snapshot.mergedAt : snapshot?.closedAt);
}

/** Exclude links added after merge or close; they record completed work rather than outcomes this thread awaits. */
function settlementPullRequestLinks(
  links: ReadonlyArray<SettlementPullRequestLink>,
): ReadonlyArray<SettlementPullRequestLink> {
  return visibleThreadPullRequests(links).filter((link) => {
    if (link.snapshot === null || link.snapshot.state === "open") return true;
    const linkedAtMs = Date.parse(link.linkedAt);
    return Number.isNaN(linkedAtMs) || linkTerminalAtMs(link) >= linkedAtMs;
  });
}

// Agents also link PRs they handle from another checkout. A branch name alone
// can match a different repository or a fork.
function threadOwnsPullRequest(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  branchLink?: SettlementPullRequestLink,
) {
  const branch = thread.branchPullRequest && legacyThreadPullRequestKey(thread.branchPullRequest);
  return (link: SettlementPullRequestLink) =>
    link === branchLink ||
    link.source === "created" ||
    link.source === "manual" ||
    link.reviewTarget === true ||
    (link.snapshot?.state === "merged" &&
      thread.settleOnMerge?.[threadPullRequestKeyOf(link)] === true) ||
    (branch != null && threadPullRequestKeysEqual(link, branch));
}

function latestOwnedPullRequest(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  links: ReadonlyArray<SettlementPullRequestLink>,
  branchLink: SettlementPullRequestLink | undefined,
) {
  const owns = threadOwnsPullRequest(thread, branchLink);
  if (!links.some(owns)) return null;
  const candidates = links.every(owns)
    ? links
    : resolveThreadPullRequestChains(links).flatMap(({ layers }) =>
        layers.some(owns) ? layers : [],
      );
  const latest = candidates.reduce((current, candidate) =>
    linkTerminalAtMs(candidate) > linkTerminalAtMs(current) ? candidate : current,
  );
  return latest.snapshot && { ...latest.snapshot, key: threadPullRequestKeyOf(latest) };
}

function needsPullRequestLookup(thread: ProjectionStore.ProjectionSettlementCandidate): boolean {
  const links = visibleThreadPullRequests(thread.pullRequests ?? []);
  if (links.length === 0) return true;
  // Never look up a legacy link again after the link-time check excluded it.
  if (thread.linkedPullRequest != null) return false;
  const owns = threadOwnsPullRequest(thread);
  return links.every(
    (link) => link.snapshot !== null && link.snapshot.state !== "open" && !owns(link),
  );
}

const isDispatchError = Schema.is(Orchestrator.OrchestratorDispatchError);

/** Absolute age bounds clock skew in both directions and expires stale pre-adoption data. */
export function threadHasQueuedTurnStart(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "latestUserMessageAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
    | "latestRunId"
    | "status"
  >,
  nowMs: number,
): boolean {
  const messageAtMs = toMillis(thread.latestUserMessageAt);
  if (messageAtMs === null || thread.status === "failed") return false;
  const age = nowMs - messageAtMs;
  if (Number.isNaN(age) || Math.abs(age) > Orchestrator.QUEUED_TURN_START_GRACE_MS) return false;
  if (thread.latestRunId === null) return true;
  return [
    toMillis(thread.latestRunRequestedAt),
    toMillis(thread.latestRunStartedAt),
    toMillis(thread.latestRunCompletedAt),
  ].every((value) => value === null || value < messageAtMs);
}

function pullRequestSettles(
  thread: Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    "createdAt" | "latestResumingMessageAt" | "settledOverride" | "snoozedAt" | "settleOnMerge"
  >,
  pullRequest: SettlementPullRequest,
  autoSettleOnMerge: boolean,
): boolean {
  if (pullRequest.state === "open") return false;
  if (pullRequest.state === "merged") {
    if (!autoSettleOnMerge) return false;
    if (pullRequest.key !== undefined && thread.settleOnMerge?.[pullRequest.key] === false)
      return false;
  }
  const terminalAt = pullRequest.state === "merged" ? pullRequest.mergedAt : pullRequest.closedAt;
  if (terminalAt == null) return false;
  const userAnchorMs = latestMillis([
    toMillis(thread.createdAt),
    toMillis(thread.latestResumingMessageAt),
    thread.settledOverride === "active" ? toMillis(thread.snoozedAt) : null,
  ]);
  if (userAnchorMs === null) return false;
  const pullRequestAtMs = Date.parse(terminalAt);
  if (Number.isNaN(pullRequestAtMs)) return false;
  return pullRequestAtMs >= userAnchorMs;
}

export function isAutoSettlementCandidate(
  thread: Omit<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">,
  nowMs: number,
): boolean {
  if (thread.unansweredMessageIds?.length) return false;
  if (thread.archivedAt !== null || thread.settledOverride === "settled") return false;
  if (
    thread.settledOverride === "active" &&
    (thread.snoozedAt == null || !isSnoozed(thread, nowMs))
  ) {
    return false;
  }
  if (thread.pinnedAt != null || thread.autoSettleDisabledAt != null) return false;
  if (thread.pendingRuntimeRequest !== null) return false;
  // Blocked tool calls wait until the user has seen them. A delegated thread's outcome goes to
  // its parent instead.
  if (thread.hasUnseenPermissionDenial === true && !isDelegatedAppThread(thread)) return false;
  // A guest is waiting on the owner; settling would hide the Request.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  if (thread.activityRunStatus != null) return false;
  const pendingTasks = thread.pendingBackgroundTasks ?? [];
  // Settling ends the session's work, so a wait the last turn left running holds the thread.
  const lastTurn = shellLastTurn(thread);
  if (pendingTasks.some((task) => backgroundTaskOwesWake(task, lastTurn, nowMs))) return false;
  // Settling ends a watch, which would silently drop a reviewer's later comments.
  if (pendingTasks.some(isPullRequestWatchTask) || backgroundWorkNeedsUserAction(pendingTasks))
    return false;
  // A held queued run still owns the next turn.
  if (thread.status === "queued" && thread.latestRunQueueHeld === true) return false;
  // A waiting run is blocked on its card; settling would hide the question.
  if (thread.status === "waiting") return false;
  return !threadHasQueuedTurnStart(thread, nowMs);
}

export const isSnoozed = ProjectionStore.isSnoozed;

/**
 * How long a waiting thread stays hidden if its wake is lost. Not a predicted finish: tasks
 * carry no estimate, so the follow-up run completing is the wake signal and surfaces the
 * thread within a sweep. This bound, the same one the last-turn hold uses, is only the
 * dead-man's switch for a wake that never comes.
 */
export const WAITING_SNOOZE_TOTAL_MS = LAST_TURN_WAIT_HOLD_MS;

/**
 * The last run ended, nothing is pending for the user, and background work the agent started
 * still owes it a wake (a command or subagent from that turn, or work that holds completion).
 * Such a thread has nothing for the user to look at yet, so it waits snoozed instead of
 * settling into Done at each intermediate message. Failures never count: they need the user.
 */
export function threadWaitsOnBackgroundWork(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  nowMs: number,
): boolean {
  if (thread.unansweredMessageIds?.length) return false;
  if (thread.archivedAt !== null || thread.settledOverride === "settled") return false;
  if (thread.pinnedAt != null || thread.autoSettleDisabledAt != null) return false;
  if (thread.pendingRuntimeRequest !== null) return false;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  if (thread.activityRunStatus != null) return false;
  if (thread.status === "failed") return false;
  if (thread.latestRunId === null || thread.latestRunCompletedAt === null) return false;
  if (threadHasQueuedTurnStart(thread, nowMs)) return false;
  return backgroundWakePending(thread, nowMs);
}

function backgroundWakePending(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  nowMs: number,
) {
  const lastTurn = shellLastTurn(thread);
  return (thread.pendingBackgroundTasks ?? []).some(
    (task) =>
      // A record tied to an ended earlier run never recreates a wait under a later completed
      // run: a terminated command leaves its poll record pending, and any later run completing
      // after an explicit unsnooze would otherwise re-park the thread on it. Work with no run
      // to attribute (a still-running subagent) has no ended run, so it keeps counting.
      (task.runId === undefined || String(task.runId) === String(thread.latestRunId)) &&
      backgroundTaskOwesWake(task, lastTurn, nowMs),
  );
}

export const USAGE_LIMIT_SNOOZE_BUFFER_MS = 5 * 60 * 1_000;

export interface ThreadWaitSignal {
  readonly untilMs: number;
  readonly signal: "usage-limit-reset" | "background-wake" | "pr-watch" | "job";
}

// Recognize only the service's own reasons, including waits left by older servers.
const automaticReasons = new Set([
  "signal:decide-card",
  "signal:idle-default",
  "signal:queue-held",
  "signal:queue-retry",
  "signal:usage-limit-reset",
  "signal:background-wake",
  "signal:pr-watch",
  "signal:job",
]);

const ACTIONABLE_NEXT_STEP =
  /\bnext step\s*[:\-\u2013\u2014]\s*(merge|push|release|deploy|fix|rerun|re-run|commit|implement|write|create|run|start|add|remove|correct|update|investigate)\b/i;

/**
 * The last message hands the next move to the agent (merge it, rerun the release, fix it), so
 * the thread is solvable work, not a wait: clock-based auto-snooze must never park it.
 */
export function hasActionableNextStep(
  thread: ProjectionStore.ProjectionSettlementCandidate,
): boolean {
  return ACTIONABLE_NEXT_STEP.test(thread.latestAssistantTextTail ?? "");
}

export function emulatorOwnerFinished(
  owner: Pick<
    OrchestrationV2ThreadShell,
    | "activeRunId"
    | "activityRunStatus"
    | "archivedAt"
    | "deletedAt"
    | "handoffBlocked"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "settledOverride"
  >,
): boolean {
  return (
    (owner.settledOverride === "settled" ||
      owner.archivedAt !== null ||
      owner.deletedAt !== null) &&
    owner.activeRunId === null &&
    owner.activityRunStatus == null &&
    owner.handoffBlocked !== true &&
    owner.pendingRuntimeRequest === null &&
    !backgroundWorkHoldsCompletion(owner.pendingBackgroundTasks ?? [])
  );
}

export function threadWaitSnoozeUntil(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  nowMs: number,
  jobPending = false,
): ThreadWaitSignal | null {
  if (thread.unansweredMessageIds?.length) return null;
  if (thread.archivedAt !== null || thread.settledOverride != null) return null;
  if (thread.pinnedAt != null || thread.autoSettleDisabledAt != null) return null;
  if (snoozeNeedsUser(thread) || thread.activityRunStatus != null) return null;
  if (needsReview(thread) || hasActionableNextStep(thread)) return null;
  const completed = toMillis(thread.latestRunCompletedAt);
  if (
    completed === null ||
    thread.latestRunId === null ||
    (toMillis(thread.lastSnoozeWakeAt) ?? -Infinity) >= completed
  )
    return null;
  const bound = completed + WAITING_SNOOZE_TOTAL_MS;
  if (
    thread.status === "failed" &&
    thread.lastErrorClass === "usage_limit" &&
    thread.usageLimitResetAt != null
  ) {
    const resetMs = Date.parse(thread.usageLimitResetAt);
    return resetMs > nowMs && resetMs <= bound
      ? { untilMs: resetMs + USAGE_LIMIT_SNOOZE_BUFFER_MS, signal: "usage-limit-reset" }
      : null;
  }
  // Queued work has its own recovery policy. The command handler refuses to snooze it.
  if (thread.status !== "completed" || threadHasQueuedTurnStart(thread, nowMs)) return null;
  if (jobPending) return { untilMs: Date.parse(INDEFINITE_SNOOZE_UNTIL), signal: "job" };
  if (bound <= nowMs) return null;
  if (threadWaitsOnBackgroundWork(thread, nowMs))
    return { untilMs: bound, signal: "background-wake" };
  if (thread.pendingBackgroundTasks?.some(isPullRequestWatchTask))
    return { untilMs: bound, signal: "pr-watch" };
  return null;
}

function threadResultReadDueAt(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  attention: ProjectionStore.ProjectionSettlementCandidate["attention"],
  nowMs: number,
) {
  // An unapproved plan waits on the user without a runtime request.
  if (thread.hasActionableProposedPlan) return null;
  const snoozedUntilMs = toMillis(thread.snoozedUntil);
  return resultReadDueAt({
    attention,
    runId: thread.latestRunId,
    completedAt: thread.latestRunCompletedAt,
    lastVisitedAt: thread.lastVisitedAt,
    openedAt: thread.opens?.openedAt,
    wokeAtMs: Math.max(
      toMillis(thread.lastSnoozeWakeAt) ?? 0,
      snoozedUntilMs !== null && snoozedUntilMs <= nowMs ? snoozedUntilMs : 0,
    ),
    text: thread.latestAssistantTextTail,
  });
}

function threadResultWasRead(
  thread: ProjectionStore.ProjectionSettlementCandidate,
  attention: ProjectionStore.ProjectionSettlementCandidate["attention"],
  nowMs: number,
) {
  const dueAt = threadResultReadDueAt(thread, attention, nowMs);
  return dueAt !== null && dueAt <= nowMs;
}

function routineCompletion(thread: ProjectionStore.ProjectionSettlementCandidate) {
  return (
    thread.hasHumanParticipation === false &&
    thread.latestRunQuiet !== true &&
    thread.status === "completed" &&
    thread.latestRunId !== null &&
    thread.latestRunCompletedAt != null &&
    thread.settledOverride == null &&
    thread.lineage.parentThreadId === null &&
    thread.historyOrigin !== "v1_import" &&
    thread.snoozedUntil == null &&
    (toMillis(thread.lastSnoozeWakeAt) ?? -Infinity) <
      DateTime.toEpochMillis(thread.latestRunCompletedAt) &&
    !thread.pendingBackgroundTasks?.length &&
    !thread.pullRequests?.length &&
    thread.branchPullRequest == null &&
    thread.linkedPullRequest == null &&
    !needsReview(thread) &&
    !hasActionableNextStep(thread)
  );
}

/**
 * Another open thread in the worktree may still need what a settle script tears down, so only the
 * last one to leave runs it. Children that leave cleanup to a parent there, archived or not, don't
 * hold it back.
 */
export function worktreeUsedByOtherThread(
  threadId: ThreadId,
  worktree: {
    readonly threads: ReadonlyArray<
      Pick<OrchestrationV2ThreadShell, "id" | "settledOverride" | "lineage">
    >;
    readonly archivedThreads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>;
  },
): boolean {
  const ids = new Set([...worktree.threads, ...worktree.archivedThreads].map(({ id }) => id));
  return worktree.threads.some(
    (other) =>
      other.id !== threadId &&
      other.settledOverride !== "settled" &&
      (other.lineage.parentThreadId === null || !ids.has(other.lineage.parentThreadId)),
  );
}

export function resolveAutoSettlementAt(input: {
  readonly thread: ProjectionStore.ProjectionSettlementCandidate;
  readonly pullRequest: SettlementPullRequest | null;
  readonly nowMs: number;
  readonly autoSettleAfterDays: number | null;
  readonly autoSettleOnMerge: boolean;
  readonly autoSettleKeepPullRequests?: boolean;
}): DateTime.Utc | null {
  const { thread } = input;
  let pullRequest = input.pullRequest;
  let savedLinks = thread.pullRequests ?? [];
  let branchLink: SettlementPullRequestLink | undefined;
  if (pullRequest?.explicitlyLinked) {
    // Threads share a branch lookup, not its ownership. Use the lookup's terminal
    // time before filtering late links: the saved snapshot may not have it yet.
    const key = pullRequest.key;
    const index = savedLinks.findIndex((link) => threadPullRequestKeyOf(link) === key);
    const link = savedLinks[index];
    if (!link?.snapshot || link.snapshot.state === "open") return null;
    // Either read can predate a reopen. A merge is final; otherwise use the latest close.
    const { snapshot } = link;
    branchLink = {
      ...link,
      snapshot: {
        ...snapshot,
        state: snapshot.state === "merged" ? "merged" : pullRequest.state,
        mergedAt: snapshot.mergedAt ?? pullRequest.mergedAt,
        closedAt:
          terminalTimeMs(snapshot.closedAt) > terminalTimeMs(pullRequest.closedAt)
            ? snapshot.closedAt
            : pullRequest.closedAt,
      },
    };
    savedLinks = savedLinks.with(index, branchLink);
  }
  const links = settlementPullRequestLinks(savedLinks);
  if (branchLink && !links.includes(branchLink)) return null;
  // An open or never-synced link means the pull request may not have finished,
  // so only inactivity can settle the thread, never a merged or closed lookup.
  const hasUnfinishedLink = links.some(
    (link) => link.snapshot === null || link.snapshot.state === "open",
  );
  if (hasUnfinishedLink) {
    pullRequest = null;
  } else if (links.length > 0) {
    pullRequest = latestOwnedPullRequest(thread, links, branchLink) ?? input.pullRequest;
  }
  if (!isAutoSettlementCandidate(thread, input.nowMs)) return null;
  const activityAtMs = threadActivityAtMs(thread);
  if (pullRequest !== null && pullRequestSettles(thread, pullRequest, input.autoSettleOnMerge)) {
    return DateTime.makeUnsafe(activityAtMs);
  }
  // Snooze defers inactivity settlement only; a finished pull request still settles the thread.
  // A subagent's request never ends that deferral: the parent must not settle while it waits.
  if (isSnoozed(thread, input.nowMs, false)) return null;
  const hasPullRequest =
    links.length > 0 ||
    pullRequest !== null ||
    thread.linkedPullRequest != null ||
    thread.branchPullRequest != null;
  if (input.autoSettleKeepPullRequests === true && hasPullRequest) return null;
  if (!hasPullRequest && threadResultWasRead(thread, thread.attention, input.nowMs)) {
    return DateTime.makeUnsafe(activityAtMs);
  }
  if (input.autoSettleAfterDays === null) return null;
  const snoozedUntilMs = toMillis(thread.snoozedUntil);
  const timerWakeAtMs =
    snoozedUntilMs !== null && snoozedUntilMs <= input.nowMs ? snoozedUntilMs : null;
  const inactivityAtMs =
    latestMillis([activityAtMs, toMillis(thread.lastSnoozeWakeAt), timerWakeAtMs]) ?? activityAtMs;
  return inactivityAtMs < input.nowMs - input.autoSettleAfterDays * DAY_MS
    ? DateTime.makeUnsafe(inactivityAtMs)
    : null;
}

class ThreadSettlementServiceV2 extends Context.Service<
  ThreadSettlementServiceV2,
  {
    readonly start: (releases?: Stream.Stream<ThreadId>) => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
    readonly checkAutomationSettlement: (
      threadId: ThreadId,
      expectedRunId: RunId,
    ) => Effect.Effect<boolean, ProjectionStore.ProjectionStoreV2Error>;
  }
>()("t3/orchestration-v2/ThreadSettlementService/ThreadSettlementServiceV2") {}

function autoSettlementConfigured(
  settings: import("@t3tools/contracts/settings").ServerSettings,
): boolean {
  if (settings.sidebarAutoSettleOnMerge || settings.sidebarAutoSettleAfterDays !== null) {
    return true;
  }
  return Object.values(settings.projectSettingsOverrides).some(
    (entry) =>
      entry.sidebarAutoSettleOnMerge === true ||
      (entry.sidebarAutoSettleAfterDays !== undefined && entry.sidebarAutoSettleAfterDays !== null),
  );
}

function autoSettlementSettingsKey(
  settings: import("@t3tools/contracts/settings").ServerSettings,
): string {
  return JSON.stringify([
    settings.autoSnoozeWaitingThreads,
    settings.sidebarAutoSettleOnMerge,
    settings.sidebarAutoSettleAfterDays,
    settings.sidebarAutoSettleKeepPullRequests,
    Object.entries(settings.projectSettingsOverrides)
      .filter(
        ([, entry]) =>
          entry.sidebarAutoSettleOnMerge !== undefined ||
          entry.sidebarAutoSettleAfterDays !== undefined ||
          entry.sidebarAutoSettleKeepPullRequests !== undefined,
      )
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([projectId, entry]) => [
        projectId,
        entry.sidebarAutoSettleOnMerge ?? "inherit",
        entry.sidebarAutoSettleAfterDays === undefined
          ? "inherit"
          : entry.sidebarAutoSettleAfterDays,
        entry.sidebarAutoSettleKeepPullRequests ?? "inherit",
      ]),
  ]);
}

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitManager.GitManager;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const devices = yield* Effect.serviceOption(DeviceService.DeviceService);
  // A shell merge or close sends no event, and the branch lookup caches an open pull request for
  // a minute, so these threads' next lookup reads the host fresh.
  const shellClosedThreads = new Set<ThreadId>();
  // Each summary read can be a host CLI process (one `az` per read on Azure DevOps), so a quiet
  // open pull request is read on the sync reactor's quiet cadence rather than every sweep.
  const quietOpenReadAt = new Map<string, number>();
  const quietReadKey = (reference: {
    readonly projectId: string;
    readonly repository: string;
    readonly number: number;
  }) => `${reference.projectId}\0${reference.repository.toLowerCase()}\0${reference.number}`;
  // A host can finish a merge minutes after the app's merge action and its refresh, and Azure's
  // updatedAt never moves while open, so pull requests stay on the fast cadence for a while after.
  // Sweeps that started before the pause fail the same check, so their reads record nothing.
  let quietPausedAtMs = Number.NEGATIVE_INFINITY;
  const pauseQuietReads = Effect.fn("ThreadSettlementServiceV2.pauseQuietReads")(function* () {
    quietPausedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
    quietOpenReadAt.clear();
  });
  const terminals = yield* TerminalManager.TerminalManager;
  const projectScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  // Repeated thread.settled retains settledAt; run the action only once per settlement.
  // After a slot timeout several shells can cover the same settlement. Zero means completed.
  const settleActions = new Map<
    ThreadId,
    { at: number; pendingWrites: number; waiting: boolean }
  >();
  const noPullRequestRechecks = makeNoPullRequestRechecks();
  // A run seen completing, kept only until the thread's next targeted sweep. A quiet check settles
  // its thread then or never, so a guard lifted later or a restart does not settle it.
  const completedRunIds = new Map<ThreadId, RunId>();
  const terminalHolds = new Set<ThreadId>();
  const terminalBusy = Effect.fnUntraced(function* (threadId: ThreadId) {
    terminalHolds.add(threadId);
    if (yield* terminals.hasActiveSubprocess({ threadId })) return true;
    terminalHolds.delete(threadId);
    return false;
  });

  // A finished run is not proof the work shipped. Refuse automatic settlement when the
  // latest assistant message says the work stayed open, is only partly verified, rests
  // on another thread's promise, or lives only on a branch ahead of the default branch.
  // Delegated threads settle on their parent's receipt of the result, not on this gate.
  const settlementGateAllows = Effect.fnUntraced(function* (
    thread: ProjectionStore.ProjectionSettlementCandidate,
    pullRequest: SettlementPullRequest | null,
    routine: boolean,
    preRead?: {
      readonly latestAssistant:
        | ProjectionStore.ProjectionRecords<"messages">["messages"][number]
        | undefined;
    },
  ) {
    if (isDelegatedAppThread(thread)) return true;
    const latestAssistant =
      preRead !== undefined
        ? preRead.latestAssistant
        : (yield* projections.getThreadRecords(thread.id, ["messages"], {
            messageRoles: ["assistant"],
            recentMessageLimit: 1,
          })).messages[0];
    if (latestAssistant?.streaming) return false;
    if (
      routine &&
      (latestAssistant === undefined ||
        latestAssistant.createdBy !== "agent" ||
        latestAssistant.runId !== thread.latestRunId ||
        latestAssistant.attachments.length > 0 ||
        !routineReceipt.test(latestAssistant.text.trim()))
    )
      return false;
    if (latestAssistant !== undefined && isDecisionQuestion(latestAssistant.text)) {
      yield* Effect.logDebug("automatic settlement refused: awaiting user decision", {
        threadId: thread.id,
      });
      return false;
    }
    const mergedPullRequest =
      pullRequest?.state === "merged" ||
      (thread.pullRequests ?? []).some((link) => link.snapshot?.state === "merged");
    let branchAheadOfDefault: number | null = null;
    if (!mergedPullRequest && thread.branch !== null) {
      const cwd =
        thread.worktreePath ??
        (yield* projectStore
          .listShells({ projectIds: [thread.projectId] })
          .pipe(Effect.orElseSucceed(() => [])))[0]?.workspaceRoot ??
        null;
      if (cwd !== null) {
        branchAheadOfDefault = yield* git.status({ cwd }).pipe(
          Effect.map((status) => status.aheadOfDefaultCount ?? null),
          Effect.orElseSucceed(() => null),
        );
      }
      if (routine && branchAheadOfDefault === null) return false;
    }
    const result = evaluateSettlementEvidence({
      latestAssistantText: latestAssistant?.text ?? null,
      branchAheadOfDefault,
      evidence: { mergedPullRequest },
    });
    if (!result.allowed) {
      yield* Effect.logDebug("automatic settlement refused by evidence gate", {
        threadId: thread.id,
        reason: settlementRefusalReason(result),
      });
    }
    return result.allowed;
  });

  const checkAutomationSettlement = Effect.fnUntraced(function* (
    threadId: ThreadId,
    expectedRunId: RunId,
  ) {
    const candidates = yield* projections.getSettlementCandidates(threadId);
    const thread = candidates.find((candidate) => candidate.id === threadId);
    if (thread === undefined) return false;
    if (thread.latestRunId !== expectedRunId) return false;
    // Automation settlement never takes the delegated bypass in the shared gate, and
    // only a runnable top-level thread is in scope.
    if (isDelegatedAppThread(thread)) return false;
    if (thread.lineage.parentThreadId !== null) return false;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (!isAutoSettlementCandidate(thread, nowMs)) return false;
    if (yield* terminalBusy(threadId)) return false;
    const records = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["assistant"],
      recentMessageLimit: 1,
    });
    const [latestAssistant] = records.messages;
    if (latestAssistant?.runId !== expectedRunId) return false;
    return yield* settlementGateAllows(thread, null, false, { latestAssistant });
  });

  const deadlines = yield* FiberMap.make<ThreadId>();
  const scheduleDeadline = (id: ThreadId, at: number, now: number): Effect.Effect<void> =>
    FiberMap.run(
      deadlines,
      id,
      Effect.sleep(at - now).pipe(Effect.andThen(() => enqueueThread(id))),
    ).pipe(Effect.asVoid);

  const sweep = Effect.fn("ThreadSettlementServiceV2.sweep")(function* (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) {
    // Consume before any yield; a completion that arrives during this sweep queues a rerun.
    const completedRunId = threadId === undefined ? undefined : completedRunIds.get(threadId);
    if (threadId !== undefined) completedRunIds.delete(threadId);
    const routine = new Set<ThreadId>();
    const review = new Set<ThreadId>();
    const settlesWithoutTimer = (thread: ProjectionStore.ProjectionSettlementCandidate) =>
      isDelegatedAppThread(thread) ||
      routine.has(thread.id) ||
      (thread.latestRunQuiet === true && thread.latestRunId === completedRunId);
    // A thread that is not a candidate now (still running) must not keep a merged PR's quiet entry.
    if (mergedPullRequest !== null) yield* pauseQuietReads();
    const settings = yield* settingsService.getSettings;
    const automaticSettlementEnabled = autoSettlementConfigured(settings);
    const threads = yield* projections.getSettlementCandidates(threadId);
    if (threads.length === 0) return;
    let projectShells = threadId === undefined ? yield* projectStore.listShells() : [];
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    for (const [key, readAtMs] of quietOpenReadAt) {
      if (nowMs - readAtMs >= QUIET_SYNC_INTERVAL_MS) quietOpenReadAt.delete(key);
    }
    const waitingSnoozedIds = new Set<ThreadId>();
    yield* Effect.forEach(
      threads,
      (thread) =>
        Effect.gen(function* () {
          const id = thread.id;
          const until = toMillis(thread.snoozedUntil);
          const automatic = automaticReasons.has(thread.snoozeReason ?? "");
          const jobs = yield* projections.getThreadJobHolds(id);
          // Same run scoping as background tasks: a job that ended before the latest run
          // completed is stale evidence for a new wait, however long its wake stays owed.
          // Its wake still delivers through the jobs sweep; it just cannot re-park the thread.
          const completedMs = toMillis(thread.latestRunCompletedAt) ?? 0;
          const jobPending = jobs.some(
            (job) =>
              job.running ||
              (jobHoldsCompletion(job) && (job.endedAtMs === null || job.endedAtMs >= completedMs)),
          );
          const jobWakes = jobs.some((job) =>
            jobWakesThread(job, toMillis(thread.latestRunCompletedAt)),
          );
          const unsnooze = () =>
            orchestrator.dispatch({
              type: "thread.unsnooze",
              commandId: CommandId.make(
                `server:waiting-unsnooze:${id}:${toMillis(thread.snoozedAt)}:${until}:${toMillis(thread.updatedAt)}`,
              ),
              threadId: id,
              snapshotAt: thread.updatedAt,
              reason: "system",
            });
          const reason = thread.snoozeReason;
          if (until !== null && isSnoozeSignal(reason) && snoozeNeedsUser(thread)) {
            waitingSnoozedIds.add(id);
            yield* unsnooze();
            return;
          }
          if (until !== null && reason === "signal:job" && thread.snoozeJobIds !== undefined) {
            waitingSnoozedIds.add(id);
            const recorded = thread.snoozeJobIds;
            if (jobs.some((job) => job.running && recorded.includes(job.jobId))) return;
            yield* unsnooze();
            return;
          }
          if (
            until !== null &&
            isSnoozeSignal(reason) &&
            (until === Date.parse(INDEFINITE_SNOOZE_UNTIL) ||
              (thread.settledOverride === "settled" && reason !== "signal:job"))
          ) {
            waitingSnoozedIds.add(id);
            if (reason === "signal:user-resume") return;
            if (reason === "signal:job" && jobWakes) return;
            if (reason === "signal:background-wake" && backgroundWakePending(thread, nowMs)) return;
            if (
              reason === "signal:pr-watch" &&
              thread.pendingBackgroundTasks?.some(isPullRequestWatchTask)
            )
              return;
            if (reason === "signal:usage-limit-reset" && thread.status === "failed") {
              const shell = yield* projections.getThreadShell(id);
              if (
                shell?.latestRunId === thread.latestRunId &&
                shell.lastErrorClass === "usage_limit"
              ) {
                const reset =
                  Date.parse(shell.usageLimitResetAt ?? "") + USAGE_LIMIT_SNOOZE_BUFFER_MS;
                if (reset > nowMs) {
                  yield* scheduleDeadline(id, reset, nowMs);
                  return;
                }
              }
            }
            yield* unsnooze();
            return;
          }
          const wakeFailed = jobs.some(
            (job) =>
              job.wake === "failed" &&
              (job.endedAtMs ?? Infinity) >= (toMillis(thread.latestRunCompletedAt) ?? 0),
          );
          // A queued notification can sit behind the displayed run. Existing snoozes must still wake.
          if (jobPending || wakeFailed || thread.hasQueuedRun) waitingSnoozedIds.add(id);
          const runId = thread.latestRunId;
          if (
            runId !== null &&
            thread.status === "completed" &&
            thread.latestRunCompletedAt != null &&
            thread.humanPrompt !== undefined &&
            thread.activityRunStatus == null &&
            !thread.hasQueuedRun &&
            !isDelegatedAppThread(thread) &&
            thread.settledOverride == null
          ) {
            const attention = decideThreadAttention({
              runId,
              completedAtMs: DateTime.toEpochMillis(thread.latestRunCompletedAt),
              human: thread.humanPrompt,
              hasHumanParticipation: thread.hasHumanParticipation,
              text: thread.latestAssistantTextTail ?? "",
              hasOutput: thread.hasReviewOutput === true && thread.latestRunQuiet !== true,
              declaration: thread.attentionDeclaration,
              previous: thread.attention,
              feedback: thread.attentionFeedback,
            });
            const sameAttention =
              thread.attention?.runId === attention.runId &&
              thread.attention.kind === attention.kind &&
              thread.attention.sourceRunId === attention.sourceRunId &&
              thread.attention.summary === attention.summary;
            if (!sameAttention) {
              yield* orchestrator.dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make(
                  `server:turn-attention:${runId}:${attention.kind}:${attention.summary ? "1" : "0"}`,
                ),
                threadId: id,
                attention,
              });
            }
            if (protectsReview(attention) && !threadResultWasRead(thread, attention, nowMs)) {
              // No deadline, job, or subsequent sweep may dispose of a disputed result.
              review.add(id);
              waitingSnoozedIds.add(id);
            } else if (
              attention.kind === "unclassified" &&
              thread.latestRunQuiet !== true &&
              !(
                routineCompletion(thread) &&
                routineReceipt.test(thread.latestAssistantTextTail?.trim() ?? "")
              )
            ) {
              waitingSnoozedIds.add(id);
            }
          }
          if (until !== null && reason === "signal:job") {
            waitingSnoozedIds.add(id);
            if (
              until > nowMs &&
              jobWakes &&
              !review.has(id) &&
              !wakeFailed &&
              !thread.hasQueuedRun
            ) {
              yield* scheduleDeadline(id, until, nowMs);
              return;
            }
            yield* unsnooze();
            return;
          }
          const failure =
            (settings.autoSnoozeWaitingThreads || automatic) &&
            thread.status === "failed" &&
            thread.lastErrorClass == null
              ? yield* projections.getThreadShell(id)
              : null;
          const wait =
            (settings.autoSnoozeWaitingThreads || automatic) &&
            !review.has(id) &&
            !wakeFailed &&
            !thread.hasQueuedRun
              ? threadWaitSnoozeUntil(
                  failure?.latestRunId === thread.latestRunId && failure !== null
                    ? {
                        ...thread,
                        lastErrorClass: failure.lastErrorClass,
                        usageLimitResetAt: failure.usageLimitResetAt,
                      }
                    : thread,
                  nowMs,
                  jobs.some((job) => job.running && jobWakesThread(job, null)),
                )
              : null;
          if (until !== null && until > nowMs && !automatic) {
            yield* scheduleDeadline(id, until, nowMs);
            return;
          }
          if (
            wait !== null &&
            (settings.autoSnoozeWaitingThreads || thread.snoozeReason === `signal:${wait.signal}`)
          ) {
            waitingSnoozedIds.add(id);
            if (wait.signal !== "job") yield* scheduleDeadline(id, wait.untilMs, nowMs);
            if (until === wait.untilMs && thread.snoozeReason === `signal:${wait.signal}`) return;
            yield* orchestrator.dispatch({
              type: "thread.snooze",
              commandId: CommandId.make(
                `server:waiting-snooze:${id}:${thread.latestRunId}:${wait.signal}:${wait.untilMs}:${toMillis(thread.updatedAt)}`,
              ),
              threadId: id,
              snapshotAt: thread.updatedAt,
              snoozedUntil: DateTime.formatIso(DateTime.makeUnsafe(wait.untilMs)),
              snoozeReason: `signal:${wait.signal}`,
            });
            return;
          }
          if (until !== null) {
            waitingSnoozedIds.add(id);
            yield* unsnooze();
            return;
          }
          const days = resolveProjectSettings(settings, thread.projectId).settings
            .sidebarAutoSettleAfterDays;
          const due = [
            days === null
              ? null
              : Math.max(threadActivityAtMs(thread), toMillis(thread.lastSnoozeWakeAt) ?? 0) +
                days * DAY_MS +
                1,
            threadResultReadDueAt(thread, thread.attention, nowMs),
          ].filter((at) => at !== null && at > nowMs) as Array<number>;
          if (due.length > 0) yield* scheduleDeadline(id, Math.min(...due), nowMs);
          if (settings.autoSnoozeWaitingThreads && routineCompletion(thread)) routine.add(id);
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) => {
              waitingSnoozedIds.add(thread.id);
              // A newer turn won the race; its own events sweep this thread again.
              const error = Cause.squash(cause);
              if (isDispatchError(error) && error.cause === ATTENTION_TURN_CHANGED_MESSAGE)
                return Effect.void;
              return Effect.logWarning("thread attention decision failed", {
                threadId: thread.id,
                cause,
              });
            },
          ),
        ),
      { concurrency: 8 },
    );
    // Merge events resweep all candidates because unlinked threads settle through branch lookup.
    const candidates = threads.filter(
      (thread) =>
        !waitingSnoozedIds.has(thread.id) &&
        (automaticSettlementEnabled || settlesWithoutTimer(thread)) &&
        isAutoSettlementCandidate(thread, nowMs),
    );

    const isWaitingForLimitRecovery = Effect.fnUntraced(function* (candidateThreadId: ThreadId) {
      const currentSettings = yield* settingsService.getSettings;
      const decisionNow = yield* DateTime.now;
      const recoveries = yield* projections.getLimitRecoveryCandidates({
        threadId: candidateThreadId,
        now: decisionNow,
        autoResume: currentSettings.autoResumeLimitedThreads,
        snooze: currentSettings.snoozeLimitedThreads,
        includePendingResumes: true,
      });
      const waiting = pendingLimitRecoveryAutoResume(
        recoveries.find((candidate) => candidate.id === candidateThreadId),
        currentSettings.autoResumeLimitedThreads,
        DateTime.toEpochMillis(decisionNow),
        currentSettings.snoozeLimitedThreads,
      );
      return (
        waiting === "armed" ||
        (waiting !== null &&
          !(yield* projections.hasRunInterruptRequest(candidateThreadId, waiting)))
      );
    });

    // Runs per candidate thread, thousands per sweep on busy servers; the sweep owns the span.
    const settleThread = Effect.fnUntraced(
      function* (thread: (typeof candidates)[number], pullRequest: SettlementPullRequest | null) {
        if (settlesWithoutTimer(thread)) {
          if (isSnoozed(thread, nowMs, false)) return null;
          if (yield* terminalBusy(thread.id)) return null;
          if (
            (thread.status === "failed" ||
              thread.status === "cancelled" ||
              thread.status === "queued") &&
            (yield* isWaitingForLimitRecovery(thread.id))
          ) {
            return null;
          }
          if (!(yield* settlementGateAllows(thread, null, routine.has(thread.id)))) return null;
          // The store returns a subagent once its parent is done, or once its own run ended and
          // the parent holds its result. A task delegated from a linked environment has no parent
          // here, so it settles once its own work is done. Neither runs its own lookup.
          const uuid = yield* random.uuidV4();
          yield* orchestrator
            .dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make(`server:auto-settle:${thread.id}:${uuid}`),
              threadId: thread.id,
              snapshotAt: thread.updatedAt,
            })
            .pipe(
              Effect.catchIf(
                (error) =>
                  error._tag === "OrchestratorDispatchError" &&
                  error.cause === DELEGATED_LIMIT_RECOVERY_WAIT_MESSAGE,
                () =>
                  Effect.logDebug("automatic thread settlement deferred for usage-limit recovery", {
                    threadId: thread.id,
                  }),
              ),
            );
          return null;
        }
        // thread.auto-settle does not recheck settings, so read them per decision; reads are cached.
        const currentSettings = resolveProjectSettings(
          yield* settingsService.getSettings,
          thread.projectId,
        ).settings;
        const decisionNow = yield* DateTime.now;
        const settledAt = resolveAutoSettlementAt({
          thread,
          pullRequest,
          nowMs: DateTime.toEpochMillis(decisionNow),
          autoSettleAfterDays: currentSettings.sidebarAutoSettleAfterDays,
          autoSettleOnMerge: currentSettings.sidebarAutoSettleOnMerge,
          autoSettleKeepPullRequests: currentSettings.sidebarAutoSettleKeepPullRequests,
        });
        if (settledAt === null) return thread;
        // A terminal still running a program keeps its thread open; a later sweep settles it.
        if (yield* terminalBusy(thread.id)) return null;
        if (!(yield* settlementGateAllows(thread, pullRequest, routine.has(thread.id))))
          return thread;
        const uuid = yield* random.uuidV4();
        yield* orchestrator.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make(`server:auto-settle:${thread.id}:${uuid}`),
          threadId: thread.id,
          snapshotAt: thread.updatedAt,
          settledAt,
        });
        return null;
      },
      (effect, thread) =>
        effect.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              (isRestartContinuationRefusal(cause)
                ? Effect.logInfo("automatic thread settlement deferred for restart continuation", {
                    threadId: thread.id,
                  })
                : Effect.logWarning("automatic thread settlement skipped", {
                    threadId: thread.id,
                    cause: Cause.pretty(cause),
                  })
              ).pipe(Effect.as(null)),
          ),
        ),
    );

    const deferred = new Set<ThreadId>();
    const lookupCandidates = (yield* Effect.forEach(
      candidates,
      (thread) => {
        if (settlesWithoutTimer(thread)) return settleThread(thread, null);
        const projectSettings = resolveProjectSettings(settings, thread.projectId).settings;
        // Skip no-op decisions; actual settlement still reads fresh settings before dispatch.
        const settledAt = resolveAutoSettlementAt({
          thread,
          pullRequest: null,
          nowMs,
          autoSettleAfterDays: projectSettings.sidebarAutoSettleAfterDays,
          autoSettleOnMerge: projectSettings.sidebarAutoSettleOnMerge,
          autoSettleKeepPullRequests: projectSettings.sidebarAutoSettleKeepPullRequests,
        });
        if (settledAt === null) return Effect.succeed(thread);
        if (
          (projectSettings.sidebarAutoSettleKeepPullRequests ||
            threadResultWasRead(thread, thread.attention, nowMs)) &&
          thread.branch !== null &&
          visibleThreadPullRequests(thread.pullRequests ?? []).length === 0
        ) {
          // Retention needs the branch lookup to see whether an open PR keeps this thread.
          deferred.add(thread.id);
          return Effect.succeed(thread);
        }
        return settleThread(thread, null);
      },
      { concurrency: 8 },
    ))
      .filter((thread) => thread !== null)
      .filter(needsPullRequestLookup)
      .filter(
        (thread) =>
          thread.branch !== null ||
          thread.linkedPullRequest != null ||
          thread.branchPullRequest != null,
      );
    const [lookup] = lookupCandidates;
    if (threadId !== undefined && lookup !== undefined) {
      // The checkout belongs to the thread, but its pull request can belong to another project.
      const reference = lookup.linkedPullRequest ?? lookup.branchPullRequest;
      const projectIds = [lookup.projectId];
      if (reference != null && reference.projectId !== lookup.projectId) {
        projectIds.push(reference.projectId);
      }
      projectShells = yield* projectStore.listShells({ projectIds });
    }
    const projects = new Map(projectShells.map((project) => [project.id, project]));
    const lookupCwdByThreadId = new Map<string, string>();
    yield* Effect.forEach(
      lookupCandidates,
      (thread) =>
        Effect.gen(function* () {
          const project = projects.get(thread.projectId);
          if (project === undefined || thread.branch === null) return;
          // A worktree folder can outlive its .git, and git there fails with not_a_repository.
          // An unreadable .git keeps the worktree, so git fails there and the thread is skipped.
          lookupCwdByThreadId.set(
            thread.id,
            thread.worktreePath !== null &&
              (yield* fileSystem
                .exists(path.join(thread.worktreePath, ".git"))
                .pipe(Effect.orElseSucceed(() => true)))
              ? thread.worktreePath
              : project.workspaceRoot,
          );
        }),
      { concurrency: 8, discard: true },
    );
    if (mergedPullRequest !== null) {
      // Invalidate checkout caches on merge; cached open branches would delay settlement beyond this sweep.
      const cwds = [...new Set(lookupCwdByThreadId.values())];
      yield* Effect.forEach(cwds, (cwd) => git.invalidateStatus(cwd), {
        concurrency: 8,
        discard: true,
      });
    }
    const lookupKey = (thread: (typeof lookupCandidates)[number]) => {
      const reference = thread.linkedPullRequest ?? thread.branchPullRequest;
      if (reference != null) {
        return JSON.stringify([
          thread.linkedPullRequest != null ? "linked" : "branch-reference",
          reference.projectId,
          reference.repository,
          reference.number,
          lookupCwdByThreadId.get(thread.id),
          thread.branch,
        ]);
      }
      if (thread.branch === null) return JSON.stringify(["none", thread.id]);
      const cwd = lookupCwdByThreadId.get(thread.id);
      return JSON.stringify(
        cwd === undefined ? ["missing-project", thread.id] : ["branch", cwd, thread.branch],
      );
    };
    const groups = Map.groupBy(lookupCandidates, lookupKey);
    // A thread with no link of its own does not settle from a pull request another thread links,
    // archived threads included. This reads every thread's links, and most lookups find no
    // finished pull request to compare, so only the first one that does pays for it.
    const explicitlyLinked = yield* Effect.cached(
      projections
        .getThreadsWithPullRequests(undefined, { includeArchived: true })
        .pipe(
          Effect.map(
            (threads): ReadonlySet<string> =>
              new Set(
                threads.flatMap((thread) =>
                  visibleThreadPullRequests(thread.pullRequests ?? []).map(threadPullRequestKeyOf),
                ),
              ),
          ),
        ),
    );

    // wouldSettle and pullRequestFor run per lookup group; the git and pull request reads they make carry the spans.
    const wouldSettle = Effect.fnUntraced(function* (
      group: ReadonlyArray<(typeof lookupCandidates)[number]>,
      pullRequest: SettlementPullRequest,
    ) {
      const currentSettings = yield* settingsService.getSettings;
      const decisionNow = yield* DateTime.now;
      return group.some((thread) => {
        const { settings } = resolveProjectSettings(currentSettings, thread.projectId);
        return (
          resolveAutoSettlementAt({
            thread,
            pullRequest,
            nowMs: DateTime.toEpochMillis(decisionNow),
            autoSettleAfterDays: settings.sidebarAutoSettleAfterDays,
            autoSettleOnMerge: settings.sidebarAutoSettleOnMerge,
            autoSettleKeepPullRequests: settings.sidebarAutoSettleKeepPullRequests,
          }) !== null
        );
      });
    });

    const pullRequestFor = Effect.fnUntraced(function* (
      group: ReadonlyArray<(typeof lookupCandidates)[number]>,
    ) {
      const thread = group[0]!;
      const reference = thread.linkedPullRequest ?? thread.branchPullRequest;
      if (
        thread.linkedPullRequest == null &&
        reference != null &&
        (yield* explicitlyLinked).has(threadPullRequestKeyOf(legacyThreadPullRequestKey(reference)))
      ) {
        return undefined;
      }
      if (reference != null) {
        // Only matching PR links settle from this merge event; unrelated links require fresh lookup.
        const matchesMerge =
          mergedPullRequest !== null &&
          reference.projectId === mergedPullRequest.projectId &&
          reference.repository.toLowerCase() === mergedPullRequest.repository.toLowerCase() &&
          reference.number === mergedPullRequest.number;
        if (!matchesMerge && !projects.has(reference.projectId)) {
          return yield* Effect.die(new Error("linked pull request project not found"));
        }
        const readKey = quietReadKey(reference);
        const shellClosed =
          group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
        if (shellClosed) quietOpenReadAt.delete(readKey);
        else if (!matchesMerge && quietOpenReadAt.has(readKey)) {
          return { state: "open", closedAt: null, mergedAt: null } satisfies SettlementPullRequest;
        }
        const summary = matchesMerge
          ? ({
              state: "merged",
              closedAt: null,
              mergedAt: mergedPullRequest.mergedAt,
            } satisfies SettlementPullRequest)
          : yield* pullRequests.summary(
              {
                projectId: reference.projectId,
                repository: reference.repository,
                number: reference.number,
              },
              { recoverTransientFailure: false, bypassCache: shellClosed },
            );
        if (
          "updatedAt" in summary &&
          summary.state === "open" &&
          nowMs - quietPausedAtMs >= QUIET_SYNC_INTERVAL_MS &&
          nowMs - Date.parse(summary.updatedAt) >= QUIET_AFTER_MS
        ) {
          quietOpenReadAt.set(readKey, nowMs);
        }
        const terminal = {
          key: threadPullRequestKeyOf(legacyThreadPullRequestKey(reference)),
          state: summary.state,
          closedAt: summary.closedAt ?? null,
          mergedAt: summary.mergedAt ?? null,
        } satisfies SettlementPullRequest;
        const cwd = lookupCwdByThreadId.get(thread.id);
        if (summary.state !== "open" && thread.branch !== null && cwd !== undefined) {
          if (!(yield* wouldSettle(group, terminal))) return undefined;
          const current = yield* git.branchPullRequest(
            { cwd, branch: thread.branch },
            { refresh: true },
          );
          const project = projects.get(thread.projectId);
          if (current?.state === "open" && project !== undefined) {
            const repositoryIdentity = yield* repositoryIdentities
              .resolve(project.workspaceRoot, { refresh: true })
              .pipe(Effect.orElseSucceed(() => null));
            if (repositoryIdentity === null) return undefined;
            if (pullRequestMatchesProject(current, { repositoryIdentity })) {
              return current;
            }
          }
        }
        return terminal;
      }
      if (thread.branch === null) return null;
      const cwd = lookupCwdByThreadId.get(thread.id);
      if (cwd === undefined) {
        return yield* Effect.die(new Error("thread project not found"));
      }
      const refresh = group.filter((member) => shellClosedThreads.delete(member.id)).length > 0;
      const key = lookupKey(thread);
      const hasDeferred = group.some((member) => deferred.has(member.id));
      if (scheduledLookups !== null && !refresh && !hasDeferred && !scheduledLookups.has(key)) {
        return undefined;
      }
      // Remembered git state is enough to rule a thread out; only an answer
      // that would settle it is confirmed against fresh git state.
      const remembered = yield* git.branchPullRequest(
        { cwd, branch: thread.branch },
        { refresh, confirmTerminal: false },
      );
      noPullRequestRechecks.record(key, nowMs, remembered !== null);
      const result = yield* branchSettlementResult(remembered, explicitlyLinked);
      if (refresh || result === null || result.state === "open") return result;
      // A deferred thread confirms first: a reused branch can have a new open PR.
      if (!hasDeferred && !(yield* wouldSettle(group, result))) {
        return undefined;
      }
      const fresh = yield* git.branchPullRequest(
        { cwd, branch: thread.branch },
        { freshGitState: true },
      );
      return yield* branchSettlementResult(fresh, explicitlyLinked);
    });

    // A merge, a shell close and a thread's own events read at once; only scheduled sweeps wait.
    const scheduledLookups =
      mergedPullRequest !== null || threadId !== undefined
        ? null
        : noPullRequestRechecks.select(
            nowMs,
            [...groups]
              .filter(
                ([key, group]) =>
                  key.startsWith('["branch",') && !group.some((member) => deferred.has(member.id)),
              )
              .map(([key, group]) => ({
                key,
                activityAtMs: Math.max(...group.map(threadActivityAtMs)),
              })),
          );

    const settleDeferred = (
      group: ReadonlyArray<(typeof lookupCandidates)[number]>,
      lookupFailed = false,
    ) =>
      Effect.forEach(
        // A read result must not settle while an open pull request cannot be ruled out.
        group.filter(
          (thread) =>
            deferred.has(thread.id) &&
            !(lookupFailed && threadResultWasRead(thread, thread.attention, nowMs)),
        ),
        (thread) => settleThread(thread, null),
        { discard: true },
      );

    yield* Effect.forEach(
      groups.values(),
      (group) =>
        Effect.gen(function* () {
          // A thread of a project whose folder is not a repository has no branch pull request.
          const pullRequest = yield* pullRequestFor(group).pipe(
            Effect.catchIf(
              (error) => error._tag === "GitCommandError" && error.reason === "not_a_repository",
              () => Effect.void,
            ),
          );
          if (pullRequest === undefined) return yield* settleDeferred(group);
          yield* Effect.forEach(
            group,
            (thread) =>
              settleThread(
                thread,
                deferred.has(thread.id) && pullRequest?.state !== "open" ? null : pullRequest,
              ),
            { discard: true },
          );
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              (isRestartContinuationRefusal(cause)
                ? Effect.logInfo("automatic thread settlement deferred for restart continuation", {
                    threadIds: group.map((thread) => thread.id),
                  })
                : Effect.logWarning("automatic thread settlement skipped", {
                    threadIds: group.map((thread) => thread.id),
                    cause: Cause.pretty(cause),
                  })
              ).pipe(Effect.andThen(settleDeferred(group, true))),
          ),
        ),
      { concurrency: 8, discard: true },
    );
    if (threadId === undefined) noPullRequestRechecks.retain(groups);
  });

  const runSweep = (
    mergedPullRequest: PullRequestService.PullRequestMergeEvent | null,
    threadId?: ThreadId,
  ) =>
    sweep(mergedPullRequest, threadId).pipe(
      Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
      Effect.provideService(VcsProcess.Background, true),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("automatic thread settlement sweep failed", {
            cause: Cause.pretty(cause),
          }),
      ),
    );
  let fullSweepPending = false;
  // A thread that just stopped must not wait behind a full sweep or another thread's host
  // reads: clients hold it in Working only briefly, so a late settle makes it appear and then vanish.
  const fullSweeps = yield* makeDrainableWorker(() => {
    // Clear at the start so events during this sweep can request one follow-up.
    fullSweepPending = false;
    return runSweep(null);
  });
  const enqueueFullSweep = () =>
    Effect.suspend(() => {
      if (fullSweepPending) return Effect.void;
      fullSweepPending = true;
      return fullSweeps.enqueue(undefined);
    });
  const threadSweeps = yield* FiberSet.make<void>();
  const threadSweepSlots = yield* Semaphore.make(8);
  // One sweep per thread at a time; events during a running sweep coalesce into one more pass.
  const threadSweepStates = new Map<ThreadId, "queued" | "running" | "rerun">();
  const sweepThread = (
    threadId: ThreadId,
  ): Effect.Effect<void, Effect.Error<ReturnType<typeof runSweep>>> =>
    Effect.sync(() => threadSweepStates.set(threadId, "running")).pipe(
      Effect.andThen(runSweep(null, threadId)),
      threadSweepSlots.withPermits(1),
      Effect.andThen(
        Effect.suspend(() => {
          if (threadSweepStates.get(threadId) === "rerun") return sweepThread(threadId);
          threadSweepStates.delete(threadId);
          return Effect.void;
        }),
      ),
    );
  const enqueueThread = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const state = threadSweepStates.get(threadId);
      if (state === "running") threadSweepStates.set(threadId, "rerun");
      if (state !== undefined) return Effect.void;
      threadSweepStates.set(threadId, "queued");
      return sweepThread(threadId).pipe(FiberSet.run(threadSweeps), Effect.asVoid);
    });

  // Settle scripts run one at a time: a script may clean up across the repository, and a burst of
  // settlements (a restart sweep, a bulk settle) would otherwise start one shell per thread at once.
  const settleScriptRuns = yield* FiberSet.make<void>();
  const settleScriptSlot = yield* Semaphore.make(1);
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  // Scripts waiting for the last open thread in their worktree, bound to that worktree.
  const heldSettleScripts = new Map<
    ThreadId,
    { readonly worktreePath: string; readonly settledAt: DateTime.Utc }
  >();

  // Skip settle scripts in shared checkouts where other threads may still work.
  const runSettleScript = Effect.fn("ThreadSettlementServiceV2.runSettleScript")(
    function* (threadId: ThreadId, queuedAt: DateTime.Utc) {
      const action = settleActions.get(threadId);
      if (action?.at === DateTime.toEpochMillis(queuedAt)) {
        if (action.pendingWrites > 0) {
          action.waiting = true;
        } else if (pendingSettleScripts.isQueued(threadId, queuedAt)) {
          return yield* pendingSettleScripts.settle(threadId, queuedAt);
        }
        return;
      }
      // Leaving the script queued instead runs it again after a restart.
      const dequeue = pendingSettleScripts.settle(threadId, queuedAt);
      const held = heldSettleScripts.get(threadId);
      const heldIn =
        held !== undefined && DateTime.Equivalence(held.settledAt, queuedAt)
          ? held.worktreePath
          : undefined;
      // Cleared before the queue check: a newer settlement leaves this one unqueued but still held.
      if (heldIn !== undefined) heldSettleScripts.delete(threadId);
      // Another thread's script in the same worktree already covered this one.
      if (!pendingSettleScripts.isQueued(threadId, queuedAt)) return;
      // Read the thread once the slot is held: it may have re-engaged, moved or gone while queued.
      const queued = yield* projections.getThread(threadId);
      if (queued.deletedAt !== null || queued.settledOverride !== "settled") return yield* dequeue;
      const worktreePath = queued.worktreePath;
      if (worktreePath === null) return yield* dequeue;
      // A held script tears down the worktree that held it, never the one its thread moved to.
      if (heldIn !== undefined && heldIn !== worktreePath) return yield* dequeue;
      // A move drops the queued row in its own write; a waiting run still finds it in memory.
      if (!(yield* pendingSettleScripts.isPersisted(threadId))) return yield* dequeue;
      if (!(yield* fileSystem.exists(worktreePath))) {
        yield* dequeue;
        // A settle script that tears something down would otherwise be skipped with no trace.
        const project = Option.getOrUndefined(yield* projectStore.getShell(queued.projectId));
        if (
          project !== undefined &&
          settleProjectScript(resolveProjectScripts(yield* settingsService.getSettings, project))
        ) {
          yield* Effect.logWarning(
            "settle script skipped: the thread's worktree no longer exists",
            { threadId, worktreePath },
          );
        }
        return;
      }
      // Recheck after worktree I/O; only live, settled threads may run scripts.
      const thread = yield* projections.getThread(threadId);
      if (thread.deletedAt !== null || thread.settledOverride !== "settled") return yield* dequeue;
      if (thread.worktreePath !== worktreePath) return yield* dequeue;
      const settledAt = thread.settledAt;
      const settledAtMs = toMillis(settledAt);
      if (settledAt === null || settledAtMs === null) return yield* dequeue;
      // The run that started this settlement's script dequeues it once its command is written.
      if (settleActions.get(threadId)?.at === settledAtMs) return;
      // The parent's worktree belongs to the parent; shared-worktree children
      // (subagents, forks, side chats) skip duplicate cleanup there.
      if (thread.lineage.parentThreadId !== null) {
        const parent = yield* projections.getThread(thread.lineage.parentThreadId).pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
          }),
        );
        if (parent?.worktreePath === worktreePath) return yield* dequeue;
      }
      const worktree = yield* projections.getShellSnapshot({ worktreePath });
      // Stays queued: the last thread to leave the worktree retries it.
      if (worktreeUsedByOtherThread(threadId, worktree)) {
        heldSettleScripts.set(threadId, { worktreePath, settledAt: queuedAt });
        return;
      }
      const primary = { at: settledAtMs, pendingWrites: 1, waiting: false };
      // A ready shell can check permission before runForThread returns.
      settleActions.set(threadId, primary);
      const run = yield* projectScripts
        .runForThread({
          threadId,
          projectId: thread.projectId,
          worktreePath,
          trigger: "settle",
          observeCompletion: {},
          // A newer settlement can already be queued while this shell still holds the slot.
          canWriteCommand: Effect.sync(
            () =>
              settleActions.get(threadId) === primary &&
              primary.pendingWrites > 0 &&
              pendingSettleScripts.isQueued(threadId, settledAt),
          ),
        })
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (settleActions.get(threadId) === primary) settleActions.delete(threadId);
            }),
          ),
        );
      // A link can be barred from running a script that another thread may run.
      if (run.status !== "started") {
        primary.pendingWrites = 0;
        return yield* pendingSettleScripts.settle(threadId, settledAt);
      }
      // A re-settlement can replace the map entry while the old shell still checks its action.
      const covered = [{ id: threadId, settledAt, action: primary }];
      // The snapshot can include a committed settlement before its event reaches the queue.
      // Claim those exact settlements while holding the slot, even if the shell is still starting.
      for (const other of [...worktree.threads, ...worktree.archivedThreads]) {
        if (other.id === threadId || other.settledAt === null) continue;
        const at = DateTime.toEpochMillis(other.settledAt);
        let action = settleActions.get(other.id);
        if (action?.at !== at) {
          action = { at, pendingWrites: 1, waiting: false };
          settleActions.set(other.id, action);
        } else if (action.pendingWrites > 0) {
          action.pendingWrites++;
        } else if (!pendingSettleScripts.isQueued(other.id, other.settledAt)) {
          // Only retry a completed action's dequeue if its row survived the earlier attempts.
          continue;
        }
        covered.push({ id: other.id, settledAt: other.settledAt, action });
      }
      yield* (run.commandWritten ?? Effect.succeed(true)).pipe(
        Effect.flatMap((written): Effect.Effect<void> => {
          if (!written) {
            // Release all claims before retrying only the siblings that yielded their turn.
            // Retrying every claimed thread would bounce failed writes between siblings.
            const waiting = covered.filter(({ id, action }) => {
              if (settleActions.get(id) !== action || action.pendingWrites === 0) return false;
              action.pendingWrites--;
              if (action.pendingWrites > 0) return false;
              settleActions.delete(id);
              return id !== threadId && action.waiting;
            });
            return Effect.forEach(
              waiting,
              ({ id, settledAt }) =>
                runSettleScript(id, settledAt).pipe(FiberSet.run(settleScriptRuns)),
              { discard: true },
            );
          }
          // A slower shell can fail during the first delete. Consume all claims before any I/O.
          for (const { id, action } of covered) {
            action.pendingWrites = 0;
            if (toMillis(heldSettleScripts.get(id)?.settledAt) === action.at) {
              heldSettleScripts.delete(id);
            }
          }
          return Effect.forEach(
            covered,
            ({ id, settledAt }) => pendingSettleScripts.settle(id, settledAt),
            { discard: true },
          );
        }),
        FiberSet.run(settleScriptRuns),
      );
      if (run.completion) {
        // Interrupting the completion closes the script's terminal, so only the wait is bounded:
        // a script that never finishes keeps running but stops holding back later settlements.
        const completion = yield* run.completion.pipe(Effect.forkDetach);
        const finished = yield* Fiber.await(completion).pipe(
          Effect.timeoutOption(SETTLE_SCRIPT_SLOT_TIMEOUT),
        );
        if (Option.isNone(finished)) {
          yield* Effect.logWarning("settle script still running; starting the next one", {
            threadId,
            worktreePath,
            terminalId: run.terminalId,
          });
        }
      }
    },
    (effect, threadId, queuedAt) =>
      effect.pipe(
        // A failure would fail again on every start; only a shutdown leaves the script queued.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("running a settle script failed", {
              threadId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.andThen(pendingSettleScripts.settle(threadId, queuedAt))),
        ),
        settleScriptSlot.withPermits(1),
        pendingSettleScripts.track(threadId),
      ),
  );

  const cleanUpSettledThread = Effect.fn("ThreadSettlementServiceV2.cleanUpSettledThread")(
    function* (threadId: ThreadId) {
      const settled = yield* projections.getThread(threadId);
      if (settled.deletedAt !== null || settled.settledOverride !== "settled") return;
      const settledAt =
        settled.worktreePath !== null &&
        settled.settledAt !== null &&
        // Even a claimed sibling needs a waiter in case the covering shell fails to write.
        (yield* pendingSettleScripts.enqueue(threadId, settled.settledAt))
          ? settled.settledAt
          : null;
      yield* terminals.closeOnSettle({ threadId });
      if (settledAt === null) return;
      yield* runSettleScript(threadId, settledAt).pipe(FiberSet.run(settleScriptRuns));
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("cleaning up a settled thread failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );

  // A thread that settles, archives, is deleted or moves may be the last one a held script waited
  // for. The event names only that thread's new state, so every held script re-checks its own worktree.
  const retryHeldSettleScripts = Effect.suspend(() =>
    Effect.forEach(
      [...heldSettleScripts],
      ([threadId, { settledAt }]) =>
        runSettleScript(threadId, settledAt).pipe(FiberSet.run(settleScriptRuns)),
      { discard: true },
    ),
  );

  const isEmulatorOwnerFinished = Effect.fn("ThreadSettlementServiceV2.isEmulatorOwnerFinished")(
    function* (threadId: ThreadId) {
      const owner = yield* projections.getThreadShell(threadId);
      if (owner === null) return false;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (threadHasQueuedTurnStart(owner, nowMs)) return false;
      if (!emulatorOwnerFinished(owner)) return false;
      const jobs = yield* projections.getThreadJobHolds(threadId);
      return !jobs.some(jobHoldsCompletion);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not check emulator owner state", {
            threadId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(false)),
        ),
      ),
  );

  let emulatorCleanupPending = false;
  const emulatorCleanups = yield* makeDrainableWorker(() => {
    emulatorCleanupPending = false;
    return Option.match(devices, {
      onNone: () => Effect.void,
      onSome: (deviceService) =>
        deviceService.releaseOwnedIdleEmulators(isEmulatorOwnerFinished).pipe(
          Effect.asVoid,
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Releasing idle owned emulators failed", {
                cause: Cause.pretty(cause),
              }),
          ),
        ),
    });
  });
  const enqueueEmulatorCleanup = () =>
    Option.isNone(devices)
      ? Effect.void
      : Effect.suspend(() => {
          if (emulatorCleanupPending) return Effect.void;
          emulatorCleanupPending = true;
          return emulatorCleanups.enqueue(undefined);
        });

  const isForegroundItem = makeForegroundWorkTracker();
  const processEvent = (event: OrchestrationV2DomainEvent) => {
    const foreground = isForegroundItem(event);
    switch (event.type) {
      case "thread.settled":
        terminalHolds.delete(event.threadId);
        return FiberMap.remove(deadlines, event.threadId).pipe(
          Effect.andThen(cleanUpSettledThread(event.threadId)),
          Effect.andThen(retryHeldSettleScripts),
          Effect.andThen(enqueueEmulatorCleanup()),
          Effect.andThen(enqueueFullSweep()),
        );
      case "thread.archived":
      case "thread.deleted":
        terminalHolds.delete(event.threadId);
        return FiberMap.remove(deadlines, event.threadId).pipe(
          Effect.andThen(retryHeldSettleScripts),
          Effect.andThen(enqueueEmulatorCleanup()),
          Effect.andThen(enqueueFullSweep()),
        );
      case "thread.metadata-updated":
        return event.payload.attention?.kind === "input"
          ? retryHeldSettleScripts.pipe(Effect.andThen(enqueueThread(event.threadId)))
          : retryHeldSettleScripts;
      case "plan.updated":
        return event.payload.kind === "proposed_plan" ? enqueueThread(event.threadId) : Effect.void;
      case "runtime-request.updated":
      case "thread.snoozed":
      case "thread.unsnoozed":
      case "thread.guest-share-updated":
      case "thread.auto-settle-set":
      case "thread.unpinned":
      case "thread.pull-request-link-updated":
      case "thread.pull-request-synced":
      case "thread.issue-synced":
      case "provider-session.detached":
      case "run.background-work-cancelled":
        return enqueueThread(event.threadId).pipe(Effect.andThen(enqueueEmulatorCleanup()));
      // Sweep only when the work can have ended: progress updates cannot settle anything.
      case "subagent.updated":
        return isOrchestrationV2WorkActive(event.payload.status)
          ? Effect.void
          : enqueueThread(event.threadId);
      case "provider-thread.updated":
        return enqueueThread(event.threadId);
      // An open starts the read result's grace period, which needs a deadline.
      case "thread.visit-recorded":
        return event.payload.opens ? enqueueThread(event.threadId) : Effect.void;
      case "turn-item.updated": {
        const item = event.payload;
        if (
          item.type === "command_execution" &&
          !isOrchestrationV2WorkActive(item.status) &&
          sourceControlDefinitions.definitions.some(
            (definition) => definition.changeRequestCloseCommand?.test(item.input) === true,
          )
        ) {
          shellClosedThreads.add(event.threadId);
        }
        return !foreground && turnItemUpdateCanEndBackgroundWork(item)
          ? enqueueThread(event.threadId).pipe(Effect.andThen(enqueueEmulatorCleanup()))
          : Effect.void;
      }
      case "provider-session.updated":
        return event.payload.status !== "starting" && event.payload.status !== "running"
          ? enqueueThread(event.threadId)
          : Effect.void;
      case "run.updated":
        if (event.payload.status === "starting" || event.payload.status === "running")
          return FiberMap.remove(deadlines, event.threadId);
        if (event.payload.status === "completed") {
          completedRunIds.set(event.threadId, event.payload.id);
        }
        return ["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
          event.payload.status,
        )
          ? enqueueThread(event.threadId)
          : Effect.void;
      default:
        return Effect.void;
    }
  };

  const start: ThreadSettlementServiceV2["Service"]["start"] = Effect.fn(
    "ThreadSettlementServiceV2.start",
  )(function* (releases: Stream.Stream<ThreadId> = Stream.empty) {
    yield* Effect.acquireRelease(
      terminals.subscribeMetadata((event) => {
        if (terminalHolds.size === 0) return Effect.void;
        if (event.type === "snapshot") {
          return Effect.forEach([...terminalHolds], enqueueThread, { discard: true });
        }
        if (event.type === "upsert" && event.terminal.hasRunningSubprocess) return Effect.void;
        const id = ThreadId.make(
          event.type === "remove" ? event.threadId : event.terminal.threadId,
        );
        return terminalHolds.delete(id) ? enqueueThread(id) : Effect.void;
      }),
      (unsubscribe) => Effect.sync(unsubscribe),
    );
    yield* forkParked(
      Stream.runForEach(releases, (threadId) =>
        enqueueThread(threadId).pipe(Effect.andThen(enqueueEmulatorCleanup())),
      ),
    );
    if (Option.isSome(devices)) {
      const deviceService = devices.value;
      const initialDeviceState = yield* deviceService.state;
      let previousSessions = initialDeviceState.sessions;
      const deviceSubscription = yield* deviceService.subscribe;
      yield* forkParked(
        Stream.fromSubscription(deviceSubscription).pipe(
          Stream.runForEach((next) => {
            const retired = previousSessions.some((session) => !next.sessions.includes(session));
            previousSessions = next.sessions;
            return retired ? enqueueEmulatorCleanup() : Effect.void;
          }),
        ),
      );
    }
    const settingsChanges = yield* settingsService.subscribeChanges;
    const mergedPullRequests = yield* pullRequests.subscribeMerges;
    const events = orchestrator.streamReactorEvents("withTurnItems");
    const initialSettings = yield* settingsService.getSettings.pipe(Effect.orDie);
    let lastSettlementSettings = autoSettlementSettingsKey(initialSettings);
    // Settlements whose script had not started before the last stop.
    yield* forkParked(
      Effect.forEach(pendingSettleScripts.unstarted, (script) =>
        runSettleScript(script.threadId, script.settledAt).pipe(FiberSet.run(settleScriptRuns)),
      ),
    );
    yield* forkParked(enqueueFullSweep());
    yield* forkParked(enqueueEmulatorCleanup());
    yield* forkParked(
      Stream.runForEach(settingsChanges, (settings) => {
        const key = autoSettlementSettingsKey(settings);
        if (key === lastSettlementSettings) {
          return Effect.void;
        }
        lastSettlementSettings = key;
        return enqueueFullSweep();
      }),
    );
    yield* forkParked(Stream.runForEach(mergedPullRequests, (event) => runSweep(event)));
    yield* forkParked(Stream.runForEach(pullRequests.subscribeRefreshes, pauseQuietReads));
    yield* forkParked(
      Stream.runForEach(events, processEvent).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Thread settlement event stream failed", { cause }),
        ),
      ),
    );
  });

  const service = {
    start,
    drain: Effect.andThen(
      fullSweeps.drain,
      Effect.andThen(FiberSet.awaitEmpty(threadSweeps), emulatorCleanups.drain),
    ),
    checkAutomationSettlement,
  } satisfies ThreadSettlementServiceV2["Service"];
  return { ...service, sweep: (threadId?: ThreadId) => runSweep(null, threadId) };
});
