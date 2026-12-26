import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ErrorReporting from "../observability/ErrorReporting.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as NetworkProbe from "./NetworkProbe.ts";
import {
  afterClaimedResume,
  afterFailedAttempt,
  initialNetworkResumeState,
  NETWORK_RESUME_ANNOUNCE_ABOVE,
  NETWORK_RESUME_WINDOW_MS,
  networkResumeBlock,
  networkResumeStartsAllowed,
  type NetworkResumeState,
} from "./NetworkResumePolicy.ts";
import {
  type NetworkFailedThread,
  NetworkRecoveryStore,
  type NetworkResumeRow,
} from "./NetworkRecoveryStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CHECK_BEFORE_REPEAT_PROMPT } from "./RestartBackgroundNote.ts";
import { restartStopRequested } from "./RestartContinuation.ts";
import * as RunStopNotice from "./RunStopNotice.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { CommandId, MessageId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";

const networkResumeCommand = (threadId: ThreadId, runId: RunId, attempt: number) => {
  const identity = `${threadId}:${runId}:${attempt}`;
  return {
    // A plain follow-up turn, not a native resume: it works for every provider, including those
    // that cannot resume a failed turn without a new message.
    type: "message.dispatch" as const,
    commandId: CommandId.make(`network-resume:${identity}`),
    messageId: MessageId.make(`network-resume:${identity}`),
    threadId,
    text: CHECK_BEFORE_REPEAT_PROMPT,
    attachments: [],
    dispatchMode: { type: "start_immediately" as const },
    createdBy: "agent" as const,
    creationSource: "server" as const,
  };
};

// Events that can make a thread a candidate or change what blocks it.
const affectsNetworkRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const store = yield* NetworkRecoveryStore;
  const probe = yield* NetworkProbe.NetworkProbe;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const recordStopNotice = yield* RunStopNotice.make;
  const reporting = Option.getOrElse(
    yield* Effect.serviceOption(ErrorReporting.ErrorReporting),
    () => ErrorReporting.disabled,
  );
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsNetworkRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  let lastStartMs: number | null = null;
  let announced = new Set<string>();

  /** Reported once; the thread stays failed and the user decides. */
  const giveUp = Effect.fn("NetworkRecoveryWorker.giveUp")(function* (
    thread: NetworkFailedThread,
    row: NetworkResumeRow,
    nowMs: number,
  ) {
    yield* store.save({ ...row, gaveUpAtMs: nowMs });
    yield* Effect.logWarning("orchestration-v2.network-resume.gave-up", {
      threadId: thread.threadId,
      runId: thread.runId,
      attempts: row.attempts,
    });
    reporting.report({
      kind: "network-resume-gave-up",
      level: "error",
      message: `Automatic retries stopped after ${row.attempts} failed attempts on thread ${thread.threadId}`,
      fingerprint: ["network-resume-gave-up"],
      tags: {
        threadId: thread.threadId,
        runId: thread.runId,
        attempts: String(row.attempts),
      },
    });
    yield* recordStopNotice({
      threadId: ThreadId.make(thread.threadId),
      runId: thread.runId as RunId,
      signal: "network-resume-gave-up",
      title: "Automatic retries stopped",
      message: `T3 tried ${row.attempts} times to resume this turn after a network failure and stopped. The thread stays failed; the user can send a message to continue.`,
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.network-resume.gave-up-notice-failed", {
          threadId: thread.threadId,
          cause,
        }),
      ),
    );
  });

  /** What stops the resume that the projection holds: a newer run, a pending request, a stop. */
  const projectionBlock = Effect.fn("NetworkRecoveryWorker.projectionBlock")(function* (
    failed: NetworkFailedThread,
  ) {
    const threadId = ThreadId.make(failed.threadId);
    const records = yield* projections.getThreadRecords(threadId, ["runs", "runtimeRequests"], {});
    const latest = latestExecutedRun(records.runs);
    const source = records.runs.find((run) => run.id === failed.runId);
    const stopRequested =
      source !== undefined &&
      (yield* restartStopRequested(projections.getThreadRecords, records.thread, source));
    let parentWaits: boolean | undefined;
    if (failed.delegate) {
      const parentThreadId = records.thread.lineage.parentThreadId;
      const taskId =
        source?.delegatedTaskId ??
        (records.thread.forkedFrom?.type === "node" ? records.thread.forkedFrom.nodeId : undefined);
      parentWaits = false;
      if (parentThreadId !== null && taskId !== undefined) {
        const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [taskId],
        });
        const task = parent.subagents.find((candidate) => candidate.id === taskId);
        parentWaits =
          task !== undefined &&
          task.result === null &&
          parent.thread.archivedAt === null &&
          parent.thread.settledOverride !== "settled";
      }
    }
    return {
      archived: records.thread.archivedAt !== null,
      deleted: records.thread.deletedAt != null,
      settled: records.thread.settledOverride === "settled",
      snoozedUntilMs:
        records.thread.snoozedUntil == null
          ? null
          : DateTime.toEpochMillis(records.thread.snoozedUntil),
      pendingRuntimeRequest: records.runtimeRequests.some(
        (request) => request.status === "pending",
      ),
      newerRun: latest !== null && latest.id !== failed.runId,
      stopRequested,
      parentWaits,
    };
  });

  return Effect.fn("NetworkRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const failed = yield* store.failedThreads();
    const rows = new Map((yield* store.rows()).map((row) => [row.threadId, row] as const));
    const failedIds = new Set(failed.map((thread) => thread.threadId));
    // A thread that is no longer failed was resumed, or the user took over. A row that sent a
    // resume stays for an hour so a failure that follows continues its attempt count.
    for (const row of rows.values()) {
      if (failedIds.has(row.threadId)) continue;
      if (row.resumedAtMs === null || nowMs - row.resumedAtMs > 60 * 60_000) {
        yield* store.remove(row.threadId);
        rows.delete(row.threadId);
      }
    }
    let wakeAt = Infinity;
    const wake = (atMs: number) => {
      wakeAt = Math.min(wakeAt, atMs);
    };
    const providers = failed.length > 0 ? yield* providerRegistry.getProviders : [];
    const hostUp = new Map<string, boolean>();
    const hostIsUp = (host: string) =>
      hostUp.has(host)
        ? Effect.succeed(hostUp.get(host) === true)
        : probe.reachable(host).pipe(Effect.tap((up) => Effect.sync(() => hostUp.set(host, up))));
    const ready: Array<{ readonly thread: NetworkFailedThread; readonly row: NetworkResumeRow }> =
      [];

    for (const thread of failed) {
      const stored = rows.get(thread.threadId);
      const state: NetworkResumeState =
        stored?.runId === thread.runId
          ? {
              runId: stored.runId,
              attempts: stored.attempts,
              nextAttemptAtMs: stored.nextAttemptAtMs,
              gaveUp: stored.gaveUpAtMs !== null,
            }
          : initialNetworkResumeState(
              thread.runId,
              thread.failedAtMs,
              stored === undefined
                ? undefined
                : {
                    runId: stored.runId,
                    attempts: stored.attempts,
                    nextAttemptAtMs: stored.nextAttemptAtMs,
                    gaveUp: stored.gaveUpAtMs !== null,
                    resumedAtMs: stored.resumedAtMs,
                  },
              nowMs,
            );
      const row: NetworkResumeRow = {
        threadId: thread.threadId,
        runId: thread.runId,
        attempts: state.attempts,
        nextAttemptAtMs: state.nextAttemptAtMs,
        resumedAtMs: stored?.runId === thread.runId ? stored.resumedAtMs : null,
        gaveUpAtMs: stored?.runId === thread.runId ? stored.gaveUpAtMs : null,
      };
      if (stored?.runId !== thread.runId) yield* store.save(row);
      if (row.gaveUpAtMs !== null) continue;
      if (state.gaveUp) {
        yield* giveUp(thread, row, nowMs);
        continue;
      }
      const early =
        thread.archived || (thread.settled && !thread.delegate)
          ? "closed"
          : thread.snoozedUntilMs !== null && thread.snoozedUntilMs > nowMs
            ? "snoozed"
            : null;
      if (early === "snoozed" && thread.snoozedUntilMs !== null) wake(thread.snoozedUntilMs);
      if (early !== null) continue;
      if (row.nextAttemptAtMs > nowMs) {
        wake(row.nextAttemptAtMs);
        continue;
      }
      const deep = yield* projectionBlock(thread).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.network-resume.read-failed", {
            threadId: thread.threadId,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      if (deep === null) {
        wake(nowMs + NETWORK_RESUME_WINDOW_MS);
        continue;
      }
      const block = networkResumeBlock(deep, nowMs);
      if (block !== null) {
        if (block === "snoozed" && deep.snoozedUntilMs !== null) wake(deep.snoozedUntilMs);
        continue;
      }
      const driver =
        providers.find((provider) => provider.instanceId === thread.providerInstanceId)?.driver ??
        "unknown";
      if (!(yield* hostIsUp(NetworkProbe.probeHostForDriver(driver)))) {
        const next = afterFailedAttempt(state, nowMs);
        const saved: NetworkResumeRow = {
          ...row,
          attempts: next.attempts,
          nextAttemptAtMs: next.nextAttemptAtMs,
        };
        yield* store.save(saved);
        if (next.gaveUp) yield* giveUp(thread, saved, nowMs);
        else {
          wake(next.nextAttemptAtMs);
        }
        continue;
      }
      ready.push({ thread, row });
    }

    if (ready.length > NETWORK_RESUME_ANNOUNCE_ABOVE) {
      const fresh = ready.filter(({ thread }) => !announced.has(`batch:${thread.runId}`));
      if (fresh.length > 0) {
        for (const { thread } of ready) announced.add(`batch:${thread.runId}`);
        yield* Effect.logInfo("orchestration-v2.network-resume.batch", {
          threads: ready.length,
          windowSeconds: NETWORK_RESUME_WINDOW_MS / 1000,
        });
      }
    }

    const allowed = networkResumeStartsAllowed(lastStartMs, nowMs);
    const starting = ready.slice(0, allowed);
    if (starting.length > 0) lastStartMs = nowMs;
    if (ready.length > starting.length) wake((lastStartMs ?? nowMs) + NETWORK_RESUME_WINDOW_MS);
    for (const { thread, row } of starting) {
      const claimed = afterClaimedResume(
        {
          runId: row.runId,
          attempts: row.attempts,
          nextAttemptAtMs: row.nextAttemptAtMs,
          gaveUp: false,
        },
        nowMs,
      );
      const saved: NetworkResumeRow = {
        ...row,
        attempts: claimed.attempts,
        nextAttemptAtMs: claimed.nextAttemptAtMs,
        resumedAtMs: nowMs,
      };
      // Counted before the send, so a crash after it repeats nothing and loses no attempt.
      yield* store.save(saved);
      const sent = yield* threads
        .dispatch(
          networkResumeCommand(
            ThreadId.make(thread.threadId),
            thread.runId as RunId,
            claimed.attempts,
          ),
        )
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.network-resume.dispatch-failed", {
              threadId: thread.threadId,
              attempt: claimed.attempts,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
      if (!sent && claimed.gaveUp) yield* giveUp(thread, saved, nowMs);
      else if (!sent) wake(claimed.nextAttemptAtMs);
    }
    yield* due.record(readVersion, wakeAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("network-recovery", sweep());
  }),
);
