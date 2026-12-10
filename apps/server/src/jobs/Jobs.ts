// @effect-diagnostics nodeBuiltinImport:off -- the job runner is launched detached and unreferenced, so it outlives this server.
// Commands an agent runs for this server rather than in its provider's own shell, so a T3
// restart neither kills them nor loses their result: each runs in a detached runner process
// (on systemd, in the agents slice that survives restarts), and the thread is woken once
// when it ends. Plain rows, not orchestration events: nothing replays them.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  CommandId,
  MessageId,
  T3_JOB_DEFAULT_MAX_RUN_MINUTES,
  type T3JobId,
  ThreadId,
} from "@t3tools/contracts";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { JOB_FILES, type JobRunnerRecord, type JobSpec, type JobStatus } from "./jobRunner.ts";

/** Output beyond this keeps its first and last halves; the wake quotes its end. */
const JOB_OUTPUT_CAP_BYTES = 8 * 1024 * 1024;
const SWEEP_INTERVAL = Duration.seconds(15);
/** A runner that never wrote its record by then did not start. */
const RUNNER_START_GRACE_MS = 60_000;
/** Past its limit plus this, a job whose runner never reported is ended by the server. */
const DEADLINE_GRACE_MS = 2 * 60_000;
const WAKE_TAIL_LINES = 20;
const WAKE_TAIL_CHARS = 2_000;

export type JobState = "running" | "exited" | "failed" | "timed_out" | "stopped" | "lost";
/** Why a job was stopped; only a job that ended by itself, or by its limit, wakes its thread. */
type StopReason = "agent" | "thread_closed";

export class JobsError extends Schema.TaggedError<JobsError>()("JobsError", {
  reason: Schema.Literals(["not_found", "invalid", "launch", "storage"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

interface JobRow {
  readonly job_id: string;
  readonly thread_id: string;
  readonly label: string | null;
  readonly command: string;
  readonly cwd: string;
  readonly dir: string;
  readonly state: JobState;
  readonly stop_reason: StopReason | null;
  readonly max_run_ms: number;
  readonly created_at: string;
  readonly ended_at: string | null;
  readonly exit_code: number | null;
  readonly wake: "pending" | "sent" | "none";
}

export interface JobsShape {
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly command: string;
    readonly cwd: string;
    readonly label?: string | undefined;
    readonly maxRunMinutes?: number | undefined;
  }) => Effect.Effect<
    { readonly jobId: T3JobId; readonly outputPath: string; readonly maxRunMinutes: number },
    JobsError
  >;
  /** Ends a running job without waking its thread. */
  readonly stop: (input: {
    readonly threadId: ThreadId | undefined;
    readonly jobId: T3JobId;
  }) => Effect.Effect<{ readonly state: "stopping" | "ended" }, JobsError>;
  /** The given ids that are this thread's jobs; every job wakes its thread once when it ends. */
  readonly matchThreadJobs: (input: {
    readonly threadId: ThreadId;
    readonly ids: ReadonlyArray<string>;
  }) => Effect.Effect<ReadonlyArray<string>, JobsError>;
  /** One pass over running jobs and owed wakes; the layer runs it on a timer. */
  readonly sweep: Effect.Effect<void, JobsError>;
}

const unavailable = () =>
  Effect.fail(
    new JobsError({ reason: "launch", detail: "T3 jobs run only inside the T3 server." }),
  );

/** The server provides the real one; other hosts of the toolkit, such as tests, get refusals. */
export const Jobs = Context.Reference<JobsShape>("t3/jobs/Jobs", {
  defaultValue: () => ({
    start: unavailable,
    stop: unavailable,
    matchThreadJobs: () => Effect.succeed([]),
    sweep: Effect.void,
  }),
});

const readJson = <A>(path: string): A | undefined => {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as A;
  } catch {
    return undefined;
  }
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: a process of another user holds the pid now, so the runner is gone.
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH" && code !== "EPERM";
  }
};

const epochMillis = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {}
};

/** The output's last lines, bounded, for the wake message. */
const outputTail = (outputPath: string): string => {
  let text: string;
  try {
    const fd = NodeFS.openSync(outputPath, "r");
    try {
      const size = NodeFS.fstatSync(fd).size;
      const length = Math.min(size, WAKE_TAIL_CHARS * 4);
      const buffer = Buffer.alloc(length);
      NodeFS.readSync(fd, buffer, 0, length, size - length);
      text = buffer.toString("utf8");
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return "";
  }
  const lines = text.replace(/\s+$/, "").split("\n").slice(-WAKE_TAIL_LINES).join("\n");
  return lines.length > WAKE_TAIL_CHARS ? lines.slice(lines.length - WAKE_TAIL_CHARS) : lines;
};

const writeSpec = (dir: string, spec: JobSpec) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, JOB_FILES.spec), JSON.stringify(spec));
};

const formatDuration = (ms: number) => {
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds}s`;
};

/** The thread's one message when its job ends. */
const jobWakeText = (input: {
  readonly jobId: string;
  readonly label: string | null;
  readonly state: JobState;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputPath: string;
  readonly tail: string;
}) => {
  const name = input.label === null ? input.jobId : `${input.label} (${input.jobId})`;
  const how =
    input.state === "exited"
      ? "finished with exit code 0"
      : input.state === "failed"
        ? input.exitCode === null
          ? "failed"
          : `failed with exit code ${input.exitCode}`
        : input.state === "timed_out"
          ? "was stopped at its time limit"
          : input.state === "stopped"
            ? "was stopped from outside T3"
            : "ended without reporting its result (its runner died, for example in an out-of-memory kill or a reboot)";
  return [
    `T3 job ${name} ${how} after ${formatDuration(input.durationMs)}. Full output: ${input.outputPath}`,
    ...(input.tail.length === 0 ? [] : ["Last lines:", "```", input.tail, "```"]),
  ].join("\n");
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const agentScope = yield* AgentScope.AgentScope;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const jobsDir = NodePath.join(stateDir, "jobs");
  const self = yield* resolveSelfInvocation();
  const platform = yield* HostProcess.Platform;
  const storageError = (operation: string) => (cause: unknown) =>
    new JobsError({ reason: "storage", detail: `Could not ${operation} T3 jobs.`, cause });

  // A fork-only table, kept out of the numbered migrations so upstream's numbering never collides.
  yield* Effect.all([
    sql`CREATE TABLE IF NOT EXISTS t3_jobs (
      job_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, label TEXT, command TEXT NOT NULL,
      cwd TEXT NOT NULL, dir TEXT NOT NULL, state TEXT NOT NULL, stop_reason TEXT,
      max_run_ms INTEGER NOT NULL, created_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER,
      wake TEXT NOT NULL
    )`,
    sql`CREATE INDEX IF NOT EXISTS t3_jobs_open_idx ON t3_jobs(state, wake)`,
  ]).pipe(Effect.mapError(storageError("create the table for")));

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const start: JobsShape["start"] = Effect.fn("Jobs.start")(function* (input) {
    if (
      !NodePath.isAbsolute(input.cwd) ||
      !NodeFS.statSync(input.cwd, { throwIfNoEntry: false })?.isDirectory()
    )
      return yield* new JobsError({
        reason: "invalid",
        detail: `cwd must be an existing absolute directory; ${input.cwd} is not.`,
      });
    const thread = yield* projections
      .findThread(input.threadId)
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null)
      return yield* new JobsError({
        reason: "invalid",
        detail: `Thread ${input.threadId} does not exist or is archived, so nothing would read the job's result.`,
      });
    const maxRunMinutes = input.maxRunMinutes ?? T3_JOB_DEFAULT_MAX_RUN_MINUTES;
    const jobId = `t3job-${NodeCrypto.randomBytes(6).toString("hex")}` as T3JobId;
    const dir = NodePath.join(jobsDir, jobId);
    const spec: JobSpec = {
      platform,
      command: input.command,
      cwd: input.cwd,
      maxRunMs: maxRunMinutes * 60_000,
      outputCapBytes: JOB_OUTPUT_CAP_BYTES,
    };
    writeSpec(dir, spec);
    yield* sql`INSERT INTO t3_jobs (job_id, thread_id, label, command, cwd, dir, state,
        max_run_ms, created_at, wake)
      VALUES (${jobId}, ${input.threadId}, ${input.label ?? null}, ${input.command}, ${input.cwd},
        ${dir}, 'running', ${spec.maxRunMs}, ${yield* now}, 'pending')`.pipe(
      Effect.mapError(storageError("record")),
    );
    const env = { ...process.env, T3CODE_THREAD_ID: input.threadId, T3CODE_JOB_ID: jobId };
    // The agents slice outside the server's own scopes, which a restarted server leaves running.
    const launch = yield* agentScope.wrap({
      command: self.command,
      args: selfInvocationArgs(self, ["__job-runner", dir]),
      name: "job",
      env,
      survivesRestart: true,
    });
    yield* Effect.try({
      try: () => {
        const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
          cwd: dir,
          env,
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.on("error", () => {});
        child.unref();
      },
      catch: (cause) =>
        new JobsError({ reason: "launch", detail: "Could not start the job's runner.", cause }),
    }).pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          yield* sql`UPDATE t3_jobs SET state = 'lost', wake = 'none', ended_at = ${yield* now}
            WHERE job_id = ${jobId}`;
        }).pipe(Effect.ignore),
      ),
    );
    return { jobId, outputPath: NodePath.join(dir, JOB_FILES.output), maxRunMinutes };
  });

  const readJob = (jobId: string) =>
    sql<JobRow>`SELECT * FROM t3_jobs WHERE job_id = ${jobId}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(storageError("read")),
    );

  const signalRunner = (row: JobRow, name: NodeJS.Signals) => {
    const runner = readJson<JobRunnerRecord>(NodePath.join(row.dir, JOB_FILES.runner));
    if (runner !== undefined && isAlive(runner.pid)) signal(runner.pid, name);
  };

  const stop: JobsShape["stop"] = Effect.fn("Jobs.stop")(function* (input) {
    const row = yield* readJob(input.jobId);
    if (row === undefined || (input.threadId !== undefined && row.thread_id !== input.threadId))
      return yield* new JobsError({ reason: "not_found", detail: `No job ${input.jobId} here.` });
    if (row.state !== "running") return { state: "ended" as const };
    yield* sql`UPDATE t3_jobs SET stop_reason = 'agent', wake = 'none' WHERE job_id = ${row.job_id}`.pipe(
      Effect.mapError(storageError("update")),
    );
    signalRunner(row, "SIGTERM");
    return { state: "stopping" as const };
  });

  const matchThreadJobs: JobsShape["matchThreadJobs"] = Effect.fn("Jobs.matchThreadJobs")(
    function* ({ threadId, ids }) {
      const jobIds = ids.filter((id) => id.startsWith("t3job-"));
      if (jobIds.length === 0) return [];
      const rows = yield* sql<{ readonly job_id: string }>`
        SELECT job_id FROM t3_jobs WHERE thread_id = ${threadId} AND job_id IN ${sql.in(jobIds)}`.pipe(
        Effect.mapError(storageError("read")),
      );
      return rows.map((row) => row.job_id);
    },
  );

  const finish = (
    row: JobRow,
    update: { state: JobState; exitCode: number | null; endedAt: string },
  ) =>
    sql`UPDATE t3_jobs SET state = ${update.state}, exit_code = ${update.exitCode},
        ended_at = ${update.endedAt}
      WHERE job_id = ${row.job_id} AND state = 'running'`.pipe(
      Effect.mapError(storageError("update")),
    );

  const settleRunning = Effect.fn("Jobs.settleRunning")(function* (row: JobRow) {
    const status = readJson<JobStatus>(NodePath.join(row.dir, JOB_FILES.status));
    if (status !== undefined) {
      const state: JobState = status.stopped
        ? "stopped"
        : status.timedOut
          ? "timed_out"
          : status.exitCode === 0
            ? "exited"
            : "failed";
      return yield* finish(row, { state, exitCode: status.exitCode, endedAt: status.endedAt });
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const createdMs = epochMillis(row.created_at);
    const runner = readJson<JobRunnerRecord>(NodePath.join(row.dir, JOB_FILES.runner));
    const gone =
      runner === undefined ? nowMs - createdMs > RUNNER_START_GRACE_MS : !isAlive(runner.pid);
    // A reused pid can look alive; the deadline still ends such a job.
    const pastDeadline = nowMs - createdMs > row.max_run_ms + DEADLINE_GRACE_MS;
    if (pastDeadline && runner !== undefined && !gone) signal(runner.pid, "SIGKILL");
    if (gone || pastDeadline) {
      // A status written between the read above and now wins next sweep only if still running.
      if (NodeFS.existsSync(NodePath.join(row.dir, JOB_FILES.status))) return;
      return yield* finish(row, { state: "lost", exitCode: null, endedAt: yield* now });
    }
    const thread = yield* projections
      .findThread(ThreadId.make(row.thread_id))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
      if (row.stop_reason === null)
        yield* sql`UPDATE t3_jobs SET stop_reason = 'thread_closed', wake = 'none'
          WHERE job_id = ${row.job_id}`.pipe(Effect.mapError(storageError("update")));
      signalRunner(row, "SIGTERM");
    }
  });

  const wake = Effect.fn("Jobs.wake")(function* (row: JobRow) {
    const outputPath = NodePath.join(row.dir, JOB_FILES.output);
    const text = jobWakeText({
      jobId: row.job_id,
      label: row.label,
      state: row.state,
      exitCode: row.exit_code,
      durationMs: epochMillis(row.ended_at ?? row.created_at) - epochMillis(row.created_at),
      outputPath,
      tail: outputTail(outputPath),
    });
    const thread = yield* projections
      .findThread(ThreadId.make(row.thread_id))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread !== null && thread.deletedAt === null && thread.archivedAt === null) {
      // The command id makes a second dispatch after a crash between here and the update a no-op.
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:t3-job:${row.job_id}`),
          threadId: thread.id,
          messageId: MessageId.make(`message:t3-job:${row.job_id}`),
          text,
          attachments: [],
          notification: {
            source: { kind: "command" },
            outcome: row.state === "exited" ? "completed" : "failed",
            summary: `T3 job ${row.label ?? row.job_id} ended`,
            detail: text,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new JobsError({
                reason: "storage",
                detail: `Could not wake thread ${row.thread_id} for job ${row.job_id}.`,
                cause,
              }),
          ),
        );
    }
    yield* sql`UPDATE t3_jobs SET wake = 'sent' WHERE job_id = ${row.job_id}`.pipe(
      Effect.mapError(storageError("update")),
    );
  });

  const sweep: JobsShape["sweep"] = Effect.gen(function* () {
    const running = yield* sql<JobRow>`SELECT * FROM t3_jobs WHERE state = 'running'`.pipe(
      Effect.mapError(storageError("read")),
    );
    yield* Effect.forEach(running, (row) =>
      settleRunning(row).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not check a T3 job", {
            jobId: row.job_id,
            error: error.message,
          }),
        ),
      ),
    );
    const owed = yield* sql<JobRow>`
      SELECT * FROM t3_jobs WHERE state != 'running' AND wake = 'pending'`.pipe(
      Effect.mapError(storageError("read")),
    );
    yield* Effect.forEach(owed, (row) =>
      wake(row).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not wake a thread for its T3 job", {
            jobId: row.job_id,
            error: error.message,
          }),
        ),
      ),
    );
  }).pipe(Effect.withSpan("Jobs.sweep"));

  yield* sweep.pipe(
    Effect.catch((error) => Effect.logWarning("T3 job sweep failed", { error: error.message })),
    Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
    Effect.forkScoped,
  );

  return { start, stop, matchThreadJobs, sweep } satisfies JobsShape;
});

export const layer = Layer.effect(Jobs, make);
