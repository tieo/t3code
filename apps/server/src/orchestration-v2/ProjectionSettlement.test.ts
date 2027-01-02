import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
} from "../../testkit/PullRequestFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";
import { buildBoundedThreadProjection } from "./threadHistoryPaging.ts";
import { decideThreadAttention } from "./threadAttention.ts";

const layerSql = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const old = DateTime.subtract(now, { days: 10 });
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:settlement:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:settlement"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feature",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: old,
    updatedAt: old,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: old,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"] = "completed",
  ordinal = 1,
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: old,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: old,
      startedAt: status === "queued" ? null : old,
      completedAt: ["completed", "rolled_back", "failed"].includes(status) ? old : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

const createItem = Effect.fn(function* (
  threadId: ThreadId,
  runId: RunId,
  status: "idle" | "running" | "completed",
  persistent = false,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make(`event:item:${runId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: old,
    payload: {
      id: TurnItemId.make(`item:${runId}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "dynamic_tool",
      status,
      title: null,
      startedAt: old,
      completedAt: status === "completed" ? old : null,
      updatedAt: old,
      toolName: "background",
      input: persistent ? { persistent: true } : null,
      output: null,
    },
  });
});

it.effect(
  "sql: discovers settlement work with the same activity and background semantics as the shell",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const idle = yield* createThread("idle");
      const completed = yield* createThread("completed");
      yield* createRun(completed);
      for (const [name, overrides] of [
        ["archived", { archivedAt: old }],
        ["deleted", { deletedAt: old }],
        ["settled", { settledOverride: "settled" }],
        ["unsettled", { settledOverride: "active" }],
        ["pinned", { pinnedAt: old }],
        ["auto-settle-disabled", { autoSettleDisabledAt: old }],
      ] satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2AppThread>]>) {
        yield* createRun(yield* createThread(name, overrides));
      }
      for (const status of ["preparing", "starting", "running", "waiting"] as const) {
        yield* createRun(yield* createThread(status), status);
      }
      const queued = yield* createThread("queued");
      yield* createRun(queued, "queued");
      const blocked = yield* createThread("blocked");
      yield* store.apply({
        id: EventId.make("event:settlement:request"),
        type: "runtime-request.updated",
        threadId: blocked,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make("request:settlement"),
          nodeId: NodeId.make("node:settlement"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Process stopped" },
          createdAt: old,
          resolvedAt: null,
        },
      });
      const recent = yield* createThread("recent-message");
      yield* createRun(recent);
      yield* store.apply({
        id: EventId.make("event:settlement:message"),
        type: "message.updated",
        threadId: recent,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("message:settlement:recent"),
          threadId: recent,
          runId: null,
          nodeId: null,
          role: "user",
          text: "Next turn",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      const snoozed = yield* createThread("snoozed", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: now,
      });
      yield* createRun(snoozed);
      const woke = yield* createThread("woke", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: DateTime.subtract(old, { days: 1 }),
      });
      yield* createRun(woke, "failed");
      const background = yield* createThread("idle-background");
      yield* createItem(background, yield* createRun(background), "idle");
      const persistent = yield* createThread("persistent-monitor");
      yield* createItem(persistent, yield* createRun(persistent), "running", true);
      const rolledBack = yield* createThread("rolled-back-background");
      yield* createItem(rolledBack, yield* createRun(rolledBack, "rolled_back"), "running");
      yield* createRun(rolledBack, "completed", 2);
      const roster = yield* createThread("provider-roster");
      yield* createRun(roster);
      yield* store.apply({
        id: EventId.make("event:settlement:roster"),
        type: "provider-thread.updated",
        threadId: roster,
        occurredAt: old,
        payload: {
          id: ProviderThreadId.make("provider-thread:settlement"),
          appThreadId: roster,
          ownerNodeId: null,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: old,
          updatedAt: old,
          pendingBackgroundTasks: [{ taskId: "running-task", kind: "subagent" }],
        },
      });
      // A scheduled check's blank reply is quiet; a report is not.
      const checks = new Map<string, ThreadId>();
      for (const [name, reply] of [
        ["quiet-check", " \n\t "],
        ["reported-check", "Host is offline."],
      ] as const) {
        const threadId = yield* createThread(name);
        const runId = yield* createRun(threadId);
        checks.set(name, threadId);
        for (const [id, role, text] of [
          [`message:${runId}`, "user", "Report outages only."],
          [`message:${runId}:reply`, "assistant", reply],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:${id}`),
            type: "message.updated",
            threadId,
            occurredAt: old,
            payload: {
              createdBy: "agent",
              creationSource: "server",
              id: MessageId.make(id),
              threadId,
              runId,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              ...(role === "user" ? { scheduledTaskId: ScheduledTaskId.make("task:check") } : {}),
              createdAt: old,
              updatedAt: old,
            },
          });
        }
      }
      const candidates = yield* store.getSettlementCandidates();
      const shell = yield* store.getShellSnapshot({ location: "active" });
      const eligible = candidates.filter((thread) =>
        ThreadSettlementService.isAutoSettlementCandidate(thread, DateTime.toEpochMillis(now)),
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set([
          idle,
          completed,
          queued,
          snoozed,
          woke,
          background,
          persistent,
          rolledBack,
          ...checks.values(),
        ]),
      );
      assert.deepEqual(
        candidates.filter((thread) => thread.latestRunQuiet).map((thread) => thread.id),
        [checks.get("quiet-check")],
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set(
          shell.threads
            .filter((thread) =>
              ThreadSettlementService.isAutoSettlementCandidate(
                thread,
                DateTime.toEpochMillis(now),
              ),
            )
            .map((thread) => thread.id),
        ),
      );
      for (const candidate of candidates) {
        const expected = shell.threads.find((thread) => thread.id === candidate.id)!;
        assert.deepEqual(candidate.pendingBackgroundTasks, expected.pendingBackgroundTasks);
        const memory = ProjectionStore.threadShellFromProjection(
          yield* store.getThreadProjection(candidate.id),
        );
        assert.deepEqual(
          [expected.latestRunQuiet, memory.latestRunQuiet],
          [candidate.latestRunQuiet, candidate.latestRunQuiet],
        );
        const settings = {
          pullRequest: null,
          nowMs: DateTime.toEpochMillis(now),
          autoSettleAfterDays: 7,
          autoSettleOnMerge: false,
        };
        assert.deepEqual(
          ThreadSettlementService.resolveAutoSettlementAt({ ...settings, thread: candidate }),
          ThreadSettlementService.resolveAutoSettlementAt({
            ...settings,
            thread: {
              ...expected,
              latestResumingMessageAt: candidate.latestResumingMessageAt,
            },
          }),
        );
      }
      assert.equal(
        DateTime.formatIso((yield* store.getThread(completed)).createdAt),
        DateTime.formatIso(old),
      );
      assert.equal(
        (yield* store.getThread(ThreadId.make("missing")).pipe(Effect.flip))._tag,
        "ProjectionStoreThreadNotFoundError",
      );
    }).pipe(Effect.provide(layerSql)),
);

// regression: #18386
it.effect("sql: blocked tool calls hold settlement until the user opens the thread", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const denied = yield* createThread("denied");
    const deniedRun = yield* createRun(denied, "completed", 1, { permissionDenied: true });
    const held = yield* createThread("denied-held-successor");
    const heldBehind = yield* createRun(held, "completed", 1, { permissionDenied: true });
    yield* createRun(held, "queued", 2, { queueHeld: true });
    const opened = yield* createThread("denied-opened", { lastVisitedAt: old });
    yield* createRun(opened, "completed", 1, { permissionDenied: true });
    const reopened = yield* createThread("denied-visited-before", {
      lastVisitedAt: DateTime.subtract(old, { minutes: 1 }),
    });
    yield* createRun(reopened, "completed", 1, { permissionDenied: true });
    const answered = yield* createThread("denied-answered");
    yield* createRun(answered, "completed", 1, { permissionDenied: true });
    const answer = yield* createRun(answered, "completed", 2);

    const candidates = yield* store.getSettlementCandidates();
    // A thread with a held user queue is not a candidate at all, which settles
    // nothing; only a present candidate reaches the resolver.
    const settles = (threadId: ThreadId) => {
      const candidate = candidates.find((thread) => thread.id === threadId);
      return (
        candidate !== undefined &&
        ThreadSettlementService.resolveAutoSettlementAt({
          thread: candidate,
          pullRequest: null,
          nowMs: DateTime.toEpochMillis(now),
          autoSettleAfterDays: 7,
          autoSettleOnMerge: false,
        }) !== null
      );
    };
    assert.deepEqual([denied, held, reopened, opened, answered].map(settles), [
      false,
      false,
      false,
      true,
      true,
    ]);
    // A delegated thread's outcome goes to its parent, so nobody has to open it.
    const blocked = candidates.find((thread) => thread.id === denied)!;
    const lineage = { ...blocked.lineage, relationshipToParent: "subagent" as const };
    assert.isTrue(
      ThreadSettlementService.isAutoSettlementCandidate(
        { ...blocked, lineage },
        DateTime.toEpochMillis(now),
      ),
    );

    const { threads } = yield* store.getShellSnapshot({ location: "active" });
    for (const [threadId, runId, permissionDenied] of [
      [denied, deniedRun, true],
      [held, heldBehind, true],
      [answered, answer, false],
    ] as const) {
      const memory = ProjectionStore.threadShellFromProjection(
        yield* store.getThreadProjection(threadId),
      );
      for (const shell of [threads.find((thread) => thread.id === threadId)!, memory]) {
        assert.equal(shell.latestRunId, runId);
        assert.equal(shell.latestRunPermissionDenied, permissionDenied);
      }
    }
  }).pipe(Effect.provide(layerSql)),
);

const pullRequestLink = (number: number) => ({
  host: "github.com",
  repository: "owner/repository",
  number,
  url: `https://github.com/owner/repository/pull/${number}`,
  source: "manual" as const,
  linkedAt: DateTime.formatIso(old),
  snapshot: null,
  stack: null,
});

it.effect("a shared branch lookup settles only threads that linked the PR before merge", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(now));
    const staleLookup = yield* Deferred.make<void>();
    const mergedLookup = yield* Deferred.make<void>();
    let stale = true;
    const mergedAt = DateTime.formatIso(DateTime.subtract(now, { hours: 2 }));
    const link = {
      ...pullRequestLink(42),
      source: "agent" as const,
      snapshot: {
        state: "merged" as const,
        title: "Branch change",
        headBranch: "feature",
        baseBranch: "main",
        isDraft: false,
        updatedAt: mergedAt,
        syncedAt: mergedAt,
        mergedAt,
      },
    };
    const dependencies = Layer.mergeAll(
      PendingSettleScripts.layer,
      pullRequestServiceTestLayer(),
      gitManagerTestLayer({
        branchPullRequest: () =>
          Deferred.succeed(stale ? staleLookup : mergedLookup, undefined).pipe(
            Effect.as({
              number: link.number,
              url: link.url,
              repositoryKey: `${link.host}/${link.repository}`,
              title: link.snapshot.title,
              headRef: "feature",
              baseRef: "main",
              updatedAt: mergedAt,
              ...(stale
                ? {
                    state: "closed" as const,
                    closedAt: DateTime.formatIso(DateTime.subtract(now, { hours: 3 })),
                  }
                : { state: "merged" as const, mergedAt }),
            }),
          ),
      }),
    ).pipe(
      Layer.provideMerge(
        makeMcpTestBaseLayer({
          settings: {
            sidebarAutoSettleOnMerge: false,
            sidebarAutoSettleAfterDays: 30,
            sidebarAutoSettleKeepPullRequests: true,
          },
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      yield* projects.create({
        projectId: ProjectId.make("project:settlement"),
        commandId: CommandId.make("settlement:project"),
        title: "Fork",
        workspaceRoot: yield* fs.makeTempDirectoryScoped(),
      });
      const unlinked = yield* createThread("unlinked");
      const owner = yield* createThread("owner", { pullRequests: [link] });
      const held = yield* createThread("held", { pullRequests: [link] });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const canceled = { ...link, number: 43, url: pullRequestLink(43).url };
      const choose = (settleThread: boolean | null, pullRequests: ReadonlyArray<typeof link>) =>
        orchestrator.dispatch({
          type: "thread.pull-request.merge-settlement",
          commandId: CommandId.make(`merge-choice-${settleThread}-${pullRequests.length}`),
          threadId: held,
          pullRequests,
          settleThread,
        });
      yield* choose(null, [link]);
      yield* choose(false, [link]);
      yield* choose(true, [canceled]);
      yield* choose(null, [link, canceled]);
      assert.deepEqual(Object.values((yield* store.getThread(held)).settleOnMerge ?? {}), [false]);
      const missingTime = yield* createThread("missing-time", {
        pullRequests: [{ ...link, snapshot: { ...link.snapshot, mergedAt: null } }],
      });
      const late = yield* createThread("late", {
        pullRequests: [{ ...link, linkedAt: DateTime.formatIso(now) }],
      });
      const other = yield* createThread("other", {
        pullRequests: [
          {
            ...link,
            repository: "other/repository",
            url: "https://github.com/other/repository/pull/42",
          },
        ],
      });
      const unfinished = yield* createThread("unfinished", {
        pullRequests: [link, pullRequestLink(43)],
      });
      const stack = yield* createThread("stack", {
        settledOverride: "active",
        snoozedAt: DateTime.subtract(now, { hours: 1 }),
        snoozedUntil: DateTime.add(now, { hours: 1 }),
        pullRequests: [
          link,
          {
            ...pullRequestLink(43),
            source: "stack",
            snapshot: {
              ...link.snapshot,
              headBranch: "next",
              baseBranch: "feature",
              mergedAt: DateTime.formatIso(now),
            },
          },
        ],
      });
      const service = yield* ThreadSettlementService.make;
      yield* service.start();
      yield* Deferred.await(staleLookup);
      yield* service.drain;
      // A cached close before a reopen and merge must not bypass the merge setting.
      assert.isNull((yield* store.getThread(owner)).settledAt);

      stale = false;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ sidebarAutoSettleOnMerge: true });
      yield* Deferred.await(mergedLookup);
      yield* service.drain;
      const ids = [unlinked, owner, held, missingTime, late, other, unfinished, stack];
      const settled = yield* Effect.filter(ids, (id) =>
        store.getThread(id).pipe(Effect.map((thread) => thread.settledAt !== null)),
      );
      assert.deepEqual(settled, [owner, missingTime, stack]);
    }).pipe(Effect.provide(dependencies));
  }),
);

it.live("live settlement query keeps signal waits and clears them when their source ends", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const snoozedUntil = DateTime.makeUnsafe(INDEFINITE_SNOOZE_UNTIL);
    const sleeping = { snoozedAt: old, snoozedUntil };
    const job = yield* createThread("stopped-job", {
      ...sleeping,
      snoozeReason: "signal:job",
      settledOverride: "settled",
      settledAt: old,
    });
    yield* createRun(job);
    const failedJob = yield* createThread("receipt-failure", {
      ...sleeping,
      snoozeReason: "signal:job",
    });
    yield* createRun(failedJob);
    yield* sql`CREATE TABLE t3_jobs (
      job_id TEXT, thread_id TEXT, label TEXT, state TEXT, wake TEXT,
      ended_at TEXT, receipt_only_on_success INTEGER NOT NULL
    )`;
    yield* sql`INSERT INTO t3_jobs VALUES
      ('stopped-job', ${job}, NULL, 'running', 'pending', NULL, 0),
      ('receipt-failure', ${failedJob}, NULL, 'failed', 'pending', ${DateTime.formatIso(now)}, 1)`;

    const background = yield* createThread("background-wake", {
      ...sleeping,
      snoozeReason: "signal:background-wake",
    });
    const runId = yield* createRun(background, "completed", 1, { completedAt: now });
    const work = {
      id: ProviderThreadId.make("provider-thread:background-wake"),
      appThreadId: background,
      ownerNodeId: null,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId,
      providerSessionId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: old,
      updatedAt: now,
      pendingBackgroundTasks: [{ taskId: "work", kind: "subagent", runId }],
    } as const;
    yield* store.apply({
      id: EventId.make("background-wake:running"),
      type: "provider-thread.updated",
      threadId: background,
      occurredAt: now,
      payload: work,
    });

    const limited = yield* createThread("signal-limit", {
      ...sleeping,
      snoozeReason: "signal:usage-limit-reset",
    });
    const limitedRun = yield* createRun(limited, "failed", 1, { completedAt: now });
    const reset = DateTime.add(now, { minutes: 1 });
    yield* store.apply({
      id: EventId.make("signal-limit:error"),
      type: "turn-item.updated",
      threadId: limited,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("signal-limit:error"),
        type: "error",
        threadId: limited,
        runId: limitedRun,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "failed",
        title: "Usage limit reached",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        failure: {
          class: "usage_limit",
          message: "Plan limit reached.",
          code: null,
          retryable: null,
          resetAt: DateTime.formatIso(reset),
        },
      },
    });
    const paused = yield* createThread("user-resume", {
      ...sleeping,
      snoozeReason: "signal:user-resume",
    });
    const timed = yield* createThread("timed-limit", {
      snoozedAt: now,
      snoozedUntil: reset,
      snoozeReason: "quota reset",
    });
    const quiet = yield* createThread("quiet-settled", {
      settledOverride: "settled",
      settledAt: old,
    });
    assert.isEmpty(yield* store.getSettlementCandidates(quiet));
    assert.include(
      (yield* store.getSettlementCandidates()).map((candidate) => candidate.id),
      job,
    );
    const service = yield* ThreadSettlementService.make;
    const clock = yield* Clock.Clock;
    let sweepTime = DateTime.toEpochMillis(now);
    const sweep = (id?: ThreadId) =>
      service.sweep(id).pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: () => sweepTime,
          currentTimeMillis: Effect.sync(() => sweepTime),
          currentTimeNanosUnsafe: () => BigInt(sweepTime) * 1_000_000n,
          currentTimeNanos: Effect.sync(() => BigInt(sweepTime) * 1_000_000n),
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          sleep: (duration) => clock.sleep(duration),
        }),
      );
    yield* sweep();

    for (const id of [job, failedJob, background, limited, paused, timed]) {
      assert.isNotNull((yield* store.getThread(id)).snoozedUntil, id);
    }

    yield* sql`UPDATE t3_jobs SET state = 'stopped', wake = 'none', ended_at = ${DateTime.formatIso(now)}
      WHERE thread_id = ${job}`;
    yield* store.apply({
      id: EventId.make("background-wake:ended"),
      type: "provider-thread.updated",
      threadId: background,
      occurredAt: now,
      payload: { ...work, pendingBackgroundTasks: [] },
    });
    yield* sweep(job);
    yield* sweep(background);
    assert.isNull((yield* store.getThread(job)).snoozedUntil);
    assert.equal((yield* store.getThread(job)).settledOverride, "settled");
    assert.isNull((yield* store.getThread(background)).snoozedUntil);

    sweepTime = DateTime.toEpochMillis(DateTime.add(now, { minutes: 6 }));
    for (const id of [limited, timed, failedJob, paused]) yield* sweep(id);
    assert.isNull((yield* store.getThread(limited)).snoozedUntil);
    assert.isNull((yield* store.getThread(timed)).snoozedUntil);
    assert.isNotNull((yield* store.getThread(failedJob)).snoozedUntil);
    assert.isNotNull((yield* store.getThread(paused)).snoozedUntil);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        NodeServices.layer,
        ProjectStore.layer,
        PendingSettleScripts.layer,
        pullRequestServiceTestLayer(),
        gitManagerTestLayer(),
        ServerSettings.layerTest({
          autoSnoozeWaitingThreads: false,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
        }),
        Layer.succeed(
          RepositoryIdentityResolver.RepositoryIdentityResolver,
          {} as RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
        ),
        Layer.succeed(
          TerminalManager.TerminalManager,
          {} as TerminalManager.TerminalManager["Service"],
        ),
        Layer.succeed(
          ProjectSetupScriptRunner.ProjectSetupScriptRunner,
          {} as ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"],
        ),
        Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            const dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"] = (command) =>
              Effect.gen(function* () {
                assert.equal(command.type, "thread.unsnooze");
                if (command.type !== "thread.unsnooze") return yield* Effect.die(command);
                const thread = yield* store.getThread(command.threadId).pipe(Effect.orDie);
                yield* store
                  .apply({
                    id: EventId.make(command.commandId),
                    type: "thread.unsnoozed",
                    threadId: thread.id,
                    occurredAt: now,
                    payload: {
                      ...thread,
                      snoozedUntil: null,
                      snoozedAt: null,
                      snoozeReason: null,
                    },
                  })
                  .pipe(Effect.orDie);
                return { sequence: 0, storedEvents: [] };
              });
            return { dispatch } as Orchestrator.OrchestratorV2["Service"];
          }),
        ),
      ).pipe(Layer.provideMerge(layerSql)),
    ),
  ),
);

it.effect("sql: lists only active threads with pull request links, oldest first", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread("no-links");
    yield* createThread("empty-links", { pullRequests: [] });
    const archived = yield* createThread("archived-link", {
      archivedAt: old,
      pullRequests: [pullRequestLink(1)],
    });
    const settled = yield* createThread("settled-link", {
      settledOverride: "settled",
      settledAt: old,
      updatedAt: DateTime.subtract(now, { days: 12 }),
      pullRequests: [pullRequestLink(2)],
    });
    const open = yield* createThread("open-link", {
      pullRequests: [pullRequestLink(3), pullRequestLink(4)],
    });

    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query);
        };
        return span;
      },
    });
    const threads = yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer));
    const withArchived = yield* store
      .getThreadsWithPullRequests(undefined, { includeArchived: true })
      .pipe(Effect.withTracer(tracer));
    const sweepQueries = statements.filter((statement) =>
      statement.includes("FROM orchestration_v2_projection_threads"),
    );
    assert.lengthOf(sweepQueries, 2);
    const sql = yield* SqlClient.SqlClient;
    // Both sweeps walk the pull request index in order instead of scanning and sorting every thread.
    for (const sweepQuery of sweepQueries) {
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${sweepQuery}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(plan, "orchestration_v2_projection_threads_pull_requests_idx");
      assert.notInclude(plan, "TEMP B-TREE");
    }
    assert.deepEqual(
      threads.map((thread) => [thread.id, thread.settledOverride, thread.pullRequests?.length]),
      [
        [settled, "settled", 1],
        [open, null, 2],
      ],
    );
    assert.deepEqual(
      (yield* store.getThreadsWithPullRequests(open)).map((thread) => thread.id),
      [open],
    );
    assert.deepEqual(
      withArchived.map((thread) => thread.id),
      [settled, archived, open],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: pull request sweeps decode only threads written since the last read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const unchanged = yield* createThread("sweep-unchanged", {
      pullRequests: [pullRequestLink(1)],
    });
    const changed = yield* createThread("sweep-changed", { pullRequests: [pullRequestLink(2)] });
    const archived = yield* createThread("sweep-archived", {
      archivedAt: old,
      pullRequests: [pullRequestLink(3)],
    });
    const byId = (threads: ReadonlyArray<ProjectionStore.ProjectionThreadPullRequests>) =>
      new Map(threads.map((thread) => [thread.id, thread]));

    const first = byId(yield* store.getThreadsWithPullRequests());
    const withArchived = byId(
      yield* store.getThreadsWithPullRequests(undefined, { includeArchived: true }),
    );
    // The other variant reuses rows it shares with the active read.
    assert.strictEqual(withArchived.get(unchanged), first.get(unchanged));
    assert.isDefined(withArchived.get(archived));

    yield* createThread("sweep-changed", {
      pullRequests: [pullRequestLink(2), pullRequestLink(4)],
    });
    const sweepSpans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "ProjectionStore.getThreadsWithPullRequests") sweepSpans.push(span);
        return span;
      },
    });
    const second = byId(yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer)));
    assert.deepEqual(
      [
        "orchestration_v2.projection_row_count",
        "orchestration_v2.decode_cache_hit_count",
        "orchestration_v2.decode_cache_miss_count",
      ].map((key) => sweepSpans[0]?.attributes.get(key)),
      [2, 1, 1],
    );
    assert.strictEqual(second.get(unchanged), first.get(unchanged));
    assert.notStrictEqual(second.get(changed), first.get(changed));
    assert.deepEqual(
      second.get(changed)?.pullRequests?.map((link) => link.number),
      [2, 4],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a subagent thread becomes a candidate once its parent is done", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("subagent-parent");
    const child = yield* createThread("subagent-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    assert.deepEqual(yield* ids(), [parent]);

    const parentThread = yield* store.getThread(parent);
    for (const [type, overrides] of [
      ["thread.settled", { settledOverride: "settled", settledAt: now }],
      ["thread.archived", { archivedAt: now }],
      ["thread.deleted", { deletedAt: now }],
    ] satisfies ReadonlyArray<
      readonly [
        "thread.settled" | "thread.archived" | "thread.deleted",
        Partial<OrchestrationV2AppThread>,
      ]
    >) {
      yield* store.apply({
        id: EventId.make(`event:settlement:subagent-parent:${type}`),
        type,
        threadId: parent,
        occurredAt: now,
        payload: { ...parentThread, ...overrides, updatedAt: now },
      });
      assert.deepEqual(yield* ids(), [child]);
    }
    const orphan = yield* createThread("orphan", {
      lineage: {
        parentThreadId: ThreadId.make("missing-parent"),
        relationshipToParent: "subagent",
        rootThreadId: parent,
      },
    });
    assert.deepEqual(new Set(yield* ids()), new Set([child, orphan]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a finished subagent waits for its active parent to hold the result", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("result-parent");
    const child = yield* createThread("result-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    assert.deepEqual(yield* ids(), [parent]);

    const taskId = NodeId.make("node:result-task");
    for (const state of ["pending", "delivered"] as const) {
      yield* store.apply({
        id: EventId.make(`event:settlement:result-task:${state}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: taskId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: parent,
          runId: null,
          parentNodeId: NodeId.make("node:result-parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Reply PONG",
          title: null,
          model: null,
          completionDelivery: { state, observedByRunId: null },
          status: "completed",
          result: "PONG",
          startedAt: old,
          completedAt: old,
          updatedAt: now,
        },
      });
      if (state === "pending") {
        yield* createRun(child, "completed");
        assert.deepEqual(yield* ids(), [parent]);
      }
    }
    assert.deepEqual(new Set(yield* ids()), new Set([parent, child]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a native subagent that went idle after reporting back can settle", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("native-idle-parent");
    const child = yield* createThread("native-idle-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    const taskId = NodeId.make("node:native-idle-task");
    for (const completedAt of [null, old]) {
      yield* store.apply({
        id: EventId.make(`event:settlement:native-idle-task:${completedAt === null}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: taskId,
        driver: ProviderDriverKind.make("antigravity"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: parent,
          runId: null,
          parentNodeId: NodeId.make("node:native-idle-parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("antigravity"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Research the bug",
          title: null,
          model: null,
          status: "idle",
          result: "Found it.",
          startedAt: old,
          completedAt,
          updatedAt: now,
        },
      });
      if (completedAt === null) assert.deepEqual(yield* ids(), [parent]);
    }
    assert.deepEqual(new Set(yield* ids()), new Set([parent, child]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: settlement candidate sweep walks active shell index without temp sort", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread("archived-thread", { archivedAt: old });
    yield* createThread("settled-thread", { settledOverride: "settled", settledAt: old });
    yield* createThread("pinned-thread", { pinnedAt: old });
    const older = yield* createThread("eligible-older", { updatedAt: old });
    const newer = yield* createThread("eligible-newer", { updatedAt: now });

    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query);
        };
        return span;
      },
    });
    const sweep = yield* store.getSettlementCandidates().pipe(Effect.withTracer(tracer));
    const single = yield* store.getSettlementCandidates(newer).pipe(Effect.withTracer(tracer));

    const candidateQueries = statements.filter((statement) =>
      statement.includes("FROM orchestration_v2_projection_threads t"),
    );
    assert.lengthOf(candidateQueries, 2);

    const sql = yield* SqlClient.SqlClient;
    const sweepPlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${candidateQueries[0]!}`,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(sweepPlan, "orchestration_v2_projection_threads_active_shell_idx");
    assert.notInclude(sweepPlan, "TEMP B-TREE", sweepPlan);

    const singlePlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${candidateQueries[1]!}`,
      [newer],
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(singlePlan, "SEARCH t USING INDEX");
    assert.notInclude(singlePlan, "TEMP B-TREE", singlePlan);

    assert.deepEqual(
      sweep.map((thread) => thread.id),
      [older, newer],
    );
    assert.deepEqual(
      single.map((thread) => thread.id),
      [newer],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: excludes threads with held user queues from auto-settlement candidates", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const heldUserThread = yield* createThread("held-user-queue");
    yield* createRun(heldUserThread, "completed", 1);
    const heldUserRunId = yield* createRun(heldUserThread, "queued", 2, {
      queueHeld: true,
      queueHoldReason: "restart",
      queueHeldAt: old,
    });
    yield* store.apply({
      id: EventId.make(`event:msg:${heldUserRunId}`),
      type: "message.updated",
      threadId: heldUserThread,
      occurredAt: old,
      payload: {
        id: MessageId.make(`message:${heldUserRunId}`),
        threadId: heldUserThread,
        runId: heldUserRunId,
        nodeId: null,
        role: "user",
        text: "Held after restart",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        streaming: false,
        createdAt: old,
        updatedAt: old,
      },
    });

    const queuedThread = yield* createThread("ordinary-queue");
    yield* createRun(queuedThread, "queued", 1);
    yield* createRun(queuedThread, "completed", 2);
    const heldNotificationThread = yield* createThread("held-notification-queue");
    yield* createRun(heldNotificationThread, "completed", 1);
    const heldNotifRunId = yield* createRun(heldNotificationThread, "queued", 2, {
      queueHeld: true,
      queueHoldReason: "restart",
      queueHeldAt: old,
    });
    yield* store.apply({
      id: EventId.make(`event:msg:${heldNotifRunId}`),
      type: "message.updated",
      threadId: heldNotificationThread,
      occurredAt: old,
      payload: {
        id: MessageId.make(`message:${heldNotifRunId}`),
        threadId: heldNotificationThread,
        runId: heldNotifRunId,
        nodeId: null,
        role: "user",
        text: "Automatic notification",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Update",
        },
        streaming: false,
        createdAt: old,
        updatedAt: old,
      },
    });

    const candidates = yield* store.getSettlementCandidates();
    for (const id of [queuedThread, heldNotificationThread]) {
      assert.isTrue(candidates.find((row) => row.id === id)?.hasQueuedRun);
      assert.isTrue((yield* store.getSettlementCandidates(id))[0]?.hasQueuedRun);
    }
    const candidateIds = candidates.map((row) => row.id);
    assert.notInclude(
      candidateIds,
      heldUserThread,
      "thread with held user queue must not auto-settle",
    );
    assert.include(
      candidateIds,
      heldNotificationThread,
      "thread with only held automatic notification may still auto-settle",
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: candidates classify human participation and preserve snooze reason", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const message = Effect.fn(function* (
      threadId: ThreadId,
      id: string,
      overrides: {
        readonly createdBy: "user" | "agent" | "system";
        readonly creationSource: "web" | "mcp" | "server";
        readonly scheduledTaskId?: ScheduledTaskId;
        readonly imageRunId?: RunId;
      },
    ) {
      yield* store.apply({
        id: EventId.make(`event:candidate-message:${id}`),
        type: "message.updated",
        threadId,
        occurredAt: old,
        payload: {
          createdBy: overrides.createdBy,
          creationSource: overrides.creationSource,
          id: MessageId.make(id),
          threadId,
          runId: overrides.imageRunId ?? null,
          nodeId: null,
          role: overrides.imageRunId === undefined ? "user" : "assistant",
          text: "prompt",
          attachments:
            overrides.imageRunId === undefined
              ? []
              : [
                  {
                    type: "image",
                    id: "result",
                    name: "result.png",
                    mimeType: "image/png",
                    sizeBytes: 120,
                  },
                ],
          streaming: false,
          createdAt: old,
          updatedAt: old,
          ...(overrides.scheduledTaskId === undefined
            ? {}
            : { scheduledTaskId: overrides.scheduledTaskId }),
        },
      });
    });
    const runtimeRequest = Effect.fn(function* (
      threadId: ThreadId,
      id: string,
      status: "pending" | "resolved",
    ) {
      yield* store.apply({
        id: EventId.make(`event:candidate-request:${id}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make(id),
          nodeId: NodeId.make(`node:${id}`),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status,
          responseCapability: { type: "not_resumable", reason: "Process stopped" },
          createdAt: old,
          resolvedAt: status === "resolved" ? now : null,
        },
      });
    });

    // A human-created snoozed thread keeps its reason and history origin everywhere.
    const human = yield* createThread("human-snoozed", {
      historyOrigin: "native",
      snoozedUntil: DateTime.add(now, { days: 1 }),
      snoozedAt: now,
      snoozeReason: "waiting on CI",
    });
    yield* createRun(human);

    // Agent-created threads stay agent-only unless a human actually participated. An agent
    // MCP prompt and a scheduled user-role message are not human participation.
    const agentMcp = yield* createThread("agent-mcp-only", { createdBy: "agent" });
    yield* createRun(agentMcp);
    yield* message(agentMcp, `message:${agentMcp}`, { createdBy: "agent", creationSource: "mcp" });

    const probe = yield* createThread("server-probe", {
      createdBy: "system",
      creationSource: "server",
    });
    const probeRun = yield* createRun(probe);
    yield* message(probe, `message:${probeRun}`, {
      createdBy: "system",
      creationSource: "server",
    });

    const agentReport = yield* createThread("agent-report", { createdBy: "agent" });
    yield* message(agentReport, `message:${agentReport}`, {
      createdBy: "agent",
      creationSource: "mcp",
      imageRunId: yield* createRun(agentReport),
    });
    const agentScheduled = yield* createThread("agent-scheduled-only", { createdBy: "agent" });
    const scheduledRun = yield* createRun(agentScheduled);
    yield* message(agentScheduled, `message:${scheduledRun}`, {
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: ScheduledTaskId.make("task:candidate"),
    });

    const agentUserMessage = yield* createThread("agent-user-message", { createdBy: "agent" });
    const humanRun = yield* createRun(agentUserMessage);
    yield* message(agentUserMessage, `message:${humanRun}`, {
      createdBy: "user",
      creationSource: "web",
    });

    const agentResolved = yield* createThread("agent-resolved-input", { createdBy: "agent" });
    yield* createRun(agentResolved);
    yield* runtimeRequest(agentResolved, `request:${agentResolved}`, "resolved");

    // A waiting run behind a pending decide card stays a candidate for legacy repair.
    const waiting = yield* createThread("agent-waiting-decision", { createdBy: "agent" });
    yield* createRun(waiting, "waiting");
    yield* runtimeRequest(waiting, `request:${waiting}`, "pending");

    const candidates = yield* store.getSettlementCandidates();
    const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
    assert.equal(byId.get(human)?.hasHumanParticipation, true);
    const probeCandidate = byId.get(probe)!;
    assert.isFalse(probeCandidate.humanPrompt);
    assert.isFalse(probeCandidate.hasHumanParticipation);
    assert.equal(
      decideThreadAttention({
        runId: probeRun,
        human: probeCandidate.humanPrompt,
        text: "T3 PROBE OK",
        hasOutput: false,
      }).kind,
      "unclassified",
    );
    assert.equal(byId.get(agentMcp)?.hasHumanParticipation, false);
    assert.equal(byId.get(agentScheduled)?.hasHumanParticipation, false);
    assert.equal(byId.get(agentScheduled)?.humanPrompt, false);
    assert.equal(byId.get(agentScheduled)?.hasReviewOutput, false);
    assert.equal(byId.get(agentUserMessage)?.humanPrompt, true);
    assert.equal(byId.get(agentMcp)?.humanPrompt, false);
    assert.equal(byId.get(agentReport)?.hasReviewOutput, true);
    assert.equal(byId.get(agentMcp)?.hasReviewOutput, false);
    assert.equal(byId.get(agentUserMessage)?.hasHumanParticipation, true);
    assert.equal(byId.get(agentResolved)?.hasHumanParticipation, true);
    assert.include(
      candidates.map((candidate) => candidate.id),
      waiting,
    );
    assert.equal(byId.get(waiting)?.pendingRuntimeRequest?.kind, "user_input");

    const humanCandidate = byId.get(human)!;
    assert.equal(humanCandidate.snoozeReason, "waiting on CI");
    assert.equal(humanCandidate.historyOrigin, "native");
    assert.isFalse("lastErrorClass" in humanCandidate);
    assert.isFalse("usageLimitResetAt" in humanCandidate);
    assert.isFalse("snoozeReason" in byId.get(agentMcp)!);

    const shell = yield* store.getShellSnapshot({ location: "active" });
    assert.equal(
      shell.threads.find((thread) => thread.id === human)?.snoozeReason,
      "waiting on CI",
    );
    const memory = ProjectionStore.threadShellFromProjection(
      yield* store.getThreadProjection(human),
    );
    assert.equal(memory.snoozeReason, "waiting on CI");
    assert.isFalse("snoozeReason" in shell.threads.find((thread) => thread.id === agentMcp)!);
  }).pipe(Effect.provide(layerSql)),
);

// state:agent.session=completed,cancelled
it.effect.each([
  { name: "outlived callback", callbackIsLater: false, moved: false },
  { name: "deliberate move on displayed run", callbackIsLater: false, moved: true },
  { name: "cancellation after result", callbackIsLater: true, moved: false },
])("classifies the displayed result with $name", ({ name, callbackIsLater, moved }) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* createThread(name);
    const earlierRunId = yield* createRun(threadId, "completed", 1);
    const previousRunId = yield* createRun(threadId, "completed", 2);
    const finishedAt = DateTime.add(old, { seconds: 2 });
    const resultRunId = yield* createRun(threadId, "completed", 3, {
      completedAt: finishedAt,
      output: { value: { report: "fixture.md" }, submittedAt: DateTime.formatIso(finishedAt) },
    });
    const cancelledRunId = yield* createRun(threadId, "cancelled", 4, {
      requestedAt: DateTime.add(old, { seconds: 1 }),
      startedAt: null,
      completedAt: DateTime.add(old, { seconds: callbackIsLater ? 3 : 1 }),
    });
    yield* store.apply({
      id: EventId.make(`event:reply:${resultRunId}`),
      type: "turn-item.updated",
      threadId,
      runId: resultRunId,
      occurredAt: finishedAt,
      payload: {
        id: TurnItemId.make(`item:reply:${resultRunId}`),
        type: "assistant_message",
        threadId,
        runId: resultRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 300,
        status: "completed",
        title: null,
        startedAt: old,
        completedAt: finishedAt,
        updatedAt: finishedAt,
        messageId: MessageId.make(`reply:${resultRunId}`),
        text: "The audit report is complete and ready for review.",
        streaming: false,
      },
    });
    yield* store.apply({
      id: EventId.make(`event:declare:${threadId}`),
      type: "thread.metadata-updated",
      threadId,
      occurredAt: finishedAt,
      payload: {
        ...(yield* store.getThread(threadId)),
        attention: moved
          ? { runId: resultRunId, sourceRunId: resultRunId, kind: "maybe" }
          : { runId: previousRunId, sourceRunId: previousRunId, kind: "routine" },
        attentionDeclaration: { runId: resultRunId, vote: "result" },
        attentionFeedback: {
          move: { runId: moved ? resultRunId : earlierRunId, from: "result", to: "maybe" },
          pattern: "unrelated-report",
        },
      },
    });

    const displayedRunId = callbackIsLater ? cancelledRunId : resultRunId;
    const shell = yield* store.getThreadShell(threadId);
    assert.equal(shell?.latestRunId, displayedRunId);
    const [candidate] = yield* store.getSettlementCandidates(threadId);
    assert.isDefined(candidate);
    assert.equal(candidate?.latestRunId, displayedRunId);
    assert.equal(candidate?.status, callbackIsLater ? "cancelled" : "completed");
    assert.equal(candidate?.hasQueuedRun, false);
    if (!candidate || callbackIsLater) return;
    assert.isTrue(candidate.hasReviewOutput);
    const attention = decideThreadAttention({
      runId: displayedRunId,
      human: candidate.humanPrompt ?? false,
      text: candidate.latestAssistantTextTail ?? "",
      hasOutput: candidate.hasReviewOutput === true,
      declaration: candidate.attentionDeclaration,
      previous: candidate.attention,
      feedback: candidate.attentionFeedback,
    });
    assert.equal(attention.kind, moved ? "maybe" : "result");
    assert.equal(attention.sourceRunId, resultRunId);
  }).pipe(Effect.provide(layerSql)),
);

it.effect.each([
  { name: "machine repeat count", previousRun: 171, failedRun: 172, kind: "result" },
  { name: "machine repeat reminder", previousRun: 36, failedRun: 37, kind: "input" },
] as const)(
  "keeps earlier $kind attention when a $name receives a terminal stream failure",
  ({ name, previousRun, failedRun, kind }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createThread(name);
      const completedRunId = yield* createRun(threadId, "completed", previousRun);
      const attention = {
        runId: completedRunId,
        sourceRunId: completedRunId,
        kind,
        summary: "Previous run needs review",
      };
      yield* store.apply({
        id: EventId.make(`event:attention:${threadId}`),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: old,
        payload: { ...(yield* store.getThread(threadId)), attention },
      });
      const runId = yield* createRun(threadId, "failed", failedRun);
      const messageId = MessageId.make(`message:${runId}`);
      yield* store.apply({
        id: EventId.make(`event:${messageId}`),
        type: "message.updated",
        threadId,
        occurredAt: old,
        payload: {
          id: messageId,
          threadId,
          runId,
          nodeId: null,
          role: "user",
          text: "Repeat finding from the scheduled monitor.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: old,
          updatedAt: old,
        },
      });

      const failure = {
        class: "unknown",
        message: "The provider event stream closed unexpectedly.",
        code: null,
        retryable: null,
      } as const;
      yield* store.apply({
        id: EventId.make(`event:failure:${runId}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: old,
        payload: {
          id: TurnItemId.make(`item:failure:${runId}`),
          type: "error",
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: failedRun * 100,
          status: "failed",
          title: null,
          startedAt: old,
          completedAt: old,
          updatedAt: old,
          failure,
        },
      });

      const shell = yield* store.getThreadShell(threadId);
      assert.equal(shell?.status, "failed");
      assert.equal(shell?.lastErrorClass, "unknown");
      assert.deepEqual(shell?.attention, attention);
      assert.deepEqual(shell?.unansweredMessageIds ?? [], []);
      assert.isNull(shell?.pendingRuntimeRequest);
      const [candidate] = yield* store.getSettlementCandidates(threadId);
      assert.equal(candidate?.latestRunId, runId);
      assert.equal(candidate?.humanPrompt, false);
    }).pipe(Effect.provide(layerSql)),
);

it.effect("keeps a human result visible through an automated failure without reannouncing it", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const variants = [
      { name: "automated-failure", sourceAuthor: "user", failedAuthor: "agent", carries: true },
      { name: "human-failure", sourceAuthor: "user", failedAuthor: "user", carries: false },
      { name: "maintenance-failure", sourceAuthor: "agent", failedAuthor: "agent", carries: false },
    ] as const;
    for (const { name, sourceAuthor, failedAuthor, carries } of variants) {
      const source = RunId.make(`run:thread:settlement:${name}:1`);
      const attention = {
        kind: "result" as const,
        runId: source,
        sourceRunId: source,
        sourceCompletedAtMs: DateTime.toEpochMillis(old),
        summary: "The requested verification is ready.",
      };
      const threadId = yield* createThread(name, { attention });
      yield* createRun(threadId);
      const failed = yield* createRun(threadId, "failed", 2, { startedAt: null });
      const prompts = [
        { runId: source, createdBy: sourceAuthor },
        { runId: failed, createdBy: failedAuthor },
      ] as const;
      for (const { runId, createdBy } of prompts) {
        yield* store.apply({
          id: EventId.make(`event:message:${runId}`),
          type: "message.updated",
          threadId,
          occurredAt: old,
          payload: {
            id: MessageId.make(`message:${runId}`),
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "Check the verification.",
            attachments: [],
            streaming: false,
            createdBy,
            creationSource: createdBy === "user" ? "web" : "mcp",
            createdAt: old,
            updatedAt: old,
          },
        });
      }
      const snapshot = yield* store.getShellSnapshot({ location: "active" });
      const shells = [
        yield* store.getThreadShell(threadId),
        snapshot.threads.find((thread) => thread.id === threadId),
        ProjectionStore.threadShellFromProjection(yield* store.getThreadProjection(threadId)),
      ];
      for (const shell of shells) {
        assert.equal(shell?.status, "failed");
        assert.deepEqual(shell?.attention, { ...attention, runId: carries ? failed : source });
      }
    }
  }).pipe(Effect.provide(layerSql)),
);

it.effect(
  "keeps failed human prompts visible across unrelated turns until answered, repeated or dismissed",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createThread("unanswered");
      const message = Effect.fn(function* (
        runId: RunId,
        text: string,
        seconds: number,
        role: "user" | "assistant" = "user",
        source?: "mobile",
      ) {
        const id = MessageId.make(role === "user" ? `message:${runId}` : `answer:${runId}`);
        const at = DateTime.add(old, { seconds });
        yield* store.apply({
          id: EventId.make(`event:${id}`),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            id,
            threadId,
            runId,
            nodeId: null,
            role,
            text,
            attachments: [],
            streaming: false,
            createdBy: role === "user" ? "user" : "agent",
            creationSource: source ?? (role === "user" ? "web" : "provider"),
            createdAt: at,
            updatedAt: at,
          },
        });
        return id;
      });
      const first = yield* createRun(threadId, "failed", 233);
      const question = yield* message(first, "What is the inbox?", 1, "user", "mobile");
      const request = yield* message(
        yield* createRun(threadId, "failed", 234),
        "Share the tips",
        2,
      );
      const other = yield* createRun(threadId, "completed", 235);
      yield* message(other, "Open the video", 3);
      yield* message(other, "Opened", 4, "assistant");
      const pending = Effect.gen(function* () {
        return (yield* store.getThreadShell(threadId))?.unansweredMessageIds ?? [];
      });
      assert.deepEqual(yield* pending, [question, request]);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.unansweredMessagePreviews, {
        [question]: "What is the inbox?",
        [request]: "Share the tips",
      });
      // state:svc.scale=one,beyond-limit
      const prunedWindow = yield* store.getThreadSnapshotWindow(threadId, {
        rowLimit: 1,
        pruneOffWindowMessages: true,
      });
      const unprunedWindow = yield* store.getThreadSnapshotWindow(threadId, {
        rowLimit: 1,
      });
      for (const windowed of [prunedWindow, unprunedWindow]) {
        assert.isNotNull(windowed);
        const messageIds = windowed.projection.messages.map((row) => row.id);
        assert.isTrue(messageIds.includes(question));
        assert.isTrue(messageIds.includes(request));
        // The bounded wire projection must keep the same prompts: the store window
        // includes them, and Cards bodies resolve from the bounded projection.
        // state:pruneOffWindowMessages=true,false window:pruned,unpruned
        // state:svc.scale=one,largest-real
        for (const pruneOffWindowMessages of [true, false]) {
          const bounded = buildBoundedThreadProjection({
            snapshotSequence: windowed.snapshotSequence,
            projection: windowed.projection,
            pruneOffWindowMessages,
          });
          const boundedIds = bounded.projection.messages.map((row) => row.id);
          assert.isTrue(
            boundedIds.includes(question),
            "bounded projection keeps the first unanswered prompt",
          );
          assert.isTrue(
            boundedIds.includes(request),
            "bounded projection keeps the second unanswered prompt",
          );
        }
      }
      const candidate = (yield* store.getSettlementCandidates()).find((row) => row.id === threadId);
      assert.isDefined(candidate);
      assert.deepEqual(candidate.unansweredMessageIds, [question, request]);
      assert.isFalse(
        ThreadSettlementService.isAutoSettlementCandidate(candidate, DateTime.toEpochMillis(now)),
      );
      yield* message(first, "The sidebar", 5, "assistant");
      assert.deepEqual(yield* pending, [request]);
      yield* message(yield* createRun(threadId, "completed", 236), "Share the tips", 6);
      yield* message(yield* createRun(threadId, "cancelled", 237), "Withdrawn", 7);
      assert.deepEqual(yield* pending, []);
      // Re-sending the same request in different case is still a replacement.
      const shouted = yield* message(
        yield* createRun(threadId, "failed", 239),
        "fix",
        8,
        "user",
        "mobile",
      );
      assert.deepEqual(yield* pending, [shouted]);
      yield* message(yield* createRun(threadId, "completed", 240), "FIX", 9);
      assert.deepEqual(yield* pending, []);
      const last = yield* message(yield* createRun(threadId, "failed", 238), "One more", 10);
      assert.deepEqual(yield* pending, [last]);
      yield* store.apply({
        id: EventId.make("event:dismiss"),
        type: "thread.settled",
        threadId,
        occurredAt: now,
        payload: {
          ...(yield* store.getThread(threadId)),
          settledOverride: "settled",
          settledAt: now,
          dismissedFailuresThrough: DateTime.formatIso(now),
        },
      });
      assert.deepEqual(yield* pending, []);
    }).pipe(Effect.provide(layerSql)),
);
