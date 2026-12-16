// @effect-diagnostics nodeBuiltinImport:off -- the job runner is a real process writing real files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as InfoItems from "../infoItems/InfoItems.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as Jobs from "./Jobs.ts";
import { CappedOutput, JOB_FILES, runJob, windowsTreeKill } from "./jobRunner.ts";
import { decodeToolchainReceipt, type ToolchainReceipt } from "./toolchainReceipt.ts";

const threadId = ThreadId.make("thread:jobs");
const runnerUrl = NodeURL.pathToFileURL(NodePath.join(import.meta.dirname, "jobRunner.ts")).href;

const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-jobs-"));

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
}) =>
  Jobs.layer.pipe(
    Layer.provideMerge(InfoItems.layerProvided),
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
    const start = (command: string, receiptOnlyOnSuccess?: boolean) =>
      Effect.scoped(
        Effect.gen(function* () {
          const jobs = Context.get(
            yield* Layer.build(jobsLayer({ stateDir, dispatched })),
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
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched })));
    assert.lengthOf(dispatched, 2);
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
  "tracks labeled work across restart without replacing manual status or waking for status",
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
        assert.deepEqual(yield* active, [{ text: "Build" }]);
        return [one, two] as const;
      }).pipe(Effect.provide(layer));
      const finish = (outputPath: string, exitCode: number) =>
        NodeFS.writeFileSync(
          NodePath.join(NodePath.dirname(outputPath), JOB_FILES.status),
          JSON.stringify({
            endedAt: "1970-01-01T00:00:00.000Z",
            exitCode,
            stopped: false,
            timedOut: false,
          }),
        );
      finish(first.outputPath, 0);
      yield* Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        yield* jobs.sweep;
        assert.deepEqual(yield* active, [{ text: "Test" }]);
        const infos = yield* InfoItems.InfoItems;
        const repeated = yield* infos.tell({
          threadId,
          input: { kind: "status", text: "Test", eta: "2099-01-01T00:00:00.000Z" },
        });
        assert.equal(repeated.itemId, "info:job:" + second.jobId);
        assert.isUndefined(repeated.eta);
        yield* infos.tell({ threadId, input: { kind: "status", text: "Deployment" } });
        yield* jobs.start({ threadId, command: "true", cwd: stateDir, label: "More work" });
        finish(second.outputPath, 1);
        yield* jobs.sweep;
        yield* jobs.sweep;
        assert.deepEqual(yield* active, [{ text: "Deployment" }]);
        assert.lengthOf(dispatched, 2);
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

const toolchain = { preset: "workspace", attempt: "a".repeat(32) };
const toolchainReceipt: ToolchainReceipt = {
  ...toolchain,
  version: 1,
  status: "ready",
  worker: "build-host",
  cwd: "/tmp/staged",
  presetRevision: "r1",
  gitRevision: "b".repeat(40),
  manifestSha256: "c".repeat(64),
  tools: [{ name: "pnpm", version: "12.26.0", provenance: "project" }],
  error: null,
};

const receiptLine = (receipt: unknown) => `${JSON.stringify(receipt)}\n`;

it.live("reports an unverified toolchain even for a receipt-only successful command", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    try {
      yield* Effect.gen(function* () {
        const jobs = yield* Jobs.Jobs;
        const started = yield* jobs.start({
          threadId,
          command: "true",
          cwd: stateDir,
          toolchainPreset: "workspace",
          receiptOnlyOnSuccess: true,
        });
        const dir = NodePath.dirname(started.outputPath);
        const spec = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, JOB_FILES.spec), "utf8"));
        assert.match(spec.toolchain.attempt, /^[a-f0-9]{32}$/u);
        NodeFS.writeFileSync(
          NodePath.join(dir, JOB_FILES.status),
          JSON.stringify({
            exitCode: 0,
            endedAt: DateTime.formatIso(yield* DateTime.now),
            toolchainState: "missing",
          }),
        );
        yield* jobs.sweep;
      }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched, launches: false })));
      const wake = dispatched[0];
      assert.equal(wake?.type, "message.dispatch");
      if (wake?.type === "message.dispatch") {
        assert.include(wake.text, "finished with exit code 0");
        assert.include(wake.text, "Toolchain workspace preparation unverified (missing receipt).");
      }
    } finally {
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    }
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("accepts only a single bounded receipt bound to this attempt", () => {
  const ready = Buffer.from(receiptLine(toolchainReceipt));
  assert.deepEqual(decodeToolchainReceipt(ready, toolchain), toolchainReceipt);
  assert.isUndefined(decodeToolchainReceipt(ready, { ...toolchain, attempt: "b".repeat(32) }));
  assert.isUndefined(decodeToolchainReceipt(Buffer.concat([ready, ready]), toolchain));
  assert.isUndefined(decodeToolchainReceipt(Buffer.alloc(8193, 10), toolchain));
  assert.isUndefined(
    decodeToolchainReceipt(
      Buffer.from(receiptLine({ ...toolchainReceipt, PATH: "private" })),
      toolchain,
    ),
  );
  const rejected: ToolchainReceipt = {
    ...toolchainReceipt,
    status: "rejected",
    error: { code: "version_mismatch", message: "Expected the project version." },
  };
  assert.deepEqual(decodeToolchainReceipt(Buffer.from(receiptLine(rejected)), toolchain), rejected);
});

it.skipIf(NodePath.sep !== "/")("keeps a capacity preparation receipt off workload output", () => {
  const dir = tempDir();
  try {
    NodeChildProcess.execFileSync("git", ["init", "--quiet", dir]);
    NodeFS.writeFileSync(
      NodePath.join(dir, "heavy-host"),
      [
        `#!${process.execPath}`,
        "const args = process.argv.slice(2);",
        "const required = args.indexOf('--require-command');",
        'console.log(required >= 0 && args[required + 1] === "t3-toolchain" ? "build-host" : "no-toolchain-host");',
      ].join("\n"),
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, "remote-run"),
      [
        `#!${process.execPath}`,
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        "const read = (flag) => args[args.indexOf(flag) + 1];",
        "if (read('--host') !== 'build-host') process.exit(2);",
        "if (!args.includes('--toolchain') || !args.includes('--toolchain-receipt-fd')) process.exit(2);",
        `const receipt = ${JSON.stringify(toolchainReceipt)};`,
        "receipt.preset = read('--toolchain');",
        "receipt.attempt = read('--toolchain-attempt');",
        "const fd = Number(read('--toolchain-receipt-fd'));",
        'fs.writeFileSync(fd, JSON.stringify(receipt) + "\\n");',
        "fs.closeSync(fd);",
        "console.log('workload output');",
        "process.exitCode = 7;",
      ].join("\n"),
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, JOB_FILES.spec),
      JSON.stringify({
        platform: "linux",
        command: "workload",
        cwd: dir,
        maxRunMs: 10000,
        outputCapBytes: 1024,
        toolchain,
        capacity: { queueHost: "build-host", excludedHosts: [], memoryGiB: 4 },
      }),
    );
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { runJob } = await import(${JSON.stringify(runnerUrl)}); await runJob(${JSON.stringify(dir)});`,
      ],
      { env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` }, timeout: 15000 },
    );
    assert.deepEqual(
      JSON.parse(NodeFS.readFileSync(NodePath.join(dir, JOB_FILES.toolchain), "utf8")),
      toolchainReceipt,
    );
    assert.equal(
      NodeFS.readFileSync(NodePath.join(dir, JOB_FILES.output), "utf8"),
      "workload output\n",
    );
    const status = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, JOB_FILES.status), "utf8"));
    assert.equal(status.toolchainState, "ready");
    assert.equal(status.exitCode, 7);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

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
        jobsLayer({ stateDir, dispatched, unit: "t3code-job-0123abcd.scope", stoppedUnits }),
      ),
    );
    assert.deepEqual(stoppedUnits, ["t3code-job-0123abcd.scope"]);
    assert.lengthOf(dispatched, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("keeps the wake of a job that ended just before its stop arrived", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const started = yield* jobs.start({ threadId, command: "echo done", cwd: stateDir });
      yield* fileWritten(NodePath.dirname(started.outputPath), JOB_FILES.status);
      assert.deepEqual(yield* jobs.stop({ threadId, jobId: started.jobId }), { state: "ended" });
      yield* jobs.sweep;
    }).pipe(Effect.provide(jobsLayer({ stateDir, dispatched })));
    assert.lengthOf(dispatched, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.live("removes ended jobs and their folders after seven days", () =>
  Effect.gen(function* () {
    const stateDir = tempDir();
    const dispatched: Array<Dispatched> = [];
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const jobs = yield* Jobs.Jobs;
      const old = yield* jobs.start({ threadId, command: "true", cwd: stateDir });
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
      Effect.provide(jobsLayer({ stateDir, dispatched, launches: false, dispatchFails: true })),
    );
    assert.lengthOf(dispatched, 8);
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
