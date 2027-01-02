import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  CommandId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";

import { ATTENTION_TURN_CHANGED_MESSAGE, decideThreadAttention } from "./threadAttention.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as GitManager from "../git/GitManager.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { DELEGATED_LIMIT_RECOVERY_WAIT_MESSAGE } from "./usageLimitRecovery.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

describe("emulator owner completion", () => {
  it("waits for settlement and pending work even after the visible turn has ended", () => {
    const finished = ThreadSettlementService.emulatorOwnerFinished;
    expect(finished(shell({ status: "completed" }))).toBe(false);
    expect(finished(shell({ settledOverride: "settled" }))).toBe(true);
    expect(finished(shell({ archivedAt: at(0) }))).toBe(true);
    expect(finished(shell({ deletedAt: at(0) }))).toBe(true);
    expect(finished(shell({ settledOverride: "settled", handoffBlocked: true }))).toBe(false);
    expect(finished(shell({ settledOverride: "settled", activityRunStatus: "preparing" }))).toBe(
      false,
    );
    expect(
      finished(shell({ settledOverride: "settled", activeRunId: RunId.make("continued") })),
    ).toBe(false);
  });
});

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    | "snoozeJobIds"
    | "latestResumingMessageAt"
    | "lastSnoozeWakeAt"
    | "latestRunQueueHeld"
    | "latestRunQueueHoldReason"
    | "latestRunQueueRetryAt"
    | "latestAssistantTextTail"
    | "hasQueuedRun"
    | "hasHumanParticipation"
    | "hasReviewOutput"
    | "attentionDeclaration"
    | "humanPrompt"
  >;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps a thread whose last turn ended with its command still running", () => {
    const latestRunId = RunId.make("run:latest");
    const command = {
      taskId: "b7a4yx8j4",
      kind: "command" as const,
      description: "first render A/B",
    };
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ latestRunId, pendingBackgroundTasks: [{ ...command, runId: latestRunId }] }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          latestRunId,
          pendingBackgroundTasks: [{ ...command, runId: RunId.make("run:earlier") }],
        }),
        NOW_MS,
      ),
    ).toBe(false);
    // A task that never ends, such as a dev server, holds only for the bound after its turn.
    const finishedAgo = (hours: number) =>
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          latestRunId,
          latestRunCompletedAt: at(-hours * 60 * 60 * 1_000),
          pendingBackgroundTasks: [{ ...command, runId: latestRunId }],
        }),
        NOW_MS,
      );
    expect(finishedAgo(3)).toBe(false);
    expect(finishedAgo(5)).toBe(true);
  });

  it("holds a thread with a queued turn start for the 15-minute settle grace", () => {
    const queuedTurn = (ageMs: number) =>
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ latestUserMessageAt: at(-ageMs) }),
        NOW_MS,
      );
    // No run has started for the message yet, so settlement waits out the grace window.
    expect(queuedTurn(5 * 60 * 1_000)).toBe(false);
    expect(queuedTurn(Orchestrator.QUEUED_TURN_START_GRACE_MS)).toBe(false);
    expect(queuedTurn(Orchestrator.QUEUED_TURN_START_GRACE_MS + 1)).toBe(true);
  });

  it("keeps snoozed threads snoozed through failures until the timer", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS, false)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
        false,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS, false),
    ).toBe(false);
  });
});

describe("waiting snooze bound", () => {
  it("is the last-turn hold, not a predicted finish", () => {
    expect(ThreadSettlementService.WAITING_SNOOZE_TOTAL_MS).toBe(4 * 60 * 60 * 1_000);
  });
});

describe("threadWaitsOnBackgroundWork", () => {
  const latestRunId = RunId.make("run:latest");
  const base = {
    latestRunId,
    latestRunCompletedAt: at(-60_000),
  };

  it("waits when the last turn left its command running", () => {
    expect(
      ThreadSettlementService.threadWaitsOnBackgroundWork(
        shell({
          ...base,
          pendingBackgroundTasks: [
            {
              taskId: "b7a4yx8j4",
              kind: "command",
              description: "release build",
              runId: latestRunId,
            },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // An earlier run's record is not a wait under this completed run: its command may be
    // terminated with only the stale poll record left, and it must not re-snooze the thread.
    expect(
      ThreadSettlementService.threadWaitsOnBackgroundWork(
        shell({
          ...base,
          pendingBackgroundTasks: [
            {
              taskId: "other",
              kind: "command",
              description: "earlier build",
              runId: RunId.make("run:earlier"),
            },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("does not wait on earlier-run commands under a later completed run", () => {
    expect(
      ThreadSettlementService.threadWaitsOnBackgroundWork(
        shell({
          ...base,
          pendingBackgroundTasks: ["run:2", "run:3", "run:6"].map((run) => ({
            taskId: `task-${run}`,
            kind: "command" as const,
            description: "earlier command",
            awaited: true,
            runId: RunId.make(run),
          })),
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("waits on a subagent still running for the thread", () => {
    expect(
      ThreadSettlementService.threadWaitsOnBackgroundWork(
        shell({ ...base, pendingBackgroundTasks: [{ taskId: "sub", kind: "subagent" }] }),
        NOW_MS,
      ),
    ).toBe(true);
  });

  it("never waits behind a question, a failure, or a pin", () => {
    const waiting = {
      ...base,
      pendingBackgroundTasks: [{ taskId: "sub", kind: "subagent" as const }],
    };
    expect(
      ThreadSettlementService.threadWaitsOnBackgroundWork(
        shell({ ...waiting, status: "failed" }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.threadWaitsOnBackgroundWork(
        shell({ ...waiting, pinnedAt: at(-60_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.threadWaitsOnBackgroundWork(
        shell({
          ...waiting,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req-1"),
            kind: "user_input",
            createdAt: at(-30_000),
          },
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("does not wait before any run has completed", () => {
    expect(
      ThreadSettlementService.threadWaitsOnBackgroundWork(
        shell({
          latestRunId,
          pendingBackgroundTasks: [{ taskId: "sub", kind: "subagent" }],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });
});

describe("threadWaitSnoozeUntil", () => {
  it("snoozes a usage-limit failure until the provider reset plus buffer", () => {
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          status: "failed",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: DateTime.formatIso(at(60 * 60 * 1_000)),
          latestRunId: RunId.make("run-limited"),
          latestRunCompletedAt: at(-60_000),
        }),
        NOW_MS,
      ),
    ).toEqual({
      untilMs: NOW_MS + 60 * 60 * 1_000 + ThreadSettlementService.USAGE_LIMIT_SNOOZE_BUFFER_MS,
      signal: "usage-limit-reset",
    });
  });

  it("never snoozes a failure without a future reset", () => {
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          status: "failed",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: DateTime.formatIso(at(-60_000)),
        }),
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({ status: "failed", lastErrorClass: "usage_limit" }),
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("leaves queued work to queue recovery, including retries and stop holds", () => {
    for (const reason of ["failure", "stop", "usageLimit", "restart"] as const) {
      expect(
        ThreadSettlementService.threadWaitSnoozeUntil(
          shell({
            status: "queued",
            latestRunId: RunId.make("held"),
            latestRunQueueHeld: true,
            latestRunQueueHoldReason: reason,
            latestRunQueueRetryAt: at(60_000),
          }),
          NOW_MS,
        ),
      ).toBeNull();
    }
  });

  it("snoozes a completed thread waiting only on a pull-request watch", () => {
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          status: "completed",
          latestRunId: RunId.make("run-watch"),
          latestRunCompletedAt: at(-60_000),
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toEqual({
      untilMs: NOW_MS - 60_000 + ThreadSettlementService.WAITING_SNOOZE_TOTAL_MS,
      signal: "pr-watch",
    });
  });

  it("never clock-snoozes a thread whose last message hands the agent its next step", () => {
    const waiting = {
      status: "completed" as const,
      latestRunId: RunId.make("run-watch"),
      latestRunCompletedAt: at(-60_000),
      pendingBackgroundTasks: [
        { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" as const },
      ],
      latestAssistantTextTail:
        "Fix is committed. Next step: merge it and rerun the release when capacity allows.",
    };
    expect(ThreadSettlementService.hasActionableNextStep(shell(waiting))).toBe(true);
    expect(ThreadSettlementService.threadWaitSnoozeUntil(shell(waiting), NOW_MS)).toBeNull();
    // Verification after an external wait is not an agent move: it still snoozes.
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          ...waiting,
          latestAssistantTextTail: "Deployed. Next step: verify the deployed rev.",
        }),
        NOW_MS,
      )?.signal,
    ).toBe("pr-watch");
  });

  it("snoozes a completed thread whose latest run left its command running", () => {
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          status: "completed",
          latestRunId: RunId.make("run:latest"),
          latestRunCompletedAt: at(-60_000),
          pendingBackgroundTasks: [
            {
              taskId: "work-latest",
              kind: "command",
              awaited: true,
              runId: RunId.make("run:latest"),
            },
          ],
        }),
        NOW_MS,
      ),
    ).toEqual({
      untilMs: NOW_MS - 60_000 + ThreadSettlementService.WAITING_SNOOZE_TOTAL_MS,
      signal: "background-wake",
    });
  });

  it("does not recreate a snooze from a stale command record of an ended run", () => {
    // Explicit unsnooze, then a later run completes: lastSnoozeWakeAt predates that
    // completion, so only the run scoping keeps the ended run's waiter from re-snoozing.
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          status: "completed",
          latestRunId: RunId.make("run:564"),
          latestRunCompletedAt: at(-60_000),
          lastSnoozeWakeAt: at(-120_000),
          pendingBackgroundTasks: [
            {
              taskId: "work-558",
              kind: "command",
              awaited: true,
              runId: RunId.make("run:558"),
            },
          ],
        }),
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("keeps answers visible without a wake and never hides a decision behind a wait", () => {
    const finished = {
      status: "completed" as const,
      latestRunId: RunId.make("run-done"),
      latestRunCompletedAt: at(-2 * DAY_MS),
    };
    expect(ThreadSettlementService.threadWaitSnoozeUntil(shell(finished), NOW_MS)).toBeNull();
    const decide = {
      id: RuntimeRequestId.make("req-1"),
      kind: "user_input" as const,
      createdAt: at(-60_000),
    };
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({ ...finished, pendingRuntimeRequest: decide }),
        NOW_MS,
      ),
    ).toBeNull();
    // The same card beside other owed work, or an async (non-blocking) question, stays visible.
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          ...finished,
          pendingRuntimeRequest: decide,
          pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" as const }],
        }),
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({ ...finished, pendingRuntimeRequest: { ...decide, blocking: false } }),
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          ...finished,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req-2"),
            kind: "permission" as const,
            createdAt: at(-60_000),
          },
        }),
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({ ...finished, historyOrigin: "v1_import" }),
        NOW_MS,
      ),
    ).toBeNull();
    expect(
      ThreadSettlementService.threadWaitSnoozeUntil(
        shell({
          ...finished,
          lineage: {
            rootThreadId: ThreadId.make("thread-1"),
            parentThreadId: ThreadId.make("thread-parent"),
            relationshipToParent: "subagent",
          },
        }),
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("keeps a held queued thread out of auto-settlement", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          status: "queued",
          latestRunId: RunId.make("run-held"),
          latestRunRequestedAt: at(-DAY_MS),
          latestRunQueueHeld: true,
          latestRunQueueHoldReason: "failure",
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunId: RunId.make("run-done"),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const upper = {
      ...link,
      number: 43,
      url: "https://example.test/owner/repository/pull/43",
      snapshot: {
        ...link.snapshot!,
        baseBranch: "feature",
        headBranch: "follow-up",
        mergedAt: DateTime.formatIso(at(-500)),
      },
    };
    const optedOut = {
      ...thread,
      pullRequests: [link, upper],
      settleOnMerge: { "example.test/owner/repository#42": false },
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: optedOut }),
    ).toBeNull();

    const requested = { ...thread, settleOnMerge: { "example.test/owner/repository#42": true } };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: requested }),
    ).toEqual(thread.latestRunCompletedAt);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: requested,
        autoSettleOnMerge: false,
      }),
    ).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = {
      ...thread,
      branch: "review/pr-42",
      worktreePath: "/reviews/pr-42",
      branchPullRequest: null,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    const open = { ...persistedLink("open", at(-60_000)), number: 43 };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review, open] },
      }),
    ).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("settles an idle thread whose link was never synced only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const runId = RunId.make("carried");
    const carried = shell({
      ...snoozed,
      latestRunId: runId,
      latestRunCompletedAt: at(-DAY_MS),
      status: "completed",
      attention: {
        kind: "input",
        runId,
        sourceRunId: RunId.make("question"),
        sourceCompletedAtMs: DateTime.toEpochMillis(snoozed.snoozedAt),
      },
    });
    expect(ThreadSettlementService.isSnoozed(carried, NOW_MS)).toBe(true);
    const fresh = { ...carried, snoozedAt: at(-2 * DAY_MS - 1) };
    expect(ThreadSettlementService.isSnoozed(fresh, NOW_MS)).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed({ ...fresh, snoozeWakesOnRequest: false }, NOW_MS),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed({ ...fresh, latestRunId: RunId.make("next") }, NOW_MS),
    ).toBe(true);
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
        false,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
        false,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
        false,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
        false,
      ),
    ).toBe(false);
  });
  const request = {
    id: RuntimeRequestId.make("question"),
    kind: "user_input" as const,
    createdAt: at(-DAY_MS),
  };
  const events = {
    "a new question": { pendingRuntimeRequest: request },
    "an approval": { pendingRuntimeRequest: { ...request, kind: "command" as const } },
    "a guest message waiting for the owner": { pendingGuestMessageCount: 1 },
    "a failed run": { status: "failed" as const, latestRunCompletedAt: at(-DAY_MS) },
    "an agent message": { status: "completed" as const, latestRunCompletedAt: at(-DAY_MS) },
    "a subagent or side chat asking": {},
  };
  it.each([
    [true, "a new question", true],
    [true, "an approval", true],
    [true, "a guest message waiting for the owner", true],
    [true, "a failed run", false],
    [true, "an agent message", false],
    [true, "a subagent or side chat asking", true],
    [false, "a new question", false],
    [false, "an approval", false],
    [false, "a guest message waiting for the owner", false],
    [false, "a failed run", false],
    [false, "an agent message", false],
    [false, "a subagent or side chat asking", false],
  ] as const)("with early wake %s, %s wakes the snooze early: %s", (wakeEarly, event, wakes) => {
    const thread = shell({
      ...snoozed,
      ...(wakeEarly ? {} : { snoozeWakesOnRequest: false }),
      ...events[event],
    });
    const childAsks = event === "a subagent or side chat asking";
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS, childAsks)).toBe(!wakes);
    // The timer ends every snooze, whatever happened during it.
    expect(
      ThreadSettlementService.isSnoozed({ ...thread, snoozedUntil: at(-1) }, NOW_MS, childAsks),
    ).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS, false)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});

describe("delegated limit recovery sweep", () => {
  const parentId = ThreadId.make("thread-parent");
  const childId = ThreadId.make("thread-child");
  const runId = RunId.make("run-failed");
  const resetAt = DateTime.formatIso(at(60 * 60 * 1_000));

  const delegatedCandidate = (
    overrides: Partial<SettlementShell> = {},
  ): ProjectionStore.ProjectionSettlementCandidate =>
    shell({
      id: childId,
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
      status: "failed",
      latestRunId: runId,
      latestRunCompletedAt: at(-60_000),
      updatedAt: at(-60_000),
      ...overrides,
    });

  const recoveryCandidate = (
    overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
  ): ProjectionStore.ProjectionLimitRecoveryCandidate => ({
    id: childId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    status: "failed",
    lastErrorClass: "usage_limit",
    latestRunId: runId,
    usageLimitResetAt: resetAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    latestRunCompletedAt: at(-60_000),
    updatedAt: at(-60_000),
    limitRecovery: null,
    limitContinuation: null,
    snoozedUntil: null,
    delegate: true,
    ...overrides,
  });

  const runInitialSweep = (options: {
    readonly candidates: ReadonlyArray<ProjectionStore.ProjectionSettlementCandidate>;
    readonly releaseJob?: ThreadId;
    readonly autoSnoozeWaitingThreads?: boolean;
    readonly jobs?: ReadonlyArray<
      import("@t3tools/shared/orchestrationV2PendingBackgroundWork").ThreadJobHold
    >;
    readonly recoveries?: ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>;
    readonly autoResumeLimitedThreads?: boolean;
    readonly hasRunInterruptRequest?: boolean;
    readonly dispatchError?: Orchestrator.OrchestratorDispatchError;
    readonly messages?: ReadonlyArray<{
      readonly role: "user" | "assistant";
      readonly createdBy: "user" | "agent";
      readonly streaming: boolean;
      readonly runId?: RunId;
      readonly attachments?: readonly [];
      readonly text: string;
      readonly updatedAt: DateTime.Utc;
    }>;
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const warnings: Array<unknown> = [];
        const readCandidates = yield* Deferred.make<void>();
        const release = yield* Deferred.make<ThreadId>();
        const released = yield* Deferred.make<void>();
        const reads: Array<ThreadId | undefined> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        const layer = Layer.mergeAll(
          Logger.layer([logger], { mergeWithExisting: false }),
          NodeCrypto.layer,
          NodeServices.layer,
          ServerSettings.layerTest({
            autoResumeLimitedThreads: options.autoResumeLimitedThreads ?? true,
            autoSnoozeWaitingThreads: options.autoSnoozeWaitingThreads ?? true,
          }),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamDomainEvents: Stream.empty,
            streamReactorEvents: () => Stream.empty,
            dispatch: (command: OrchestrationV2ServerCommand) =>
              Effect.suspend(() => {
                dispatched.push(command);
                return options.dispatchError === undefined
                  ? Effect.void
                  : Effect.fail(options.dispatchError);
              }),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getSettlementCandidates: (id?: ThreadId) =>
              Effect.gen(function* () {
                reads.push(id);
                if (id === undefined) {
                  yield* Deferred.succeed(readCandidates, undefined);
                  return options.candidates;
                }
                yield* Deferred.succeed(released, undefined);
                return options.candidates.filter((candidate) => candidate.id === id);
              }),
            getThreadShell: () => Effect.succeed(null),
            getThreadJobHolds: () =>
              Deferred.isDone(release).pipe(
                Effect.map((ended) => (ended ? [] : (options.jobs ?? []))),
              ),
            getLimitRecoveryCandidates: () => Effect.succeed(options.recoveries ?? []),
            getThreadsWithPullRequests: () => Effect.succeed([]),
            hasRunInterruptRequest: () => Effect.succeed(options.hasRunInterruptRequest ?? false),
            getThreadRecords: () => Effect.succeed({ messages: options.messages ?? [] }),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ProjectStore.ProjectStoreV2, {
            listShells: () => Effect.succeed([]),
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Layer.succeed(GitManager.GitManager, {} as unknown as GitManager.GitManager["Service"]),
          Layer.succeed(PullRequestService.PullRequestService, {
            subscribeMerges: Effect.succeed(Stream.empty),
            subscribeRefreshes: Stream.empty,
          } as unknown as PullRequestService.PullRequestService["Service"]),
          Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            {} as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
          ),
          Layer.succeed(TerminalManager.TerminalManager, {
            hasActiveSubprocess: () => Effect.succeed(false),
            subscribeMetadata: () => Effect.succeed(() => {}),
          } as unknown as TerminalManager.TerminalManager["Service"]),
          Layer.succeed(
            ProjectSetupScriptRunner.ProjectSetupScriptRunner,
            {} as unknown as ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"],
          ),
          Layer.succeed(PendingSettleScripts.PendingSettleScripts, {
            has: () => false,
            isQueued: () => false,
            isPersisted: () => Effect.succeed(false),
            track: () => (effect) => effect,
            unstarted: [],
            enqueue: () => Effect.succeed(false),
            settle: () => Effect.void,
          }),
        );
        return yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.make;
          yield* service.start(Stream.fromEffect(Deferred.await(release)));
          yield* Deferred.await(readCandidates);
          yield* service.drain;
          if (options.releaseJob !== undefined) {
            yield* TestClock.adjust("12 minutes");
            yield* Deferred.succeed(release, options.releaseJob);
            yield* Deferred.await(released);
            yield* service.drain;
          }
          return { dispatched, warnings, reads };
        }).pipe(Effect.provide(layer));
      }),
    );

  it.effect("skips a delegated thread armed for usage-limit recovery without warning", () =>
    Effect.gen(function* () {
      const result = yield* runInitialSweep({
        candidates: [delegatedCandidate()],
        recoveries: [
          recoveryCandidate({
            limitRecovery: { runId, resetAt, autoResume: true, snooze: false },
          }),
        ],
      });
      expect(result.dispatched).toEqual([]);
      expect(result.warnings).toEqual([]);
    }),
  );

  it.effect("skips pending auto-arm unless stopped or auto-resume is disabled", () =>
    Effect.gen(function* () {
      const pending = yield* runInitialSweep({
        candidates: [delegatedCandidate()],
        recoveries: [recoveryCandidate({ limitRecovery: null })],
        autoResumeLimitedThreads: true,
      });
      expect(pending.dispatched).toEqual([]);
      expect(pending.warnings).toEqual([]);

      const stopped = yield* runInitialSweep({
        candidates: [delegatedCandidate()],
        recoveries: [recoveryCandidate({ limitRecovery: null })],
        autoResumeLimitedThreads: true,
        hasRunInterruptRequest: true,
      });
      expect(stopped.dispatched.map((command) => command.type)).toEqual(["thread.auto-settle"]);
      expect(stopped.warnings).toEqual([]);

      const disarmed = yield* runInitialSweep({
        candidates: [delegatedCandidate()],
        recoveries: [
          recoveryCandidate({
            limitRecovery: { runId, resetAt, autoResume: false, snooze: false },
          }),
        ],
        autoResumeLimitedThreads: true,
      });
      expect(disarmed.dispatched.map((command) => command.type)).toEqual(["thread.auto-settle"]);
      expect(disarmed.warnings).toEqual([]);
    }),
  );

  it.effect("suppresses warning on a limit-recovery dispatch race, keeps other warnings", () =>
    Effect.gen(function* () {
      const raced = yield* runInitialSweep({
        candidates: [delegatedCandidate()],
        recoveries: [],
        dispatchError: new Orchestrator.OrchestratorDispatchError({
          commandId: CommandId.make("cmd-race"),
          commandType: "thread.auto-settle",
          cause: DELEGATED_LIMIT_RECOVERY_WAIT_MESSAGE,
        }),
      });
      expect(raced.dispatched).toHaveLength(1);
      expect(raced.warnings).toEqual([]);

      const unexpected = yield* runInitialSweep({
        candidates: [delegatedCandidate()],
        recoveries: [],
        dispatchError: new Orchestrator.OrchestratorDispatchError({
          commandId: CommandId.make("cmd-other"),
          commandType: "thread.auto-settle",
          cause: "The thread is waiting for a runtime request.",
        }),
      });
      expect(unexpected.dispatched).toHaveLength(1);
      expect(unexpected.warnings).toHaveLength(1);
    }),
  );

  // state:svc.concurrency=alone,out-of-order
  it.effect("stays quiet when a newer turn beats the attention write", () =>
    Effect.gen(function* () {
      const candidates = [
        shell({
          id: childId,
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(-60_000),
          humanPrompt: true,
        }) as ProjectionStore.ProjectionSettlementCandidate,
      ];
      const alone = yield* runInitialSweep({ candidates });
      expect(alone.warnings).toEqual([]);
      const result = yield* runInitialSweep({
        candidates,
        dispatchError: new Orchestrator.OrchestratorDispatchError({
          commandId: CommandId.make("cmd-stale"),
          commandType: "thread.metadata.update",
          cause: ATTENTION_TURN_CHANGED_MESSAGE,
        }),
      });
      expect(result.dispatched.map((command) => command.type)).toEqual(["thread.metadata.update"]);
      expect(result.warnings).toEqual([]);
    }),
  );

  it.effect("unsnoozes a thread whose snooze has expired", () =>
    Effect.gen(function* () {
      const result = yield* runInitialSweep({
        candidates: [
          shell({
            id: ThreadId.make("thread-expired"),
            snoozedAt: at(-DAY_MS),
            snoozedUntil: at(-60_000),
          }),
          shell({
            id: ThreadId.make("queued-expired"),
            hasQueuedRun: true,
            snoozedAt: at(-DAY_MS),
            snoozedUntil: at(-60_000),
          }),
        ],
      });
      expect(result.dispatched).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "thread.unsnooze", threadId: "thread-expired" }),
          expect.objectContaining({ type: "thread.unsnooze", threadId: "queued-expired" }),
        ]),
      );
      expect(result.dispatched).toHaveLength(2);
    }),
  );

  it.effect("leaves an unexpired snooze alone", () =>
    Effect.gen(function* () {
      const result = yield* runInitialSweep({
        candidates: [
          shell({
            id: ThreadId.make("thread-still-snoozed"),
            snoozedAt: at(-DAY_MS),
            snoozedUntil: at(DAY_MS),
          }),
        ],
      });
      expect(result.dispatched).toEqual([]);
    }),
  );

  it.effect("leaves queued notifications to the queue when a background task owes a wake", () =>
    Effect.gen(function* () {
      const completed = {
        status: "completed" as const,
        latestRunId: runId,
        latestRunCompletedAt: at(-60_000),
        pendingBackgroundTasks: [
          { taskId: "task", kind: "command" as const, runId, awaited: true as const },
        ],
      };
      const result = yield* runInitialSweep({
        candidates: [
          shell({ ...completed, id: ThreadId.make("background") }),
          shell({ ...completed, id: ThreadId.make("queued"), hasQueuedRun: true }),
        ],
      });
      expect(result.dispatched).toEqual([
        expect.objectContaining({
          type: "thread.snooze",
          threadId: "background",
          snoozeReason: "signal:background-wake",
        }),
      ]);
    }),
  );

  it.effect("keeps an expired snooze while the last turn still owes background work", () =>
    Effect.gen(function* () {
      const runId = RunId.make("run-owed");
      const result = yield* runInitialSweep({
        candidates: [
          shell({
            id: ThreadId.make("thread-owed"),
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(-60_000),
            snoozedAt: at(-DAY_MS),
            snoozedUntil: at(-60_000),
            pendingBackgroundTasks: [
              { taskId: "task-owed", kind: "command", description: "build", runId },
            ],
          }),
        ],
      });
      expect(result.dispatched.map((command) => command.type)).not.toContain("thread.unsnooze");
    }),
  );

  it.effect("snoozes a usage-limit failure until its reset plus buffer", () =>
    Effect.gen(function* () {
      const result = yield* runInitialSweep({
        candidates: [
          shell({
            id: ThreadId.make("thread-limited"),
            status: "failed",
            lastErrorClass: "usage_limit",
            usageLimitResetAt: DateTime.formatIso(at(60 * 60 * 1_000)),
            latestRunId: RunId.make("run-limited"),
            latestRunCompletedAt: at(-60_000),
          }),
        ],
      });
      expect(result.dispatched).toHaveLength(1);
      const command = result.dispatched[0];
      expect(command?.type).toBe("thread.snooze");
      if (command?.type === "thread.snooze") {
        expect(Date.parse(command.snoozedUntil)).toBe(
          NOW_MS + 60 * 60 * 1_000 + ThreadSettlementService.USAGE_LIMIT_SNOOZE_BUFFER_MS,
        );
      }
    }),
  );

  it.effect("repairs old automatic sleeps after restart and preserves a manual one", () =>
    Effect.gen(function* () {
      const sleeping = {
        status: "waiting" as const,
        snoozedUntil: at(DAY_MS),
        snoozedAt: at(-30_000),
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-decide"),
          kind: "user_input" as const,
          createdAt: at(-60_000),
        },
      };
      const result = yield* runInitialSweep({
        candidates: [
          shell({ ...sleeping, id: ThreadId.make("decide"), snoozeReason: "signal:decide-card" }),
          shell({ ...sleeping, id: ThreadId.make("manual"), snoozeReason: "tomorrow" }),
          shell({
            id: ThreadId.make("finished"),
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(-2 * DAY_MS),
            snoozeReason: "signal:idle-default",
            snoozedUntil: at(DAY_MS),
          }),
        ],
      });
      expect(result.dispatched).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "thread.unsnooze", threadId: "decide" }),
          expect.objectContaining({ type: "thread.unsnooze", threadId: "finished" }),
        ]),
      );
      expect(result.dispatched).toHaveLength(2);
    }),
  );

  it.effect("waits for a durable job but surfaces results and sign-in requests alongside it", () =>
    Effect.gen(function* () {
      const completed = {
        status: "completed" as const,
        latestRunId: runId,
        latestRunCompletedAt: at(-60_000),
      };
      const result = yield* runInitialSweep({
        jobs: [{ jobId: "build", label: "Build", running: true, wake: "pending", endedAtMs: null }],
        candidates: [
          shell({ ...completed, id: ThreadId.make("build") }),
          shell({ ...completed, id: ThreadId.make("queued-behind-build"), hasQueuedRun: true }),
          shell({ ...completed, id: ThreadId.make("report"), hasReviewOutput: true }),
          shell({
            ...completed,
            id: ThreadId.make("review"),
            latestAssistantTextTail: "The new build is ready for you to try.",
          }),
          shell({
            ...completed,
            id: ThreadId.make("login"),
            pendingBackgroundTasks: [
              { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
            ],
          }),
        ],
      });
      expect(result.dispatched).toEqual([
        expect.objectContaining({
          type: "thread.snooze",
          threadId: "build",
          snoozeReason: "signal:job",
        }),
      ]);
    }),
  );

  it.effect("does not re-snooze on a job that ended before the latest run completed", () =>
    Effect.gen(function* () {
      const result = yield* runInitialSweep({
        jobs: [
          {
            jobId: "stale-build",
            label: "Stale build",
            running: false,
            wake: "pending",
            endedAtMs: NOW_MS - 120_000,
          },
        ],
        candidates: [
          shell({
            id: ThreadId.make("stale"),
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(-60_000),
            lastSnoozeWakeAt: at(-180_000),
            pendingBackgroundTasks: [
              {
                taskId: "work-old",
                kind: "command",
                awaited: true,
                runId: RunId.make("run:earlier"),
              },
            ],
          }),
          shell({
            id: ThreadId.make("user-paused"),
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(-60_000),
            snoozedAt: at(-30_000),
            snoozeReason: "user decision",
            snoozedUntil: at(60 * 60 * 1_000),
          }),
        ],
      });
      expect(result.dispatched).toEqual([]);
      expect(result.warnings).toEqual([]);
    }),
  );

  it.effect("wakes for plan approval and leaves a user-requested pause in place", () =>
    Effect.gen(function* () {
      const sleeping = {
        status: "completed" as const,
        latestRunId: runId,
        latestRunCompletedAt: at(-60_000),
        snoozedAt: at(-30_000),
        snoozedUntil: DateTime.makeUnsafe(INDEFINITE_SNOOZE_UNTIL),
        snoozeReason: "signal:user-resume",
      };
      const result = yield* runInitialSweep({
        candidates: [
          shell({ ...sleeping, id: ThreadId.make("plan"), hasActionableProposedPlan: true }),
          shell({ ...sleeping, id: ThreadId.make("user-paused") }),
        ],
      });
      expect(result.dispatched).toEqual([
        expect.objectContaining({ type: "thread.unsnooze", threadId: "plan" }),
      ]);
    }),
  );

  it.effect("automatically snoozes for a job beyond the old four-hour deadline", () =>
    Effect.gen(function* () {
      const result = yield* runInitialSweep({
        jobs: [{ jobId: "build", label: "Build", running: true, wake: "pending", endedAtMs: null }],
        candidates: [
          shell({
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(-DAY_MS),
          }),
        ],
      });
      expect(result.dispatched).toEqual([
        expect.objectContaining({
          type: "thread.snooze",
          snoozeReason: "signal:job",
          snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
        }),
      ]);
    }),
  );

  it.effect("releases the recorded job wait even if a newer job is running", () =>
    Effect.gen(function* () {
      const sleeping = {
        status: "completed" as const,
        latestRunId: runId,
        latestRunCompletedAt: at(-60_000),
        snoozedAt: at(-30_000),
        snoozedUntil: DateTime.makeUnsafe(INDEFINITE_SNOOZE_UNTIL),
        snoozeReason: "signal:job",
      };
      const result = yield* runInitialSweep({
        jobs: [
          { jobId: "done", label: null, running: false, wake: "pending", endedAtMs: NOW_MS },
          { jobId: "running", label: null, running: true, wake: "pending", endedAtMs: null },
        ],
        candidates: [
          shell({ ...sleeping, id: ThreadId.make("done"), snoozeJobIds: ["done"] }),
          shell({ ...sleeping, id: ThreadId.make("running"), snoozeJobIds: ["done", "running"] }),
        ],
      });
      expect(result.dispatched).toEqual([
        expect.objectContaining({ type: "thread.unsnooze", threadId: "done" }),
      ]);
    }),
  );

  it.effect("keeps a legacy finite job snooze with automatic snoozing off", () =>
    Effect.gen(function* () {
      const sleeping = {
        status: "completed" as const,
        latestRunId: runId,
        latestRunCompletedAt: at(-60_000),
        snoozedAt: at(-30_000),
        snoozeReason: "signal:job",
      };
      const result = yield* runInitialSweep({
        autoSnoozeWaitingThreads: false,
        jobs: [{ jobId: "build", label: "Build", running: true, wake: "pending", endedAtMs: null }],
        candidates: [
          shell({ ...sleeping, id: ThreadId.make("future"), snoozedUntil: at(60_000) }),
          shell({ ...sleeping, id: ThreadId.make("expired"), snoozedUntil: at(-1_000) }),
        ],
      });
      expect(result.dispatched).toEqual([
        expect.objectContaining({ type: "thread.unsnooze", threadId: "expired" }),
      ]);
    }),
  );

  it.effect("a job receipt wakes just its thread without intervening sweeps", () =>
    Effect.gen(function* () {
      const id = ThreadId.make("job-wait");
      const result = yield* runInitialSweep({
        releaseJob: id,
        jobs: [{ jobId: "build", label: "Build", running: true, wake: "pending", endedAtMs: null }],
        candidates: [
          shell({
            id,
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(-60_000),
            snoozedAt: at(-59_000),
            snoozeReason: "signal:job",
            snoozedUntil: at(ThreadSettlementService.WAITING_SNOOZE_TOTAL_MS - 60_000),
          }),
        ],
      });
      expect(result.reads).toEqual([undefined, id]);
      expect(result.dispatched).toEqual([
        expect.objectContaining({ type: "thread.unsnooze", threadId: id }),
      ]);
    }),
  );

  it.effect("settles only unattended completions and protects results for the user", () =>
    Effect.gen(function* () {
      const completed = {
        status: "completed" as const,
        latestRunId: runId,
        latestRunCompletedAt: at(-60_000),
        hasHumanParticipation: false,
      };
      const result = yield* runInitialSweep({
        candidates: [
          shell({ ...completed, id: ThreadId.make("routine") }),
          shell({ ...completed, id: ThreadId.make("human"), hasHumanParticipation: true }),
          shell({
            ...completed,
            id: ThreadId.make("review"),
            latestAssistantTextTail: "Ready for review.",
          }),
          shell({ ...completed, id: ThreadId.make("unknown"), latestRunId: RunId.make("another") }),
        ],
        messages: [
          {
            role: "assistant",
            createdBy: "agent",
            streaming: false,
            text: "Health check passed.",
            updatedAt: at(-60_000),
            runId,
            attachments: [],
          },
        ],
      });
      expect(result.dispatched).toEqual([
        expect.objectContaining({ type: "thread.auto-settle", threadId: "routine" }),
      ]);
    }),
  );

  it.effect("preserves a new behavior report even without a question or review request", () =>
    Effect.gen(function* () {
      const result = yield* runInitialSweep({
        candidates: [
          shell({
            status: "completed",
            latestRunId: runId,
            latestRunCompletedAt: at(-60_000),
            hasHumanParticipation: false,
          }),
        ],
        messages: [
          {
            role: "assistant",
            createdBy: "agent",
            streaming: false,
            runId,
            text: "The sidebar now shows only threads with new results.",
            updatedAt: at(-60_000),
            attachments: [],
          },
        ],
      });
      expect(result.dispatched).toEqual([]);
    }),
  );

  it.effect("never snoozes a thread with a pending user request", () =>
    Effect.gen(function* () {
      const runId = RunId.make("run-asked");
      const result = yield* runInitialSweep({
        candidates: [
          shell({
            id: ThreadId.make("thread-asked"),
            latestRunId: runId,
            latestRunCompletedAt: at(-60_000),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-1"),
              kind: "user_input",
              createdAt: at(-30_000),
            },
            pendingBackgroundTasks: [
              { taskId: "task-asked", kind: "command", description: "build", runId },
            ],
          }),
        ],
      });
      expect(result.dispatched).toEqual([]);
    }),
  );

  it("preserves earlier results through automated receipts and ignores an old declaration", () => {
    const runId = RunId.make("current");
    const previousId = RunId.make("previous");
    const receipt = { runId, human: false, text: "No changes.", hasOutput: false };
    const previous = {
      runId: previousId,
      sourceRunId: previousId,
      kind: "result" as const,
      summary: "The first build is live.",
    };
    // Explicit `nothing` clears carried results instead of keeping stale Done badges.
    expect(
      decideThreadAttention({ ...receipt, previous, declaration: { runId, vote: "nothing" } }).kind,
    ).toBe("routine");
    // An unvoted pure routine receipt preserves a prior structured result.
    expect(decideThreadAttention({ ...receipt, previous })).toEqual({ ...previous, runId });
    expect(
      decideThreadAttention({
        ...receipt,
        human: true,
        previous,
        text: "The second build is live.",
        declaration: { runId, vote: "result", summary: "The second build is live." },
      }),
    ).toMatchObject({
      runId,
      sourceRunId: runId,
      kind: "result",
      summary: "The second build is live.",
    });
    expect(
      decideThreadAttention({ ...receipt, declaration: { runId: previousId, vote: "nothing" } })
        .kind,
    ).toBe("unclassified");
    expect(
      decideThreadAttention({ ...receipt, text: "A report is available. ".repeat(30) }).kind,
    ).toBe("unclassified");
    // A self-declared input vote without a standalone summary or question is not input.
    expect(decideThreadAttention({ ...receipt, declaration: { runId, vote: "input" } }).kind).toBe(
      "maybe",
    );
    // An imperative ask with a structured summary classifies as input with that summary.
    expect(
      decideThreadAttention({
        ...receipt,
        text: "Still waits on your A/B/C answer, unchanged.",
        declaration: {
          runId,
          vote: "input",
          summary: "Choose A, B, or C for redacting old keys on the build host.",
        },
      }),
    ).toMatchObject({
      runId,
      kind: "input",
      summary: "Choose A, B, or C for redacting old keys on the build host.",
    });
    const disputed = decideThreadAttention({ ...receipt, declaration: { runId, vote: "result" } });
    expect(disputed.kind).toBe("maybe");
    const feedback = {
      move: { runId, from: "maybe" as const, to: "result" as const },
      pattern: disputed.pattern!,
    };
    const repeated = {
      ...receipt,
      runId: previousId,
      declaration: { runId: previousId, vote: "result" as const },
      feedback,
    };
    expect(decideThreadAttention(repeated).kind).toBe("result");
    const repeatedNotice = {
      ...repeated,
      text: "Report ready for review.",
      declaration: {
        runId: previousId,
        vote: "result" as const,
        summary: "Report ready for review.",
      },
    };
    const notice = decideThreadAttention(repeatedNotice);
    const correctedNotice = {
      ...repeatedNotice,
      runId,
      declaration: { runId, vote: "result" as const, summary: "Report ready for review." },
      feedback: {
        move: { runId: previousId, from: "result" as const, to: "maybe" as const },
        pattern: notice.pattern!,
      },
    };
    expect(decideThreadAttention(correctedNotice).kind).toBe("maybe");
    expect(decideThreadAttention({ ...correctedNotice, text: "What should I review?" }).kind).toBe(
      "input",
    );
    expect(
      decideThreadAttention({
        ...correctedNotice,
        text: "The mockups are ready.\n\n**Which direction, or what should I take from which?**",
      }).kind,
    ).toBe("input");
    expect(
      decideThreadAttention({ ...correctedNotice, text: "**I will verify what you asked?**" }).kind,
    ).not.toBe("input");
    expect(
      decideThreadAttention({
        ...repeated,
        text: "Checks passed.",
        declaration: { runId: previousId, vote: "result", summary: "Checks passed." },
      }).kind,
    ).toBe("maybe");
    expect(
      decideThreadAttention({
        ...repeated,
        human: true,
        text: "No changes. The new tab is live.",
        declaration: { runId: previousId, vote: "result", summary: "The new tab is live." },
      }).kind,
    ).toBe("result");
    expect(
      decideThreadAttention({ ...receipt, declaration: { runId, vote: "nothing" } }).kind,
    ).toBe("routine");
    // Output from an automated turn that nobody voted on is not a result for the user.
    expect(decideThreadAttention({ ...receipt, hasOutput: true }).kind).toBe("unclassified");
    expect(decideThreadAttention({ ...receipt, text: "Which version should I keep?" }).kind).toBe(
      "input",
    );
  });

  // state:svc.data=current,missing-field
  it("keeps an exact unvoted system probe out of Maybe", () => {
    const runId = RunId.make("run:health-probe");
    const probe = {
      runId,
      human: false,
      hasHumanParticipation: false,
      text: "T3 PROBE OK",
      hasOutput: false,
    };
    expect(decideThreadAttention(probe).kind).toBe("routine");
    expect(decideThreadAttention({ ...probe, declaration: { runId, vote: "nothing" } }).kind).toBe(
      "routine",
    );
    expect(decideThreadAttention({ ...probe, human: true }).kind).toBe("result");
    expect(decideThreadAttention({ ...probe, hasHumanParticipation: true }).kind).toBe(
      "unclassified",
    );
    expect(decideThreadAttention({ ...probe, hasOutput: true }).kind).toBe("unclassified");
    expect(decideThreadAttention({ ...probe, text: "T3 PROBE OK. Inspect the result." }).kind).toBe(
      "unclassified",
    );
  });

  // state:svc.scale=one,beyond-limit
  it("keeps automated nothing-vote receipt tails out of Maybe while genuine human results still card", () => {
    const runId = RunId.make("run-688");
    // Real CAD (3D) tail: turn-check automated prompt, agent verified a filing
    // receipt, declared vote=nothing, and an old feedback move says result.
    const cadReceipt =
      "Verified filing receipt [my5b57o2-c169bcb8](~/codeguard-incidents/my5b57o2-c169bcb8.json), updated Dec 29 at 02:37 UTC, `foundBy: live`.";
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: true,
        text: cadReceipt,
        hasOutput: false,
        declaration: { runId, vote: "nothing" },
        feedback: {
          move: { runId: RunId.make("run-673"), from: "unclassified", to: "result" },
          pattern: "stale-pattern-from-run-673",
        },
        previous: { runId, sourceRunId: runId, kind: "maybe" },
      }).kind,
    ).toBe("routine");
    // Automated output with a result vote stays a result card (existing contract):
    // only the nothing declaration on automated runs leaves the piles.
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: false,
        text: "Rendered the layout comparison mock.",
        hasOutput: true,
        declaration: { runId, vote: "result", summary: "Rendered the layout comparison mock." },
      }),
    ).toMatchObject({ kind: "result", summary: "Rendered the layout comparison mock." });
    // The same output on a human-participated thread is a genuine result card.
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: true,
        text: "The updated Blender assembly and all 25 renders are synced and verified.",
        hasOutput: true,
        declaration: { runId, vote: "result", summary: "Renders synced and verified." },
      }),
    ).toMatchObject({ kind: "result", summary: "Renders synced and verified." });
    // A human run that declared nothing over a substantive report stays maybe.
    expect(
      decideThreadAttention({
        runId,
        human: true,
        text: cadReceipt,
        hasOutput: false,
        declaration: { runId, vote: "nothing" },
      }).kind,
    ).toBe("maybe");
  });

  // state:agent.session=idle,resumed
  it("clears stale carried input/result on explicit nothing votes and requires structured asks", () => {
    const runId = RunId.make("run-140");
    const earlier = RunId.make("run-139");
    // Bare input vote with no summary and no question is not input.
    expect(
      decideThreadAttention({
        runId: earlier,
        human: false,
        text: "Deadlock escalated to policy owner. Waiting on policy owner to unblock push.",
        hasOutput: false,
        declaration: { runId: earlier, vote: "input" },
      }).kind,
    ).toBe("maybe");
    // Explicit nothing clears carried input from an earlier run.
    expect(
      decideThreadAttention({
        runId,
        human: false,
        text: "Cleared attention to nothing; waiting on policy owner.",
        hasOutput: false,
        declaration: { runId, vote: "nothing" },
        previous: { runId: earlier, sourceRunId: earlier, kind: "input" },
      }).kind,
    ).toBe("routine");
    // Explicit nothing clears carried result from an earlier run.
    expect(
      decideThreadAttention({
        runId,
        human: false,
        text: "Noted: that thread queued the deploy of 63a0387d. Nothing more to do.",
        hasOutput: false,
        declaration: { runId, vote: "nothing" },
        previous: { runId: earlier, sourceRunId: earlier, kind: "result" },
      }).kind,
    ).toBe("routine");
    // Stored same-run bad input reclassifies on sweep unless user explicitly moved it.
    expect(
      decideThreadAttention({
        runId,
        human: false,
        text: "Waiting on policy owner.",
        hasOutput: false,
        declaration: { runId, vote: "input" },
        previous: { runId, sourceRunId: runId, kind: "input" },
      }).kind,
    ).toBe("maybe");
    // Unvoted pure routine receipt preserves a prior structured ask.
    expect(
      decideThreadAttention({
        runId,
        human: false,
        text: "No changes.",
        hasOutput: false,
        previous: {
          runId: earlier,
          sourceRunId: earlier,
          kind: "input",
          summary: "Tap Authorize on the work laptop and paste the code.",
        },
      }),
    ).toMatchObject({
      runId,
      sourceRunId: earlier,
      kind: "input",
      summary: "Tap Authorize on the work laptop and paste the code.",
    });
    // Automated probe with output but no user vote stays unclassified (collapses to Maybe).
    expect(
      decideThreadAttention({
        runId,
        human: false,
        text: "Peer-landing proof passed on the first attempt, with no refusal.",
        hasOutput: true,
      }).kind,
    ).toBe("unclassified");
    // Human-prompted turn with an answer stays result.
    expect(
      decideThreadAttention({
        runId,
        human: true,
        text: "Source lines grew from 44k to 346k across 3,460 commits.",
        hasOutput: false,
      }).kind,
    ).toBe("result");
    // Inter-agent Done relays and automated check/job receipts without review output or
    // an explicit review request collapse into Maybe even on human-participated threads.
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: true,
        text: "Checked origin/main (bcbe0f18): d0aaa2b0 already has two concurrent verification commits on main. Sent confirmation directly to Neuland.",
        hasOutput: false,
        declaration: {
          runId,
          vote: "result",
          summary:
            "Confirmed d0aaa2b0 is already verified on origin/main by e6dd251b and 84773975 (verified.cjs exit 0) and notified [Neuland].",
        },
      }).kind,
    ).toBe("maybe");
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: true,
        text: "Both items from where the thread stopped are now resolved and verified: interrupted waste/repeats alert routed to Codeguard.",
        hasOutput: false,
        declaration: {
          runId,
          vote: "result",
          summary:
            "Checked the interrupted waste/repeats alert (false positive; routed to Codeguard).",
        },
      }).kind,
    ).toBe("maybe");
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: true,
        text: "Selective recovery is complete and verified against the live archive.",
        hasOutput: false,
        declaration: {
          runId,
          vote: "result",
          summary: "All 476 selected House of Homelite threads are recovered and verified.",
        },
      }).kind,
    ).toBe("maybe");
    // Automated turns that explicitly ask for user review or produce review output stay result;
    // structured input asks stay input.
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: true,
        text: "Updated the tax loss review; ready for your review.",
        hasOutput: false,
        declaration: { runId, vote: "result", summary: "Updated the tax loss review." },
      }),
    ).toMatchObject({ kind: "result", summary: "Updated the tax loss review." });
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: false,
        text: "Rendered the layout comparison mock.",
        hasOutput: true,
        declaration: { runId, vote: "result", summary: "Rendered the layout comparison mock." },
      }),
    ).toMatchObject({ kind: "result", summary: "Rendered the layout comparison mock." });
    expect(
      decideThreadAttention({
        runId,
        human: false,
        hasHumanParticipation: false,
        text: "Confirm Thunderbird push folders on your phone.",
        hasOutput: false,
        declaration: { runId, vote: "input", summary: "Confirm Thunderbird push folders." },
      }),
    ).toMatchObject({ kind: "input", summary: "Confirm Thunderbird push folders." });
  });

  it.effect(
    "keeps a disputed result out of automatic settlement and replays its decision once",
    () =>
      Effect.gen(function* () {
        const runId = RunId.make("disputed");
        const candidate = shell({
          status: "completed",
          latestRunId: runId,
          latestRunCompletedAt: at(-55),
          hasHumanParticipation: false,
          humanPrompt: false,
          latestAssistantTextTail: "No changes.",
          attentionDeclaration: { runId, vote: "result" },
        });
        const attention = { runId, sourceRunId: runId, kind: "maybe" as const };
        const first = yield* runInitialSweep({ candidates: [candidate] });
        expect(first.dispatched).toMatchObject([{ type: "thread.metadata.update", attention }]);
        const again = yield* runInitialSweep({ candidates: [{ ...candidate, attention }] });
        expect(again.dispatched).toEqual([]);
      }),
  );

  // state:agent.session=idle,resumed
  it.effect("settles a result only once the user has read it and it asks nothing", () =>
    Effect.gen(function* () {
      const runId = RunId.make("read-result");
      const settled = (overrides: Parameters<typeof shell>[0]) =>
        runInitialSweep({
          candidates: [
            shell({
              status: "completed",
              latestRunId: runId,
              latestRunCompletedAt: at(-180 * 60_000),
              humanPrompt: true,
              hasReviewOutput: true,
              latestAssistantTextTail: "Fixed the header.",
              attention: { runId, sourceRunId: runId, kind: "result" },
              lastVisitedAt: at(-120 * 60_000),
              opens: { openedAt: NOW_MS - 120 * 60_000, score: 1, picks: [] },
              ...overrides,
            }),
          ],
        }).pipe(
          Effect.map(({ dispatched }) =>
            dispatched.some((command) => command.type === "thread.auto-settle"),
          ),
        );
      expect(yield* settled({})).toBe(true);
      expect(yield* settled({ lastVisitedAt: null })).toBe(false);
      expect(yield* settled({ lastVisitedAt: at(-181 * 60_000) })).toBe(false);
      const openedAt = (minutes: number) => ({
        opens: { openedAt: NOW_MS - minutes * 60_000, score: 1, picks: [] },
      });
      expect(yield* settled({ opens: null })).toBe(false);
      expect(yield* settled(openedAt(200))).toBe(false);
      expect(yield* settled(openedAt(5))).toBe(false);
      expect(yield* settled({ lastSnoozeWakeAt: at(-60_000) })).toBe(false);
      expect(yield* settled({ hasActionableProposedPlan: true })).toBe(false);
      expect(yield* settled({ latestAssistantTextTail: "Should I ship it?" })).toBe(false);
    }),
  );

  it.effect(
    "reconciles an unclassified receipt and an older structured result after a missed turn end",
    () =>
      Effect.gen(function* () {
        const completed = {
          status: "completed" as const,
          latestRunId: RunId.make("receipt"),
          latestRunCompletedAt: at(-DAY_MS),
          humanPrompt: false,
          latestAssistantTextTail: "Worker finished.",
        };
        const previousId = RunId.make("open-result");
        const previous = {
          runId: previousId,
          sourceRunId: previousId,
          kind: "result" as const,
          summary: "Preview is ready to inspect.",
        };
        const result = yield* runInitialSweep({
          candidates: [
            shell(completed),
            {
              ...shell({
                ...completed,
                id: ThreadId.make("with-result"),
                latestRunId: RunId.make("later"),
                latestAssistantTextTail: "No changes.",
              }),
              attention: previous,
            },
          ],
        });
        expect(result.dispatched).toHaveLength(2);
        expect(result.dispatched).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: "thread.metadata.update",
              attention: expect.objectContaining({
                kind: "unclassified",
                runId: completed.latestRunId,
              }),
            }),
            expect.objectContaining({
              type: "thread.metadata.update",
              attention: { ...previous, runId: RunId.make("later") },
            }),
          ]),
        );
      }),
  );

  it.effect("never auto-snoozes a completed thread whose reply asks a follow-up question", () =>
    Effect.gen(function* () {
      const text = "What is your total budget in euros? Should I set that up?";
      const runId = RunId.make("run-1");
      const result = yield* runInitialSweep({
        candidates: [
          shell({
            id: ThreadId.make("thread-drone"),
            status: "completed",
            latestRunId: runId,
            humanPrompt: false,
            latestAssistantTextTail: text,
            latestRunCompletedAt: at(-55),
            latestUserMessageAt: at(-60_000),
          }),
          shell({
            id: ThreadId.make("snoozed-question"),
            status: "completed",
            latestRunId: RunId.make("asked-after-snooze"),
            humanPrompt: false,
            latestAssistantTextTail: text,
            latestRunCompletedAt: at(-55),
            snoozedAt: at(-60_000),
            snoozedUntil: at(DAY_MS),
          }),
        ],
        messages: [
          {
            role: "assistant",
            createdBy: "agent",
            streaming: false,
            text,
            updatedAt: at(-200),
          },
        ],
      });
      expect(result.dispatched).toHaveLength(2);
      expect(result.dispatched).toEqual(
        expect.arrayContaining(
          [runId, RunId.make("asked-after-snooze")].map((id) =>
            expect.objectContaining({
              type: "thread.metadata.update",
              attention: expect.objectContaining({
                kind: "input",
                runId: id,
                sourceRunId: id,
                sourceCompletedAtMs: NOW_MS - 55,
              }),
            }),
          ),
        ),
      );
    }),
  );
});

describe("checkAutomationSettlement", () => {
  const threadId = ThreadId.make("thread-automation");
  const runId = RunId.make("run-automation");

  const candidate = (
    overrides: Partial<SettlementShell> = {},
  ): ProjectionStore.ProjectionSettlementCandidate =>
    shell({
      id: threadId,
      status: "completed",
      latestRunId: runId,
      latestRunCompletedAt: at(-60_000),
      updatedAt: at(-60_000),
      hasHumanParticipation: false,
      ...overrides,
    });

  const assistant = (overrides: { readonly runId?: RunId; readonly text?: string } = {}) => ({
    role: "assistant" as const,
    createdBy: "agent" as const,
    streaming: false,
    text: overrides.text ?? "Health check passed.",
    updatedAt: at(-60_000),
    runId: overrides.runId ?? runId,
    attachments: [] as const,
  });

  const check = (options: {
    readonly candidate?: ProjectionStore.ProjectionSettlementCandidate;
    readonly expectedRunId?: RunId;
    readonly messages?: ReadonlyArray<ReturnType<typeof assistant>>;
    readonly terminalActive?: boolean;
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const candidates = options.candidate === undefined ? [] : [options.candidate];
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const layer = Layer.mergeAll(
          NodeCrypto.layer,
          NodeServices.layer,
          ServerSettings.layerTest({}),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamDomainEvents: Stream.empty,
            streamReactorEvents: () => Stream.empty,
            dispatch: (command: OrchestrationV2ServerCommand) =>
              Effect.sync(() => {
                dispatched.push(command);
              }),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getSettlementCandidates: (id?: ThreadId) =>
              Effect.succeed(
                id === undefined ? candidates : candidates.filter((entry) => entry.id === id),
              ),
            getThreadShell: () => Effect.succeed(null),
            getThreadJobHolds: () => Effect.succeed([]),
            getLimitRecoveryCandidates: () => Effect.succeed([]),
            getThreadsWithPullRequests: () => Effect.succeed([]),
            hasRunInterruptRequest: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed({ messages: options.messages ?? [] }),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ProjectStore.ProjectStoreV2, {
            listShells: () => Effect.succeed([]),
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Layer.succeed(GitManager.GitManager, {} as unknown as GitManager.GitManager["Service"]),
          Layer.succeed(PullRequestService.PullRequestService, {
            subscribeMerges: Effect.succeed(Stream.empty),
            subscribeRefreshes: Stream.empty,
          } as unknown as PullRequestService.PullRequestService["Service"]),
          Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            {} as unknown as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
          ),
          Layer.succeed(TerminalManager.TerminalManager, {
            hasActiveSubprocess: () => Effect.succeed(options.terminalActive ?? false),
            subscribeMetadata: () => Effect.succeed(() => {}),
          } as unknown as TerminalManager.TerminalManager["Service"]),
          Layer.succeed(
            ProjectSetupScriptRunner.ProjectSetupScriptRunner,
            {} as unknown as ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"],
          ),
          Layer.succeed(PendingSettleScripts.PendingSettleScripts, {
            has: () => false,
            isQueued: () => false,
            isPersisted: () => Effect.succeed(false),
            track: () => (effect) => effect,
            unstarted: [],
            enqueue: () => Effect.succeed(false),
            settle: () => Effect.void,
          }),
        );
        return yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.make;
          return yield* service.checkAutomationSettlement(threadId, options.expectedRunId ?? runId);
        }).pipe(Effect.provide(layer));
      }),
    );

  it.effect("allows the expected run of a machine-only top-level thread", () =>
    Effect.gen(function* () {
      expect(yield* check({ candidate: candidate(), messages: [assistant()] })).toBe(true);
    }),
  );

  it.effect("refuses an assistant result from another run", () =>
    Effect.gen(function* () {
      expect(
        yield* check({
          candidate: candidate(),
          messages: [assistant({ runId: RunId.make("run-earlier") })],
        }),
      ).toBe(false);
    }),
  );

  it.effect("refuses when the latest run is not the expected run", () =>
    Effect.gen(function* () {
      expect(
        yield* check({
          candidate: candidate(),
          expectedRunId: RunId.make("run-other"),
          messages: [assistant()],
        }),
      ).toBe(false);
    }),
  );

  it.effect("refuses a decision question through the shared evidence gate", () =>
    Effect.gen(function* () {
      expect(
        yield* check({
          candidate: candidate(),
          messages: [assistant({ text: "Should I merge this now?" })],
        }),
      ).toBe(false);
    }),
  );

  it.effect("refuses not-done evidence through the shared gate", () =>
    Effect.gen(function* () {
      expect(
        yield* check({
          candidate: candidate(),
          messages: [assistant({ text: "The work is not done yet." })],
        }),
      ).toBe(false);
    }),
  );

  it.effect("refuses a delegated thread instead of taking the gate bypass", () =>
    Effect.gen(function* () {
      expect(
        yield* check({
          candidate: candidate({
            lineage: {
              rootThreadId: ThreadId.make("thread-parent"),
              parentThreadId: ThreadId.make("thread-parent"),
              relationshipToParent: "subagent",
            },
          }),
          messages: [assistant()],
        }),
      ).toBe(false);
    }),
  );

  it.effect("refuses while a terminal subprocess is live", () =>
    Effect.gen(function* () {
      expect(
        yield* check({
          candidate: candidate(),
          messages: [assistant()],
          terminalActive: true,
        }),
      ).toBe(false);
    }),
  );
});
