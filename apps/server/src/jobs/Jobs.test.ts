// state:svc.capacity=cpu-loaded,room
// oxlint-disable effecttsgo/node-builtin-import -- the job runner is a real process writing real files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AgentScope, type HandedOverScope } from "@t3tools/shared/AgentScope";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { afterAll } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as Jobs from "./Jobs.ts";
import { CappedOutput, JOB_FILES, processIdentity, runJob, windowsTreeKill } from "./jobRunner.ts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ClusterScheduler from "../scheduling/ClusterSchedulerTag.ts";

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
  /** false: this worker has no such thread locally, so findThread resolves null. */
  readonly threadPresent?: () => boolean;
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
  /** Capacity placement whose first choice lacks the cwd; forwarded attempts land here. */
  readonly placement?: {
    readonly hereId: EnvironmentId;
    readonly remoteId: EnvironmentId;
    readonly forwarded: Array<EnvironmentId>;
    readonly busy?: () => boolean;
    readonly handle?: (tool: string, params: { jobId?: string }) => unknown;
  };
}) =>
  Jobs.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, { stateDir: input.stateDir } as never),
        ...(input.placement === undefined
          ? []
          : [
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(input.placement.hereId),
              } as never),
              Layer.succeed(ClusterScheduler.ClusterScheduler, {
                chooseHost: (
                  _scope: unknown,
                  workload: { excludedHostIds?: ReadonlyArray<EnvironmentId> },
                ) =>
                  Effect.succeed(
                    input.placement!.busy?.()
                      ? { kind: "queue", reason: "cluster_at_capacity", retryAfterMs: 10000 }
                      : workload.excludedHostIds?.includes(input.placement!.remoteId)
                        ? {
                            kind: "place",
                            environmentId: input.placement!.hereId,
                            reason: "test-local",
                          }
                        : {
                            kind: "place",
                            environmentId: input.placement!.remoteId,
                            reason: "test-remote",
                          },
                  ),
                chooseHostFromCache: (workload: {
                  excludedHostIds?: ReadonlyArray<EnvironmentId>;
                }) =>
                  Effect.succeed(
                    workload.excludedHostIds?.includes(input.placement!.remoteId)
                      ? {
                          kind: "place",
                          environmentId: input.placement!.hereId,
                          reason: "test-local",
                        }
                      : {
                          kind: "place",
                          environmentId: input.placement!.remoteId,
                          reason: "test-remote",
                        },
                  ),
              } as never),
              Layer.succeed(PeerForwarding.PeerForwarding, {
                call: (
                  _scope: unknown,
                  _tool: { name: string },
                  environmentId: EnvironmentId,
                  params: { cwd: string; jobId?: string },
                ) =>
                  input.placement!.handle
                    ? Effect.sync(() => input.placement!.handle!(_tool.name, params))
                    : Effect.sync(() => input.placement!.forwarded.push(environmentId)).pipe(
                        Effect.andThen(
                          Effect.fail({
                            message: `cwd must be an existing absolute directory; ${params.cwd} is not.`,
                          } as never),
                        ),
                      ),
              } as never),
            ]),
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: (id) =>
            Effect.succeed(
              input.threadPresent?.() === false
                ? (null as never)
                : ({
                    id,
                    archivedAt: input.archived?.() === true ? "2026-12-10T00:00:00.000Z" : null,
                    deletedAt: null,
                  } as never),
            ),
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

it.live("keeps a receipt across restart and skips successful wakes unless kept", () =>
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
    const normal = yield* start("echo normal", false);
    const unflagged = yield* start("echo unflagged");
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      for (const job of [quiet, failed, normal, unflagged]) {
        yield* sweepWhenEnded(jobs, NodePath.dirname(job.outputPath));
      }
      yield* jobs.sweep;
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched, released })));
    assert.lengthOf(dispatched, 2);
    // Only jobs that end without a wake settle a task waiting on them.
    assert.deepEqual(released, [threadId, threadId]);
    assert.sameMembers(
      dispatched.map((event) => (event.type === "message.dispatch" ? event.messageId : null)),
      [`message:t3-job:${failed.jobId}`, `message:t3-job:${normal.jobId}`],
    );
    assert.include(NodeFS.readFileSync(quiet.outputPath, "utf8"), "verified");
    const rows = yield* sql`SELECT state, exit_code, wake FROM t3_jobs WHERE job_id = ${quiet.jobId}
      AND ended_at IS NOT NULL`;
    assert.deepEqual(rows, [{ state: "exited", exit_code: 0, wake: "none" }]);
    // An unflagged success keeps only its receipt now; the failure above still woke.
    const unflaggedRows = yield* sql`SELECT state, exit_code, wake FROM t3_jobs
      WHERE job_id = ${unflagged.jobId} AND ended_at IS NOT NULL`;
    assert.deepEqual(unflaggedRows, [{ state: "exited", exit_code: 0, wake: "none" }]);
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
          receiptOnlyOnSuccess: false,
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

it.effect("wakes once per completed job across restarts and retries", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const layer = jobsLayer({ stateDir, dispatched, launches: false });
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
      const one = yield* start("Build");
      const two = yield* start("Test");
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
      yield* jobs.start({ threadId, command: "true", cwd: stateDir, label: "More work" });
      finish(second.outputPath, 1);
      yield* jobs.sweep;
      yield* jobs.sweep;
      assert.lengthOf(dispatched, 2);
      const retry = () =>
        jobs.start({
          threadId,
          command: "true",
          cwd: stateDir,
          label: "Build",
          receiptOnlyOnSuccess: false,
        });
      const expired = yield* retry();
      finish(expired.outputPath, 124, true);
      yield* jobs.sweep;
      const fallback = yield* retry();
      finish(fallback.outputPath, 0);
      yield* jobs.sweep;
      assert.lengthOf(dispatched, 4);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("guarded tending accepts only a matching terminal job receipt", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const sql = yield* SqlClient.SqlClient;
      const job = yield* jobs.start({
        threadId,
        command: "true",
        cwd: stateDir,
        receiptOnlyOnSuccess: true,
      });
      const clock = yield* DateTime.now;
      const endedAt = DateTime.formatIso(clock);
      const later = DateTime.formatIso(DateTime.add(clock, { minutes: 1 }));
      const input = {
        jobId: job.jobId,
        endedAt,
        threadId,
        expected: {
          generation: 1,
          latestRunId: null,
          snooze: { reason: "signal:job", since: endedAt, until: endedAt },
        },
      };
      const running = yield* jobs.resumeFromReceipt(input).pipe(Effect.flip);
      assert.equal(running._tag, "JobsError");
      yield* sql`UPDATE t3_jobs SET state = 'exited', ended_at = ${endedAt}, exit_code = 0,
        wake = 'none' WHERE job_id = ${job.jobId}`;
      const silent = yield* jobs.resumeFromReceipt(input).pipe(Effect.flip);
      assert.equal(silent._tag, "JobsError");
      yield* sql`UPDATE t3_jobs SET state = 'timed_out', exit_code = 124, wake = 'pending',
        wake_next_at = ${later} WHERE job_id = ${job.jobId}`;
      const waiting = yield* jobs.resumeFromReceipt(input).pipe(Effect.flip);
      assert.equal(waiting._tag, "JobsError");
      yield* sql`UPDATE t3_jobs SET wake_next_at = ${endedAt} WHERE job_id = ${job.jobId}`;
      const wrongTime = yield* jobs
        .resumeFromReceipt({ ...input, endedAt: "2000-01-01T00:00:00.000Z" })
        .pipe(Effect.flip);
      assert.equal(wrongTime._tag, "JobsError");
      const wrongThread = yield* jobs
        .resumeFromReceipt({ ...input, threadId: ThreadId.make("thread:other-job-owner") })
        .pipe(Effect.flip);
      assert.equal(wrongThread._tag, "JobsError");
      assert.isEmpty(dispatched);
      yield* jobs.resumeFromReceipt(input);
      yield* jobs.sweep;
      assert.deepEqual(
        dispatched.map((command) => command.commandId),
        [`command:t3-job:${job.jobId}`],
      );
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched, launches: false })));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("defers a completed job's wake until server activation", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const layer = jobsLayer({ stateDir, dispatched, launches: false });
    const started = yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      return yield* jobs.start({
        threadId,
        command: "true",
        cwd: stateDir,
        receiptOnlyOnSuccess: false,
      });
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

it.live("fails a job when its working directory is replaced while it runs", () =>
  Effect.promise(async () => {
    const dir = tempDir();
    const cwd = NodePath.join(dir, "checkout");
    NodeFS.mkdirSync(cwd);
    NodeFS.writeFileSync(
      NodePath.join(dir, JOB_FILES.spec),
      JSON.stringify({
        platform: "linux",
        command: 'mv "$PWD" "$PWD.old" && mkdir "$PWD" && exec sleep 30',
        cwd,
        maxRunMs: 4000,
        outputCapBytes: 1024,
      }),
    );
    const status = await runJob(dir);
    assert.isFalse(status.timedOut);
    assert.isFalse(status.stopped);
    assert.notEqual(status.exitCode, 0);
    assert.include(NodeFS.readFileSync(NodePath.join(dir, JOB_FILES.output), "utf8"), cwd);
  }),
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

it.live("queues and relaunches a job whose runner launch was refused, then runs it once", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const input = { stateDir, dispatched, launches: false };
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({
        threadId,
        command: "true",
        cwd: stateDir,
        receiptOnlyOnSuccess: false,
      });
      const dir = NodePath.dirname(started.outputPath);
      // The scope wrapper refused the launch (a frozen slice): the launcher's
      // stderr names it, and the launcher ended before any runner recorded itself.
      NodeFS.appendFileSync(started.outputPath, "Cannot start frozen unit t3-job.scope\n");
      NodeFS.writeFileSync(
        NodePath.join(dir, JOB_FILES.launchFailure),
        JSON.stringify({
          exitCode: 1,
          signal: null,
          at: "2027-01-02T00:00:00.000Z",
        }),
      );
      yield* jobs.sweep;
      const queued = (yield* jobs.list({ threadId })).jobs;
      assert.lengthOf(queued, 1);
      assert.equal(queued[0]?.status, "queued");
      assert.lengthOf(dispatched, 1);
      assert.include(String(dispatched[0]?.commandId), "launch-refused");
      assert.include(wakeTexts(dispatched)[0], "queued");
      assert.include(wakeTexts(dispatched)[0], "Cannot start frozen unit");
      // The next attempt is allowed to launch for real once the relaunch
      // interval has passed; the runner then runs the command to completion.
      (input as { launches: boolean }).launches = true;
      NodeFS.writeFileSync(
        NodePath.join(dir, JOB_FILES.launchFailure),
        JSON.stringify({ exitCode: 1, signal: null, at: "2027-01-02T00:00:00.000Z" }),
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, JOB_FILES.launch),
        JSON.stringify({ attempts: 1, lastAtMs: 0 }),
      );
      yield* jobs.sweep;
      yield* sweepWhenEnded(jobs, dir);
      const listed = (yield* jobs.list({ threadId })).jobs;
      assert.equal(listed[0]?.status, "exited");
      assert.lengthOf(dispatched, 2);
      assert.include(wakeTexts(dispatched)[1], "finished with exit code 0");
    }).pipe(Effect.provide(jobsLayer(input)));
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
      const started = yield* jobs.start({
        threadId,
        command: "echo done",
        cwd: stateDir,
        receiptOnlyOnSuccess: false,
      });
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
      const started = yield* jobs.start({
        threadId,
        command: "true",
        cwd: stateDir,
        receiptOnlyOnSuccess: false,
      });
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
      handedOver.push({ ...kept, unit: "t3code-muse-bbbbbbbb.scope", ended: true, processes: [] });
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
    assert.deepEqual(settled, [
      { unit: kept.unit, stop: false },
      { unit: "t3code-muse-bbbbbbbb.scope", stop: false },
    ]);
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

it.live("capacity placement falls back past a host missing the cwd instead of failing", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const forwarded: Array<EnvironmentId> = [];
    const hereId = EnvironmentId.make("env-here");
    const remoteId = EnvironmentId.make("env-remote");
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({
        threadId,
        command: "echo placed-locally",
        cwd: stateDir,
        placement: "capacity",
      });
      assert.isUndefined(started.environmentId);
      yield* sweepWhenEnded(jobs, NodePath.dirname(started.outputPath));
      yield* jobs.sweep;
      assert.include(NodeFS.readFileSync(started.outputPath, "utf8"), "placed-locally");
    }).pipe(
      Effect.provide(
        jobsLayer({ stateDir, dispatched, placement: { hereId, remoteId, forwarded } }),
      ),
    );
    assert.deepEqual(forwarded, [remoteId]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "lists active jobs ahead of recent ended jobs and filters by thread, status, and limit",
  () =>
    Effect.gen(function* () {
      const stateDir = tempDir();
      const dispatched: Array<Dispatched> = [];
      const otherThreadId = ThreadId.make("thread:jobs-other");
      yield* Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        const ended = yield* jobs.start({
          threadId,
          command: "true",
          cwd: stateDir,
          label: "build",
        });
        NodeFS.writeFileSync(
          NodePath.join(NodePath.dirname(ended.outputPath), JOB_FILES.status),
          JSON.stringify({
            endedAt: "2026-12-28T01:00:00.000Z",
            exitCode: 0,
            stopped: false,
            timedOut: false,
          }),
        );
        yield* jobs.sweep;
        yield* TestClock.adjust("1 second");
        const running = yield* jobs.start({
          threadId: otherThreadId,
          command: "sleep 60",
          cwd: stateDir,
          label: "git repack",
        });

        const all = yield* jobs.list();
        assert.deepEqual(
          all.jobs.map((job) => ({
            jobId: job.jobId,
            label: job.label,
            threadId: job.threadId,
            status: job.status,
            endedAt: job.endedAt,
            exitCode: job.exitCode,
            outputPath: job.outputPath,
          })),
          [
            {
              jobId: running.jobId,
              label: "git repack",
              threadId: otherThreadId,
              status: "running",
              endedAt: null,
              exitCode: null,
              outputPath: running.outputPath,
            },
            {
              jobId: ended.jobId,
              label: "build",
              threadId,
              status: "exited",
              endedAt: "2026-12-28T01:00:00.000Z",
              exitCode: 0,
              outputPath: ended.outputPath,
            },
          ],
        );
        assert.isString(all.jobs[0]!.startedAt);

        const onlyRunning = yield* jobs.list({ statuses: ["running"] });
        assert.deepEqual(
          onlyRunning.jobs.map((job) => job.jobId),
          [running.jobId],
        );

        const forThread = yield* jobs.list({ threadId });
        assert.deepEqual(
          forThread.jobs.map((job) => job.jobId),
          [ended.jobId],
        );

        const limited = yield* jobs.list({ limit: 1 });
        assert.deepEqual(
          limited.jobs.map((job) => job.jobId),
          [running.jobId],
        );

        // Stopping without threadId stops any thread's job (for full-access orchestrators).
        assert.deepEqual(yield* jobs.stop({ threadId: undefined, jobId: running.jobId }), {
          state: "stopping",
        });
      }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched, launches: false })));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "keeps a remote-callable job running when this worker has no local thread, while stopping a local job whose owner vanished",
  () =>
    Effect.gen(function* () {
      const stateDir = tempDir();
      const dispatched: Array<Dispatched> = [];
      const stoppedUnits: Array<string> = [];
      const sql = yield* SqlClient.SqlClient;
      // Regression: a forwarded worker job started for a thread living on another
      // host, then stopped as thread_closed after 724 ms by the worker that ran it,
      // waking no one. This worker never holds that thread in the remote half below.
      let threadPresent = true;
      const layer = jobsLayer({
        stateDir,
        dispatched,
        launches: false,
        unit: "t3code-job-remote0000.scope",
        stoppedUnits,
        threadPresent: () => threadPresent,
      });
      const markRunnerAlive = (outputPath: string) => {
        const identity = processIdentity(process.pid);
        NodeFS.writeFileSync(
          NodePath.join(NodePath.dirname(outputPath), JOB_FILES.runner),
          JSON.stringify({
            pid: process.pid,
            startedAt: "2026-12-28T00:00:00.000Z",
            ...(identity === undefined ? {} : { identity }),
          }),
        );
      };
      const rowOf = (jobId: string) =>
        sql<{ state: string; stop_reason: string | null; wake: string }>`
          SELECT state, stop_reason, wake FROM t3_jobs WHERE job_id = ${jobId}`;
      const stopPathOf = (outputPath: string) =>
        NodePath.join(NodePath.dirname(outputPath), JOB_FILES.stop);

      // Adjacent control: a local job whose owner was live at start is still stopped
      // once this worker no longer has that thread.
      const local = yield* Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        const started = yield* jobs.start({
          threadId,
          command: "sleep 60",
          cwd: stateDir,
          label: "local control",
        });
        markRunnerAlive(started.outputPath);
        threadPresent = false;
        yield* jobs.sweep;
        assert.deepEqual(yield* rowOf(started.jobId), [
          { state: "running", stop_reason: "thread_closed", wake: "none" },
        ]);
        assert.isTrue(NodeFS.existsSync(stopPathOf(started.outputPath)));
        NodeFS.writeFileSync(
          NodePath.join(NodePath.dirname(started.outputPath), JOB_FILES.status),
          JSON.stringify({
            endedAt: "2026-12-28T00:00:01.000Z",
            exitCode: 143,
            signal: null,
            timedOut: false,
            stopped: true,
            outputBytes: 0,
            omittedBytes: 0,
          }),
        );
        yield* jobs.sweep;
        return started;
      }).pipe(Effect.provide(layer));
      assert.deepEqual(yield* rowOf(local.jobId), [
        { state: "stopped", stop_reason: "thread_closed", wake: "none" },
      ]);
      assert.isEmpty(dispatched);

      // The remote-callable job: this worker never had the thread, yet the job must keep
      // running across a sweep here and across a server layer rebuild on this worker.
      const remote = yield* Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        return yield* jobs.start({
          threadId,
          command: "sleep 60",
          cwd: stateDir,
          label: "remote job",
          allowRemoteCaller: true,
        });
      }).pipe(Effect.provide(layer));
      markRunnerAlive(remote.outputPath);
      yield* Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        yield* jobs.sweep;
      }).pipe(Effect.provide(layer));
      assert.deepEqual(yield* rowOf(remote.jobId), [
        { state: "running", stop_reason: null, wake: "none" },
      ]);
      assert.isFalse(
        NodeFS.existsSync(stopPathOf(remote.outputPath)),
        "remote job was stop-requested on a worker with no local thread",
      );
      assert.isEmpty(dispatched);

      // A rebuilt server layer on this worker still leaves it running, and an explicit
      // stop from here still stops it.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const jobs = Context.get(
            yield* Layer.build(
              jobsLayer({
                stateDir,
                dispatched,
                launches: false,
                unit: "t3code-job-remote0000.scope",
                stoppedUnits,
                threadPresent: () => threadPresent,
              }),
            ),
            Jobs.Jobs,
          );
          yield* jobs.sweep;
          assert.deepEqual(yield* rowOf(remote.jobId), [
            { state: "running", stop_reason: null, wake: "none" },
          ]);
          assert.isFalse(NodeFS.existsSync(stopPathOf(remote.outputPath)));
          assert.deepEqual(yield* jobs.stop({ threadId, jobId: remote.jobId }), {
            state: "stopping",
          });
        }),
      );
      assert.isTrue(NodeFS.existsSync(stopPathOf(remote.outputPath)));
      assert.isEmpty(dispatched);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("recovers a forwarded job on its origin and delivers only its own terminal receipt", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const remoteId = EnvironmentId.make("env-remote");
    const remote = {
      jobId: "t3job-d62e7b4228ac",
      outputPath: "/worker/output.log",
      maxRunMinutes: 10,
    };
    let stopped = 0;
    let status = "running";
    let starts = 0;
    const layer = () =>
      jobsLayer({
        stateDir,
        dispatched,
        placement: {
          hereId: EnvironmentId.make("env-here"),
          remoteId,
          forwarded: [],
          handle: (name, args) => {
            if (name === "t3_job_start") {
              starts++;
              return remote;
            }
            if (name === "t3_job_stop") {
              assert.equal(args.jobId, remote.jobId);
              stopped++;
              return { state: "stopping" };
            }
            assert.equal(name, "t3_job_list");
            const result = {
              ...remote,
              threadId,
              status,
              exitCode: 0,
              endedAt: "2026-12-28T03:29:26.000Z",
            };
            return {
              jobs: [
                { ...result, threadId: "other", status: "failed" },
                { ...result, jobId: "t3job-aaaaaaaaaaaa", status: "failed" },
                result,
              ],
            };
          },
        },
      });
    const start = () =>
      Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        return yield* jobs.start({
          threadId,
          command: "true",
          cwd: stateDir,
          placement: "capacity",
          receiptOnlyOnSuccess: false,
        });
      }).pipe(Effect.provide(layer()));
    const first = yield* start();
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      yield* jobs.sweep;
      assert.equal((yield* jobs.list({ threadId })).jobs[0]?.jobId, first.jobId);
      assert.equal(dispatched.length, 0);
      status = "exited";
      yield* jobs.sweep;
      yield* jobs.sweep;
      assert.equal((yield* jobs.list({ threadId })).jobs[0]?.status, "exited");
      assert.equal(dispatched.length, 1);
      assert.include(JSON.stringify(dispatched), remote.outputPath);
      assert.include(JSON.stringify(dispatched), remoteId);
    }).pipe(Effect.provide(layer()));
    remote.jobId = "t3job-aaaaaaaaaaab";
    status = "running";
    const second = yield* start();
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      yield* jobs.stop({ threadId, jobId: second.jobId });
      assert.equal(stopped, 1);
      status = "stopped";
      yield* jobs.sweep;
      assert.equal(dispatched.length, 1);
      assert.equal(starts, 2);
    }).pipe(Effect.provide(layer()));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("keeps a capacity wait across restart and never starts a cancelled ticket", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    let busy = true;
    const forwarded: Array<EnvironmentId> = [];
    const remoteId = EnvironmentId.make("env-worker");
    const layer = () =>
      jobsLayer({
        stateDir,
        dispatched,
        launches: false,
        placement: {
          hereId: EnvironmentId.make("env-here"),
          remoteId,
          forwarded,
          busy: () => busy,
        },
      });
    const ticket = yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const request = {
        threadId,
        command: "true",
        cwd: stateDir,
        placement: "capacity" as const,
        memoryGiB: 6,
        executionMinutes: 5,
      };
      const first = yield* jobs.start(request);
      const cancelled = yield* jobs.start(request);
      yield* jobs.stop({ threadId, jobId: cancelled.jobId });
      yield* jobs.sweep;
      assert.deepEqual(forwarded, []);
      assert.equal(
        (yield* jobs.list({ jobId: first.jobId })).jobs[0]?.waitReason,
        "cluster_at_capacity",
      );
      return first;
    }).pipe(Effect.provide(layer()));
    busy = false;
    yield* TestClock.adjust("15 seconds");
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      yield* jobs.sweep;
      yield* jobs.sweep;
      assert.deepEqual(forwarded, [remoteId]);
      const rows = (yield* jobs.list({ statuses: ["running"] })).jobs;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.jobId, ticket.jobId);
      assert.isUndefined(rows[0]?.waitReason);
      assert.equal(
        JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(NodePath.dirname(ticket.outputPath), JOB_FILES.spec),
            "utf8",
          ),
        ).maxRunMs,
        300000,
      );
      assert.equal(dispatched.length, 0);
    }).pipe(Effect.provide(layer()));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
