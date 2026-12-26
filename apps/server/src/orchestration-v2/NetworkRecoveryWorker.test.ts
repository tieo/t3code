import { assert, describe, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as EventSink from "./EventSink.ts";
import * as NetworkProbe from "./NetworkProbe.ts";
import * as NetworkRecoveryWorker from "./NetworkRecoveryWorker.ts";
import {
  type NetworkFailedThread,
  NetworkRecoveryStore,
  type NetworkResumeRow,
} from "./NetworkRecoveryStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { CHECK_BEFORE_REPEAT_PROMPT } from "./RestartBackgroundNote.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";

const T0 = Date.parse("2026-12-11T14:26:00.000Z");
const MIN = 60_000;

const run = (id: string, ordinal: number, status: string, completedAtMs: number | null) => ({
  id,
  ordinal,
  status,
  startedAt: DateTime.makeUnsafe(T0 - MIN),
  completedAt: completedAtMs === null ? null : DateTime.makeUnsafe(completedAtMs),
});

const failedThread = (
  n: number,
  extra: Partial<NetworkFailedThread> = {},
): NetworkFailedThread => ({
  threadId: `thread:${n}`,
  runId: `run:${n}`,
  failedAtMs: T0,
  providerInstanceId: "claude-a",
  archived: false,
  settled: false,
  snoozedUntilMs: null,
  delegate: false,
  ...extra,
});

interface StopNotice {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly runId: string;
  readonly message: string;
}

interface Harness {
  readonly commands: Queue.Queue<OrchestrationV2Command>;
  readonly notices: ReadonlyArray<StopNotice>;
  readonly rows: Map<string, NetworkResumeRow>;
  readonly probeCalls: Ref.Ref<number>;
  readonly layer: Layer.Layer<never>;
}

/** `rows` outlives the layer, so a second harness over the same map is a server restart. */
const makeHarness = (input: {
  readonly failed: ReadonlyArray<NetworkFailedThread>;
  readonly up: Ref.Ref<boolean>;
  readonly rows?: Map<string, NetworkResumeRow>;
  readonly threadRecords?: (threadId: string) => Record<string, unknown>;
}): Effect.Effect<Harness> =>
  Effect.gen(function* () {
    const commands = yield* Queue.unbounded<OrchestrationV2Command>();
    const notices: Array<StopNotice> = [];
    const probeCalls = yield* Ref.make(0);
    const rows = input.rows ?? new Map<string, NetworkResumeRow>();
    const records = (threadId: string) => ({
      thread: {
        id: threadId,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        snoozedUntil: null,
        lineage: { parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
      },
      runs: [run(`run:${threadId.slice(7)}`, 1, "failed", T0)],
      runtimeRequests: [],
      turnItems: notices
        .filter((notice) => notice.threadId === threadId)
        .map((notice) => ({ id: notice.id })),
      subagents: [],
      ...input.threadRecords?.(threadId),
    });
    const layer = NetworkRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.succeed(
            NetworkRecoveryStore,
            NetworkRecoveryStore.of({
              failedThreads: () => Effect.succeed(input.failed),
              rows: () => Effect.succeed([...rows.values()]),
              save: (row: NetworkResumeRow) => Effect.sync(() => void rows.set(row.threadId, row)),
              remove: (threadId: string) => Effect.sync(() => void rows.delete(threadId)),
            }),
          ),
          Layer.succeed(NetworkProbe.NetworkProbe, {
            reachable: () =>
              Ref.update(probeCalls, (n) => n + 1).pipe(Effect.andThen(Ref.get(input.up))),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: ((threadId: string) => Effect.succeed(records(threadId))) as never,
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: (batch) =>
              Effect.sync(() => {
                for (const event of batch.events) {
                  if (
                    event.type === "turn-item.updated" &&
                    event.payload.type === "system_notice"
                  ) {
                    notices.push({
                      id: event.payload.id,
                      threadId: event.payload.threadId,
                      runId: event.payload.runId ?? "",
                      message: event.payload.message,
                    });
                  }
                }
              }) as never,
          }),
          Layer.mock(IdAllocator.IdAllocatorV2)({
            derive: {
              runSignalTurnItem: ({ runId, signal }: { runId: string; signal: string }) =>
                TurnItemId.make(`${runId}:${signal}`),
            } as never,
            allocate: { event: () => Effect.succeed("event:notice") } as never,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: ((command: OrchestrationV2Command) =>
              Queue.offer(commands, command).pipe(Effect.as({}))) as never,
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.empty as Stream.Stream<OrchestrationV2DomainEvent>,
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            streamChanges: Stream.never,
            getProviders: Effect.succeed([
              { instanceId: ProviderInstanceId.make("claude-a"), driver: "claudeAgent" },
            ] as never),
          }),
        ),
      ),
    ) as Layer.Layer<never>;
    return { commands, notices, rows, probeCalls, layer };
  });

const resumedThreads = (commands: Queue.Queue<OrchestrationV2Command>) =>
  Queue.clear(commands).pipe(
    Effect.map((all) =>
      all.flatMap((command) =>
        command.type === "message.dispatch" ? [String(command.threadId)] : [],
      ),
    ),
  );

describe("NetworkRecoveryWorker", () => {
  it.effect("resumes with the check-before-repeat prompt once the probe passes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const up = yield* Ref.make(false);
      const harness = yield* makeHarness({ failed: [failedThread(1)], up });
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("65 seconds");
        assert.equal(yield* Queue.size(harness.commands), 0, "probe fails: nothing is sent");
        assert.equal(harness.rows.get("thread:1")?.attempts, 1);
        yield* Ref.set(up, true);
        // The failed probe set the next try 2 minutes out.
        yield* TestClock.adjust("2 minutes");
        const command = yield* Queue.take(harness.commands);
        assert.equal(command.type, "message.dispatch");
        if (command.type !== "message.dispatch") return;
        assert.equal(command.threadId, ThreadId.make("thread:1"));
        assert.equal(command.manualContinuationOfRunId, undefined);
        assert.equal(command.text, CHECK_BEFORE_REPEAT_PROMPT);
        assert.equal(command.dispatchMode.type, "start_immediately");
        assert.equal(harness.rows.get("thread:1")?.attempts, 2);
        assert.isNotNull(harness.rows.get("thread:1")?.resumedAtMs);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("backs off while the probe fails, gives up after 6 attempts and says so once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const up = yield* Ref.make(false);
      const harness = yield* makeHarness({ failed: [failedThread(1)], up });
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("2 hours");
        const row = harness.rows.get("thread:1");
        assert.equal(row?.attempts, 6);
        assert.isNotNull(row?.gaveUpAtMs);
        assert.equal(yield* Queue.size(harness.commands), 0, "no give-up prompt message");
        assert.equal(yield* Ref.get(harness.probeCalls), 6, "six probes, none after giving up");
        assert.equal(harness.notices.length, 1, "only the give-up notice");
        const notice = harness.notices[0];
        assert.equal(notice?.threadId, ThreadId.make("thread:1"));
        assert.equal(notice?.runId, "run:1");
        assert.include(notice?.message ?? "", "tried 6 times");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("never resumes archived, snoozed, newer-run, stopped or settled threads", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const up = yield* Ref.make(true);
      const harness = yield* makeHarness({
        failed: [
          failedThread(1, { archived: true }),
          failedThread(2, { snoozedUntilMs: T0 + 10 * MIN }),
          failedThread(3),
          failedThread(4),
          failedThread(5, { settled: true }),
          failedThread(6),
        ],
        up,
        threadRecords: (threadId) => {
          if (threadId === "thread:3")
            return { runs: [run("run:3", 1, "failed", T0), run("run:new", 2, "running", null)] };
          if (threadId === "thread:4")
            return {
              turnItems: [{ type: "run_interrupt_request", runId: "run:4", status: "completed" }],
            };
          if (threadId === "thread:6") return { runtimeRequests: [{ status: "pending" }] };
          return {};
        },
      });
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("5 minutes");
        assert.deepEqual(yield* resumedThreads(harness.commands), []);
        // The snooze ends at +10 minutes: that thread, and only it, resumes.
        yield* TestClock.adjust("6 minutes");
        assert.deepEqual(yield* resumedThreads(harness.commands), ["thread:2"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("staggers 30 threads two per 10 seconds and announces the count once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const up = yield* Ref.make(true);
      const failed = Array.from({ length: 30 }, (_, index) => failedThread(index + 1));
      const harness = yield* makeHarness({ failed, up });
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("65 seconds");
        assert.equal((yield* resumedThreads(harness.commands)).length, 2);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* resumedThreads(harness.commands)).length, 2);
        assert.equal(yield* Queue.size(harness.commands), 0, "the count is logged, never posted");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps its attempt count across a restart and sends one resume per attempt", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const up = yield* Ref.make(false);
      const rows = new Map<string, NetworkResumeRow>();
      const first = yield* makeHarness({ failed: [failedThread(1)], up, rows });
      yield* TestClock.adjust("65 seconds").pipe(Effect.provide(first.layer));
      assert.equal(rows.get("thread:1")?.attempts, 1);
      // A new process starts from the stored row, not from zero.
      const second = yield* makeHarness({ failed: [failedThread(1)], up, rows });
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 minute");
        assert.equal(yield* Ref.get(second.probeCalls), 0, "the stored delay still holds");
        yield* TestClock.adjust("2 minutes");
        assert.equal(rows.get("thread:1")?.attempts, 2);
        yield* Ref.set(up, true);
        yield* TestClock.adjust("5 minutes");
        const sent = yield* Queue.takeAll(second.commands);
        assert.equal(sent.length, 1);
        assert.equal(
          sent[0]?.type === "message.dispatch" ? sent[0].commandId : "",
          "network-resume:thread:1:run:1:3",
        );
      }).pipe(Effect.provide(second.layer));
    }),
  );
});
