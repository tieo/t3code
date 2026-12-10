// @effect-diagnostics nodeBuiltinImport:off -- the job runner is a real process writing real files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Jobs from "./Jobs.ts";
import { CappedOutput, JOB_FILES, runJob } from "./jobRunner.ts";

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
}) =>
  Jobs.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, { stateDir: input.stateDir } as never),
        NodeServices.layer,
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
            Effect.sync(() => {
              input.dispatched.push(command);
              return {} as never;
            }),
        }),
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ args }) =>
            Effect.succeed({
              command: process.execPath,
              args: [
                "--input-type=module",
                "-e",
                `const m = await import(${JSON.stringify(runnerUrl)}); await m.runJobRunnerCli([${JSON.stringify(args.at(-1))}]);`,
              ],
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
        command: "echo first; echo tests failed; exit 3",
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
    assert.include(wake.text, "tests failed");
    assert.equal(wake.notification?.outcome, "failed");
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
        return yield* jobs.start({ threadId, command: "sleep 1; echo done", cwd: stateDir });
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
    if (wake.type === "message.dispatch") assert.include(wake.text, "finished with exit code 0");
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
