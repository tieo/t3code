// oxlint-disable effecttsgo/node-builtin-import -- the job runner is a real process writing real files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { InfoItemId, MessageId, OpenItemId, RunId, ThreadId } from "@t3tools/contracts";
import { AgentScope, type HandedOverScope } from "@t3tools/shared/AgentScope";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterAll } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as Notices from "../agenda/Notices.ts";
import * as OwnerContinuations from "../agenda/OwnerContinuations.ts";
import * as AgendaRequests from "../agenda/Requests.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as Jobs from "./Jobs.ts";
import { CappedOutput, JOB_FILES, runJob, windowsTreeKill } from "./jobRunner.ts";

const threadId = ThreadId.make("thread:jobs");
const runnerUrl = NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "jobRunner.ts")).href;

const tempDirs: string[] = [];
const tempDir = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-jobs-"));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tempDirs) NodeFS.rmSync(dir, { recursive: true, force: true });
});

type Dispatched = Parameters<
  ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
>[0];

/** A server's Jobs over a shared database, with the runner launched by this test's node. */
const jobsLayer = (input: {
  readonly stateDir: string;
  readonly dispatched: Array<Dispatched>;
  readonly archived?: () => boolean;
  /** false: the runner never starts, so a test can write its files itself. */
  readonly launches?: boolean;
  readonly unit?: string;
  readonly stoppedUnits?: Array<string>;
  readonly dispatchFails?: boolean;
  /** Threads whose delegated task the service settled because a job could not wake them. */
  readonly released?: Array<ThreadId>;
  /** Scopes a stopping server handed over, and those the service has settled. */
  readonly handedOver?: Array<HandedOverScope>;
  readonly settled?: Array<{ readonly unit: string; readonly stop: boolean }>;
}) =>
  Jobs.layer.pipe(
    Layer.provideMerge(Notices.layerProvided),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, { stateDir: input.stateDir } as never),
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: (id) =>
            Effect.succeed({
              id,
              archivedAt: input.archived?.() === true ? "2026-12-10T00:00:00.000Z" : null,
              deletedAt: null,
            } as never),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) =>
            Effect.suspend(() => {
              input.dispatched.push(command);
              return input.dispatchFails === true
                ? Effect.fail(new Error("dispatch refused") as never)
                : Effect.succeed({} as never);
            }),
          recoverDelegatedTask: (id) => Effect.sync(() => void input.released?.push(id)),
        }),
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ args }) =>
            Effect.succeed({
              command: process.execPath,
              args:
                input.launches === false
                  ? ["-e", ""]
                  : [
                      "--input-type=module",
                      "-e",
                      `const m = await import(${JSON.stringify(runnerUrl)}); await m.runJobRunnerCli([${JSON.stringify(args.at(-1))}]);`,
                    ],
              ...(input.unit === undefined ? {} : { unit: input.unit }),
            }),
          stop: (unit) => Effect.sync(() => input.stoppedUnits?.push(unit)),
          handedOver: Effect.sync(() => [...(input.handedOver ?? [])]),
          settleHandedOver: (unit, stop) =>
            Effect.sync(() => {
              input.settled?.push({ unit, stop });
              const index = input.handedOver?.findIndex((kept) => kept.unit === unit) ?? -1;
              if (index >= 0) input.handedOver?.splice(index, 1);
            }),
        }),
      ),
    ),
  );

/** Resolves once the runner process writes `name` in the job's directory. */
const fileWritten = (dir: string, name: string) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        const watcher = NodeFS.watch(dir, () => {
          if (!NodeFS.existsSync(NodePath.join(dir, name))) return;
          watcher.close();
          resolve();
        });
        if (NodeFS.existsSync(NodePath.join(dir, name))) {
          watcher.close();
          resolve();
        }
      }),
  );

/** Sweeps once the job's runner reported its end. */
const sweepWhenEnded = (jobs: Jobs.JobsShape, dir: string) =>
  fileWritten(dir, JOB_FILES.status).pipe(Effect.andThen(jobs.sweep));

it.live("wakes its thread once with the exit code and the output's end", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({
        threadId,
        command: "echo check:changed summary; echo tests failed; exit 3",
        cwd: stateDir,
        label: "e2e",
      });
      yield* sweepWhenEnded(jobs, NodePath.dirname(started.outputPath));
      yield* jobs.sweep;
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched })));
    assert.lengthOf(dispatched, 1);
    const wake = dispatched[0]!;
    assert.equal(wake.type, "message.dispatch");
    if (wake.type !== "message.dispatch") return;
    assert.equal(wake.threadId, threadId);
    assert.include(wake.text, "failed with exit code 3");
    assert.include(wake.text, "check:changed summary\ntests failed");
    assert.equal(wake.notification?.outcome, "failed");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("keeps a receipt across restart and skips only opted in successful wakes", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const sql = yield* SqlClient.SqlClient;
    const released: Array<ThreadId> = [];
    const start = (command: string, receiptOnlyOnSuccess?: boolean) =>
      Effect.scoped(
        Effect.gen(function* () {
          const jobs = Context.get(
            yield* Layer.build(jobsLayer({ stateDir, dispatched, released })),
            Jobs.Jobs,
          );
          return yield* jobs.start({ threadId, command, cwd: stateDir, receiptOnlyOnSuccess });
        }),
      );
    const quiet = yield* start("echo verified", true);
    const failed = yield* start("exit 7", true);
    const normal = yield* start("echo normal");
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      for (const job of [quiet, failed, normal]) {
        yield* sweepWhenEnded(jobs, NodePath.dirname(job.outputPath));
      }
      yield* jobs.sweep;
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched, released })));
    assert.lengthOf(dispatched, 2);
    // Only the job that ends without a wake settles a task waiting on it.
    assert.deepEqual(released, [threadId]);
    assert.sameMembers(
      dispatched.map((event) => (event.type === "message.dispatch" ? event.messageId : null)),
      [`message:t3-job:${failed.jobId}`, `message:t3-job:${normal.jobId}`],
    );
    assert.include(NodeFS.readFileSync(quiet.outputPath, "utf8"), "verified");
    const rows = yield* sql`SELECT state, exit_code, wake FROM t3_jobs WHERE job_id = ${quiet.jobId}
      AND ended_at IS NOT NULL`;
    assert.deepEqual(rows, [{ state: "exited", exit_code: 0, wake: "none" }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("wakes once for a job that outlives the server that started it", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    // The first server starts the job and stops before it ends; two later servers sweep it.
    const started = yield* Effect.scoped(
      Effect.gen(function* () {
        const jobs = Context.get(
          yield* Layer.build(jobsLayer({ stateDir, dispatched })),
          Jobs.Jobs,
        );
        return yield* jobs.start({
          threadId,
          command:
            "sleep 1; echo check:changed summary; echo '  pass  lint  1.2s'; echo '  pass  test (3 files)  2.4s'; echo 'WARNING: check /tmp/result.txt'",
          cwd: stateDir,
        });
      }),
    );
    for (let restart = 0; restart < 2; restart++) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const jobs = Context.get(
            yield* Layer.build(jobsLayer({ stateDir, dispatched })),
            Jobs.Jobs,
          );
          yield* sweepWhenEnded(jobs, NodePath.dirname(started.outputPath));
        }),
      );
    }
    assert.lengthOf(dispatched, 1);
    const wake = dispatched[0]!;
    if (wake.type !== "message.dispatch") return;
    assert.include(wake.text, "finished with exit code 0");
    assert.include(wake.text, started.outputPath);
    assert.include(wake.text, "Passed: lint, test (3 files)");
    assert.include(wake.text, "WARNING: check /tmp/result.txt");
    assert.notInclude(wake.text, "check:changed summary");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "tracks labeled work across restart without writing a status card or waking for status",
  () =>
    Effect.gen(function* () {
      const stateDir = tempDir();
      const dispatched: Array<Dispatched> = [];
      const sql = yield* SqlClient.SqlClient;
      const layer = jobsLayer({ stateDir, dispatched, launches: false });
      const active = sql`SELECT text FROM info_items WHERE kind = 'status' AND ended_at IS NULL AND replaced_by IS NULL`;
      const [first, second] = yield* Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        const start = (label: string, receiptOnlyOnSuccess = false) =>
          jobs.start({
            threadId,
            command: "echo private",
            cwd: stateDir,
            label,
            receiptOnlyOnSuccess,
          });
        yield* start("Quiet check", true);
        assert.isEmpty(yield* active);
        const one = yield* start("Build");
        const two = yield* start("Test");
        assert.isEmpty(yield* active);
        const infos = yield* Notices.Notices;
        const initial = yield* infos.subscribeAgenda().pipe(Stream.take(1), Stream.runCollect);
        const running = Array.from(initial).flatMap((page) => page.items);
        assert.isFalse(running.some((row) => row.id.startsWith("info:job:")));
        return [one, two] as const;
      }).pipe(Effect.provide(layer));
      const finish = (outputPath: string, exitCode: number, timedOut = false) =>
        NodeFS.writeFileSync(
          NodePath.join(NodePath.dirname(outputPath), JOB_FILES.status),
          JSON.stringify({
            endedAt: "1970-01-01T00:00:00.000Z",
            exitCode,
            stopped: false,
            timedOut,
          }),
        );
      finish(first.outputPath, 0);
      yield* Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        yield* jobs.sweep;
        assert.isEmpty(yield* active);
        const infos = yield* Notices.Notices;
        yield* jobs.start({ threadId, command: "true", cwd: stateDir, label: "More work" });
        finish(second.outputPath, 1);
        yield* jobs.sweep;
        yield* jobs.sweep;
        assert.isEmpty(yield* active);
        const delivered = yield* infos.subscribeAgenda().pipe(Stream.take(1), Stream.runCollect);
        const rows = Array.from(delivered).flatMap((page) => page.items);
        assert.isFalse(rows.some((row) => row.id.startsWith("info:job:")));
        assert.deepEqual(
          yield* sql`SELECT label,state,exit_code FROM agenda_jobs WHERE item_id IN
            (${"info:job:" + first.jobId},${"info:job:" + second.jobId}) ORDER BY label`,
          [
            { label: "Build", state: "exited", exit_code: 0 },
            { label: "Test", state: "failed", exit_code: 1 },
          ],
        );
        assert.lengthOf(dispatched, 2);
        const retry = () =>
          jobs.start({ threadId, command: "true", cwd: stateDir, label: "Build" });
        const expired = yield* retry();
        finish(expired.outputPath, 124, true);
        yield* jobs.sweep;
        const fallback = yield* retry();
        const attempts = () =>
          sql<{
            item_id: string;
            state: string;
          }>`SELECT item_id,state FROM agenda_jobs WHERE item_id IN
            (${"info:job:" + expired.jobId},${"info:job:" + fallback.jobId})`.pipe(
            Effect.map((rows) => rows.map((row) => [row.item_id, row.state])),
          );
        const timeout = ["info:job:" + expired.jobId, "timed_out"];
        assert.sameDeepMembers(yield* attempts(), [
          timeout,
          ["info:job:" + fallback.jobId, "running"],
        ]);
        finish(fallback.outputPath, 0);
        yield* jobs.sweep;
        assert.sameDeepMembers(yield* attempts(), [
          timeout,
          ["info:job:" + fallback.jobId, "exited"],
        ]);
        assert.lengthOf(dispatched, 4);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const continuationApproval = (
  sql: SqlClient.SqlClient,
  approvalThreadId: ThreadId,
  createdBy: "agent" | "user",
) => {
  const messageId = MessageId.make(`message:${createdBy}-approval`);
  return sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      ${messageId}, ${approvalThreadId}, 'user', 0, '2026-12-20T10:00:00Z', '2026-12-20T10:00:00Z',
      ${JSON.stringify({ createdBy, creationSource: "web" })}
    )`.pipe(Effect.as(messageId));
};

const continuationRequest = Effect.fnUntraced(function* () {
  const requests = yield* AgendaRequests.Requests;
  const { itemId } = yield* requests.create({
    kind: "request",
    text: "Verify the candidate.",
    askerThreadId: threadId,
  });
  yield* requests.bindThread({ itemId, threadId });
  return itemId;
});

const continuationJobsLayer = (stateDir: string, dispatched: Dispatched[] = []) =>
  Layer.merge(
    jobsLayer({ stateDir, dispatched, launches: false }),
    AgendaRequests.layer.pipe(Layer.provide(NodeCrypto.layer)),
  );

it.effect("binds a job only to the current ready revision owned by its thread", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const layer = continuationJobsLayer(stateDir);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const jobs = yield* Jobs.Jobs;
      const requestId = yield* continuationRequest();
      const approvalId = yield* continuationApproval(sql, threadId, "user");
      const entry = {
        requestId,
        revision: 1,
        ownerThreadId: threadId,
        milestone: "verify",
        artifactRef: "candidate:verification",
        approval: { threadId, messageId: approvalId },
        progressMessageId: null,
        state: { kind: "ready" },
      } as const;

      const record = (revision: OwnerContinuations.ContinuationRevision) =>
        OwnerContinuations.recordOwnerContinuation(sql, revision);
      const start = (revision: number, owner = threadId) =>
        jobs.start({
          threadId: owner,
          command: "true",
          cwd: stateDir,
          continuation: { requestId, revision },
        });

      const agentApprovalId = yield* continuationApproval(sql, threadId, "agent");
      assert.isFalse(
        yield* record({ ...entry, approval: { threadId, messageId: agentApprovalId } }),
      );
      assert.isFalse(
        yield* record({
          ...entry,
          approval: { threadId: ThreadId.make("thread:another-owner"), messageId: approvalId },
        }),
      );
      assert.isFalse(yield* record({ ...entry, requestId: OpenItemId.make("open-item:unbound") }));
      assert.isTrue(yield* record(entry));
      assert.isFalse(yield* record(entry));
      assert.isFalse(yield* record({ ...entry, revision: 3 }));
      assert.isTrue(
        yield* Effect.flip(start(1, ThreadId.make("thread:another-owner"))).pipe(
          Effect.map((failure) => failure.reason === "invalid"),
        ),
      );
      const job = yield* start(1);
      const ordinaryJob = yield* jobs.start({ threadId, command: "true", cwd: stateDir });
      assert.isTrue(yield* record({ ...entry, revision: 2, state: { kind: "paused" } }));
      assert.equal((yield* Effect.flip(start(1))).reason, "invalid");
      assert.equal((yield* Effect.flip(start(2))).reason, "invalid");
      const boundJobs =
        yield* sql`SELECT job_id, request_id, revision FROM owner_continuation_jobs`;
      assert.deepEqual(boundJobs, [{ job_id: job.jobId, request_id: requestId, revision: 1 }]);
      const durableJobs = yield* sql<{ job_id: string }>`SELECT job_id FROM t3_jobs`;
      assert.sameMembers(
        durableJobs.map((row) => row.job_id),
        [job.jobId, ordinaryJob.jobId],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["running", "completed"] as const)(
  "recovers an approved request once beside an unrelated wait when the source run is %s",
  (status) =>
    Effect.gen(function* () {
      const stateDir = tempDir();
      const dispatched: Dispatched[] = [];
      const layer = continuationJobsLayer(stateDir, dispatched);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const jobs = yield* Jobs.Jobs;
        const ownerThreadId = threadId;
        const terminalRunId = RunId.make("run:completed-owner");
        const now = "2026-12-20T10:00:00.000Z";
        const waiting = yield* continuationRequest();
        yield* sql`UPDATE open_items SET waiting_for = 'another dependency' WHERE item_id = ${waiting}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${ownerThreadId}, 'project:test', 'Owner', 'codex', 'auto', 'default',
        ${now}, ${now}, '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
      ) VALUES (${terminalRunId}, ${ownerThreadId}, 5597, 'codex', ${status}, ${now}, ${status === "completed" ? now : null}, '{}')`;

        const approvalId = yield* continuationApproval(sql, ownerThreadId, "user");
        const requests = yield* AgendaRequests.Requests;
        const requestId = OpenItemId.make("open-item:approved-verification");
        const receipt = {
          requestId,
          revision: 1,
          ownerThreadId,
          terminalRunId,
          milestone: "verify",
          artifactRef: "candidate:verification",
          approval: { threadId, messageId: approvalId },
          progressMessageId: null,
          state: { kind: "ready" },
        } as const;
        const record = requests.recordApprovedRequest;
        assert.isFalse(yield* record(receipt));
        assert.isNull(yield* requests.boundThread(requestId));
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${JSON.stringify({
          createdBy: "user",
          creationSource: "web",
          runId: terminalRunId,
          text: "Verify the candidate.",
        })} WHERE message_id = ${approvalId}`;
        assert.isFalse(yield* record({ ...receipt, progressMessageId: approvalId }));
        assert.isTrue(yield* record(receipt));
        assert.isFalse(yield* record(receipt));
        const next = { ...receipt, revision: 2, state: { kind: "paused" } } as const;
        assert.isFalse(yield* record({ ...receipt, revision: 2 }));
        assert.isFalse(yield* record({ ...next, milestone: "rollout" }));
        assert.isFalse(yield* record({ ...next, artifactRef: "candidate:other" }));
        assert.equal(yield* requests.boundThread(requestId), threadId);
        if (status === "running") {
          yield* jobs.sweep;
          assert.isEmpty(dispatched);
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${now}
            WHERE run_id = ${terminalRunId}`;
        }
        yield* jobs.sweep;
        yield* jobs.sweep;
        assert.deepEqual(
          dispatched.flatMap((cmd) =>
            cmd.type === "message.dispatch" && cmd.notification?.source.kind === "monitor"
              ? [cmd.notification.source.ownerContinuation]
              : [],
          ),
          [{ requestId, revision: 1, terminalRunId }],
        );
        assert.deepEqual(
          yield* sql`SELECT waiting_for FROM open_items WHERE item_id = ${waiting}`,
          [{ waiting_for: "another dependency" }],
        );
        assert.isTrue(yield* record(next));
        assert.isTrue(yield* record({ ...receipt, revision: 3, state: { kind: "complete" } }));
        assert.isFalse(yield* record({ ...receipt, revision: 4 }));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("admits a completed owner only once for a current authorized request", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Dispatched[] = [];
    const layer = continuationJobsLayer(stateDir, dispatched);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const jobs = yield* Jobs.Jobs;
      const ownerThreadId = threadId;
      // Run 5597 had a completed turn and an empty task checkpoint. The authorization is synthetic.
      const terminalRunId = RunId.make("run:completed-owner");
      const now = "2026-12-20T10:00:00.000Z";
      const requestId = yield* continuationRequest();
      const input = { ownerThreadId, terminalRunId, now };
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${ownerThreadId}, 'project:test', 'Owner', 'codex', 'auto', 'default',
        ${now}, ${now}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
      ) VALUES (${terminalRunId}, ${ownerThreadId}, 5597, 'codex', 'completed', ${now}, ${now}, '{}')`;

      const approvalId = yield* continuationApproval(sql, ownerThreadId, "user");
      const record = (revision: number, state: OwnerContinuations.ContinuationState) =>
        OwnerContinuations.recordOwnerContinuation(sql, {
          requestId,
          revision,
          ownerThreadId,
          milestone: "verify",
          artifactRef: "candidate:verification",
          approval: { threadId: ownerThreadId, messageId: approvalId },
          progressMessageId: null,
          state,
        });
      const queue = (revision: number) =>
        OwnerContinuations.queueOwnerContinuation(sql, { requestId, revision }, input);
      const admit = (revision: number) =>
        OwnerContinuations.admitOwnerContinuation(sql, { requestId, revision }, input);

      assert.isFalse(yield* queue(1));
      assert.isTrue(yield* record(1, { kind: "approval-required" }));
      assert.isFalse(yield* queue(1));
      assert.isTrue(
        yield* record(2, { kind: "dependency", threadId: ThreadId.make("thread:dependency") }),
      );
      assert.isFalse(yield* queue(2));
      assert.isTrue(yield* record(3, { kind: "paused" }));
      assert.isFalse(yield* queue(3));
      assert.isTrue(yield* record(4, { kind: "ready" }));
      const relevantJob = yield* jobs.start({
        threadId,
        command: "true",
        cwd: stateDir,
        continuation: { requestId, revision: 4 },
      });
      assert.isFalse(yield* queue(4));
      yield* sql`UPDATE t3_jobs SET state = 'exited', ended_at = ${now} WHERE job_id = ${relevantJob.jobId}`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = ${terminalRunId}`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${terminalRunId}`;
      assert.deepEqual(
        yield* sql`
        SELECT source_kind, source_id FROM owner_continuation_events ORDER BY source_kind
      `,
        [
          { source_kind: "job", source_id: relevantJob.jobId },
          { source_kind: "run", source_id: terminalRunId },
        ],
      );
      yield* jobs.start({ threadId, command: "true", cwd: stateDir });
      assert.isTrue(yield* queue(4));
      assert.isFalse(yield* queue(4));
      yield* jobs.sweep;
      yield* jobs.sweep;
      const ownerWakeThreads = dispatched.flatMap((command) =>
        command.type === "message.dispatch" && command.notification?.source.kind === "monitor"
          ? [command.threadId]
          : [],
      );
      assert.deepEqual(ownerWakeThreads, [ownerThreadId]);
      const superseded = yield* jobs.start({
        threadId,
        command: "true",
        cwd: stateDir,
        continuation: { requestId, revision: 4 },
      });
      assert.isTrue(yield* record(5, { kind: "ready" }));
      assert.isFalse(yield* admit(4));
      assert.isTrue(yield* queue(5));
      yield* sql`UPDATE t3_jobs SET state = 'exited', ended_at = ${now} WHERE job_id = ${superseded.jobId}`;
      assert.isEmpty(
        yield* sql`SELECT revision FROM owner_continuation_events WHERE source_id = ${superseded.jobId}`,
      );
      assert.isTrue(yield* admit(5));
      assert.isFalse(yield* admit(5));
      assert.isTrue(yield* record(6, { kind: "ready" }));
      assert.isTrue(yield* queue(6));
      const requests = yield* AgendaRequests.Requests;
      yield* requests.bindThread({
        itemId: requestId,
        threadId: ThreadId.make("thread:new-owner"),
      });
      assert.isFalse(yield* admit(6));
      assert.equal(
        (yield* Effect.flip(
          jobs.start({
            threadId,
            command: "true",
            cwd: stateDir,
            continuation: { requestId, revision: 6 },
          }),
        )).reason,
        "invalid",
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("defers a completed job's wake until server activation", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const layer = jobsLayer({ stateDir, dispatched, launches: false });
    const started = yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      return yield* jobs.start({ threadId, command: "true", cwd: stateDir });
    }).pipe(Effect.provide(layer));
    NodeFS.writeFileSync(
      NodePath.join(NodePath.dirname(started.outputPath), JOB_FILES.status),
      JSON.stringify({
        endedAt: DateTime.formatIso(yield* DateTime.now),
        exitCode: 0,
        stopped: false,
        timedOut: false,
      }),
    );

    const activation = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("15 seconds");
      assert.lengthOf(dispatched, 0, "job woke its thread before server activation");
      yield* Deferred.succeed(activation, undefined);
      yield* TestClock.adjust("15 seconds");
      assert.lengthOf(dispatched, 1);
      assert.include(wakeTexts(dispatched)[0], "finished with exit code 0");
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(ServerActivation, Deferred.await(activation)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("stops the job of an archived thread without waking it", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    let archived = false;
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({ threadId, command: "sleep 30", cwd: stateDir });
      const dir = NodePath.dirname(started.outputPath);
      yield* fileWritten(dir, JOB_FILES.runner);
      archived = true;
      yield* jobs.sweep;
      yield* sweepWhenEnded(jobs, dir);
      yield* jobs.sweep;
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched, archived: () => archived })));
    assert.lengthOf(dispatched, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("stops a command at its time limit and its whole process group with it", () =>
  Effect.promise(async () => {
    const dir = tempDir();
    NodeFS.writeFileSync(
      NodePath.join(dir, JOB_FILES.spec),
      JSON.stringify({
        platform: "linux",
        command: "sleep 30 & echo started; wait",
        cwd: dir,
        maxRunMs: 300,
        outputCapBytes: 1024,
      }),
    );
    const status = await runJob(dir);
    assert.isTrue(status.timedOut);
    assert.notEqual(status.exitCode, 0);
    assert.include(NodeFS.readFileSync(NodePath.join(dir, JOB_FILES.output), "utf8"), "started");
  }),
);

it("keeps the first and last half of output past its cap", () => {
  const path = NodePath.join(tempDir(), "out.log");
  const fd = NodeFS.openSync(path, "w");
  const output = new CappedOutput(fd, 20);
  for (const piece of ["0123456789", "abcdefghij", "ABCDEFGHIJ", "klmnopqrst"])
    output.write(Buffer.from(piece));
  const omitted = output.finish();
  NodeFS.closeSync(fd);
  assert.equal(omitted, 20);
  assert.equal(
    NodeFS.readFileSync(path, "utf8"),
    "0123456789\n[t3 job: 20 bytes of output omitted]\nklmnopqrst",
  );
});

const wakeTexts = (dispatched: ReadonlyArray<Dispatched>) =>
  dispatched.flatMap((command) => (command.type === "message.dispatch" ? [command.text] : []));

it.live("marks a job lost at once when its runner's pid belongs to another process now", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    // After a reboot or an OOM kill, the recorded pid can name an unrelated process.
    const stranger = NodeChildProcess.spawn("sleep", ["30"], { stdio: "ignore" });
    const stoppedUnits: Array<string> = [];
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({ threadId, command: "sleep 600", cwd: stateDir });
      NodeFS.writeFileSync(
        NodePath.join(NodePath.dirname(started.outputPath), JOB_FILES.runner),
        JSON.stringify({
          pid: stranger.pid,
          startedAt: "2026-12-10T00:00:00.000Z",
          identity: "an-earlier-boot:1",
        }),
      );
      yield* jobs.sweep;
      yield* jobs.sweep;
    }).pipe(
      Effect.provide(
        jobsLayer({
          stateDir,
          dispatched,
          launches: false,
          unit: "t3code-job-lost0000.scope",
          stoppedUnits,
        }),
      ),
    );
    // The scope may still hold the dead runner's command; systemd stops only what is in it.
    assert.deepEqual(stoppedUnits, ["t3code-job-lost0000.scope"]);
    const alive = (() => {
      try {
        process.kill(stranger.pid!, 0);
        return true;
      } catch {
        return false;
      }
    })();
    stranger.kill("SIGKILL");
    assert.isTrue(alive, "the unrelated process was signalled");
    assert.lengthOf(dispatched, 1);
    assert.include(wakeTexts(dispatched)[0], "ended without reporting its result");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("stops a job through its scope and its stop file, never a signal to its pid", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const stoppedUnits: Array<string> = [];
    const released: Array<ThreadId> = [];
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({ threadId, command: "sleep 30", cwd: stateDir });
      const dir = NodePath.dirname(started.outputPath);
      yield* fileWritten(dir, JOB_FILES.runner);
      assert.deepEqual(yield* jobs.stop({ threadId, jobId: started.jobId }), { state: "stopping" });
      yield* sweepWhenEnded(jobs, dir);
      const status = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, JOB_FILES.status), "utf8"));
      assert.isTrue(status.stopped);
    }).pipe(
      Effect.provide(
        jobsLayer({
          stateDir,
          dispatched,
          unit: "t3code-job-0123abcd.scope",
          stoppedUnits,
          released,
        }),
      ),
    );
    assert.deepEqual(stoppedUnits, ["t3code-job-0123abcd.scope"]);
    assert.lengthOf(dispatched, 0);
    assert.deepEqual(released, [threadId]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("keeps the wake of a job that ended just before its stop arrived", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const released: Array<ThreadId> = [];
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({ threadId, command: "echo done", cwd: stateDir });
      yield* fileWritten(NodePath.dirname(started.outputPath), JOB_FILES.status);
      assert.deepEqual(yield* jobs.stop({ threadId, jobId: started.jobId }), { state: "ended" });
      yield* jobs.sweep;
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched, released })));
    assert.lengthOf(dispatched, 1);
    assert.deepEqual(released, []);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("removes ended jobs and their folders after seven days", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const old = yield* jobs.start({ threadId, command: "true", cwd: stateDir, label: "Export" });
      const recent = yield* jobs.start({ threadId, command: "true", cwd: stateDir });
      yield* sweepWhenEnded(jobs, NodePath.dirname(old.outputPath));
      yield* sweepWhenEnded(jobs, NodePath.dirname(recent.outputPath));
      const nowAt = yield* DateTime.now;
      const daysAgo = (days: number) => DateTime.formatIso(DateTime.subtract(nowAt, { days }));
      yield* sql`UPDATE t3_jobs SET ended_at = ${daysAgo(8)} WHERE job_id = ${old.jobId}`;
      yield* sql`UPDATE t3_jobs SET ended_at = ${daysAgo(6)} WHERE job_id = ${recent.jobId}`;
      yield* jobs.sweep;
      assert.isFalse(NodeFS.existsSync(NodePath.dirname(old.outputPath)));
      const infos = yield* Notices.Notices;
      const id = InfoItemId.make("info:job:" + old.jobId);
      const receipt = infos.subscribeAgenda().pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.map((pages) =>
          Array.from(pages)
            .flatMap((page) => page.items)
            .filter((item) => item.id === id),
        ),
      );
      assert.isEmpty(yield* receipt);
      assert.deepEqual(yield* sql`SELECT state,exit_code FROM agenda_jobs WHERE item_id=${id}`, [
        { state: "exited", exit_code: 0 },
      ]);
      yield* sql`UPDATE agenda_jobs SET ended_at = ${daysAgo(31)} WHERE item_id = ${id}`;
      yield* infos.prune();
      assert.isEmpty(yield* sql`SELECT item_id FROM agenda_jobs WHERE item_id = ${id}`);
      assert.isTrue(NodeFS.existsSync(NodePath.dirname(recent.outputPath)));
      const rows = yield* sql<{ readonly job_id: string }>`SELECT job_id FROM t3_jobs`;
      assert.deepEqual(
        rows.map((row) => row.job_id),
        [recent.jobId],
      );
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched })));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("gives up a wake that keeps failing after a bounded number of tries", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const released: Array<ThreadId> = [];
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({ threadId, command: "true", cwd: stateDir });
      NodeFS.writeFileSync(
        NodePath.join(NodePath.dirname(started.outputPath), JOB_FILES.status),
        JSON.stringify({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stopped: false,
          endedAt: "1970-01-01T00:00:00.000Z",
          outputBytes: 0,
          omittedBytes: 0,
        }),
      );
      for (let round = 0; round < 20; round++) {
        yield* jobs.sweep;
        yield* TestClock.adjust("2 hours");
      }
    }).pipe(
      Effect.provide(
        jobsLayer({ stateDir, dispatched, launches: false, dispatchFails: true, released }),
      ),
    );
    assert.lengthOf(dispatched, 8);
    // The child never hears of the job, so its delegated task reports that.
    assert.deepEqual(released, [threadId]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("fails a start whose folder cannot be written as a job error, not a defect", () =>
  Effect.gen(function* () {
    // A file where the state directory should be: the job's folder cannot be made under it.
    const stateDir = NodePath.join(tempDir(), "not-a-directory");
    NodeFS.writeFileSync(stateDir, "");
    const error = yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      return yield* jobs
        .start({ threadId, command: "true", cwd: NodeOS.tmpdir() })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched: [], launches: false })));
    assert.equal(error.reason, "storage");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("ends a Windows job's whole process tree", () => {
  assert.deepEqual(windowsTreeKill(4242), ["taskkill", ["/T", "/F", "/PID", "4242"]]);
});

it.live("wakes its thread once when background work kept through a restart ends", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const outputPath = NodePath.join(stateDir, "shell.output");
    NodeFS.writeFileSync(outputPath, "line1\nline40\n");
    const dispatched: Array<Dispatched> = [];
    const settled: Array<{ readonly unit: string; readonly stop: boolean }> = [];
    const kept = {
      unit: "t3code-claude-aaaaaaaa.scope",
      threadId,
      ended: false,
      processes: [
        {
          command: `bash -c source snap.sh && eval 'for i in 1 2; do echo line$i; done' < /dev/null`,
          outputPath,
        },
      ],
    };
    const handedOver: Array<HandedOverScope> = [kept];
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      yield* jobs.sweep;
      assert.lengthOf(dispatched, 0, "woke the thread while its work still ran");
      handedOver[0] = { ...kept, ended: true };
      yield* jobs.sweep;
      yield* jobs.sweep;
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched, handedOver, settled })));
    assert.lengthOf(dispatched, 1);
    const wake = dispatched[0]!;
    if (wake.type !== "message.dispatch") return assert.fail("not a message");
    assert.include(wake.text, "- for i in 1 2; do echo line$i; done");
    assert.include(wake.text, `Output: ${outputPath}`);
    assert.include(wake.text, "line40");
    assert.include(wake.text, "exit status is unknown");
    assert.deepEqual(settled, [{ unit: kept.unit, stop: false }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("stops background work kept through a restart once its thread is archived", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const settled: Array<{ readonly unit: string; readonly stop: boolean }> = [];
    const handedOver: Array<HandedOverScope> = [
      { unit: "t3code-claude-bbbbbbbb.scope", threadId, ended: false, processes: [] },
    ];
    yield* Jobs.Jobs.pipe(
      Effect.flatMap((jobs) => jobs.sweep),
      Effect.provide(
        jobsLayer({ stateDir, dispatched, handedOver, settled, archived: () => true }),
      ),
    );
    assert.lengthOf(dispatched, 0);
    assert.deepEqual(settled, [{ unit: "t3code-claude-bbbbbbbb.scope", stop: true }]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
