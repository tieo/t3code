// oxlint-disable effecttsgo/node-builtin-import -- the job runner is launched detached and unreferenced, so it outlives this server.
// Commands an agent runs for this server rather than in its provider's own shell, so a T3
// restart neither kills them nor loses their result: each runs in a detached runner process
// (on systemd, in the agents slice that survives restarts), and the thread is woken once
// when it ends. Plain rows, not orchestration events: nothing replays them.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CommandId,
  MessageId,
  T3_JOB_DEFAULT_EXECUTION_MINUTES,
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
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as Notices from "../agenda/Notices.ts";
import * as OwnerContinuationEvents from "../agenda/OwnerContinuationEvents.ts";
import * as OwnerContinuations from "../agenda/OwnerContinuations.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { installAgendaJobs } from "../agenda/Changes.ts";
import { forkParked } from "../serverActivation.ts";
import {
  JOB_FILES,
  type JobRunnerRecord,
  type JobSpec,
  type JobStatus,
  processIdentity,
} from "./jobRunner.ts";

/** Output beyond this keeps its first and last halves; the wake quotes its end. */
const JOB_OUTPUT_CAP_BYTES = 8 * 1024 * 1024;
const SWEEP_INTERVAL = Duration.seconds(15);
/** A runner that never wrote its record by then did not start. */
const RUNNER_START_GRACE_MS = 60_000;
/** Past its limit plus this, a job whose runner never reported is ended by the server. */
const DEADLINE_GRACE_MS = 2 * 60_000;
/** Ended jobs keep their row and output this long, so a late read of the output still works. */
const RETENTION_MS = 7 * 24 * 60 * 60_000;
/** A wake that keeps failing is retried with doubling delays this many times, then given up. */
const MAX_WAKE_ATTEMPTS = 8;
const WAKE_RETRY_BASE_MS = 15_000;
const WAKE_RETRY_MAX_MS = 60 * 60_000;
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
  readonly unit: string | null;
  readonly state: JobState;
  readonly stop_reason: StopReason | null;
  readonly max_run_ms: number;
  readonly created_at: string;
  readonly ended_at: string | null;
  readonly exit_code: number | null;
  readonly wake: "pending" | "sent" | "none" | "failed";
  readonly wake_attempts: number;
  readonly receipt_only_on_success: number;
}

export interface JobsShape {
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly command: string;
    readonly cwd: string;
    readonly placement?: "local" | "capacity" | undefined;
    readonly memoryGiB?: number | undefined;
    readonly label?: string | undefined;
    readonly maxRunMinutes?: number | undefined;
    readonly executionMinutes?: number | undefined;
    readonly receiptOnlyOnSuccess?: boolean | undefined;
    readonly continuation?: OwnerContinuations.ContinuationRef | undefined;
  }) => Effect.Effect<
    {
      readonly jobId: T3JobId;
      readonly outputPath: string;
      readonly maxRunMinutes: number;
      readonly executionMinutes?: number;
    },
    JobsError
  >;
  /** Ends a running job without waking its thread. */
  readonly stop: (input: {
    readonly threadId: ThreadId | undefined;
    readonly jobId: T3JobId;
  }) => Effect.Effect<{ readonly state: "stopping" | "ended" }, JobsError>;
  /** One pass over running jobs, owed wakes and expired jobs; the layer runs it on a timer. */
  readonly sweep: Effect.Effect<void, JobsError>;
}

const unavailable = () =>
  Effect.fail(
    new JobsError({ reason: "launch", detail: "T3 jobs run only inside the T3 server." }),
  );

/** The server provides the real one; other hosts of the toolkit, such as tests, get refusals. */
export const Jobs = Context.Reference<JobsShape>("t3/jobs/Jobs", {
  defaultValue: () => ({ start: unavailable, stop: unavailable, sweep: Effect.void }),
});

const readJson = <A>(path: string): A | undefined => {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as A;
  } catch {
    return undefined;
  }
};

const pidExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Whether the recorded runner still runs. Linux compares the pid's start time and boot, so a pid
 * reused after a reboot or an OOM kill reads as gone at once. Elsewhere only the pid's existence
 * is known; a reused pid then holds the job until its deadline, and is never signalled.
 */
const runnerAlive = (runner: JobRunnerRecord) =>
  runner.identity === undefined
    ? pidExists(runner.pid)
    : processIdentity(runner.pid) === runner.identity;

const epochMillis = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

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

// Keep unfamiliar output and diagnostics in order, even when a test command exits successfully.
const successTail = (tail: string) => {
  const plain = tail.replaceAll(/\u001b\[[0-9;]*m/g, "");
  if (
    !plain.split("\n").some((line) => line.trim() === "check:changed summary") &&
    !/^ *Test Files +\d+ /m.test(plain)
  )
    return plain;
  const output: string[] = [];
  const passed: string[] = [];
  const flush = () => {
    if (passed.length) output.push(`Passed: ${passed.splice(0).join(", ")}`);
  };
  for (const line of plain.split("\n")) {
    const text = line.trim();
    const check =
      /^pass +([a-z0-9]+(?: [a-z0-9]+)*(?: \(\d+ (?:files?|packages?)\))?) +(?:[\d.]+s|cached)$/.exec(
        text,
      );
    if (check) {
      passed.push(check[1]!);
      continue;
    }
    flush();
    if (
      !text ||
      text === "check:changed summary" ||
      /^Start at +\d\d:\d\d:\d\d$/.test(text) ||
      /^gate elapsed seconds [\d.]+ exit 0$/.test(text)
    )
      continue;
    output.push(line);
  }
  flush();
  return output.join("\n");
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
  const tail =
    input.state === "exited" && input.exitCode === 0 ? successTail(input.tail) : input.tail;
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
    ...(tail.length === 0 ? [] : ["Last lines:", "```", tail, "```"]),
  ].join("\n");
};

// Shell wrappers, such as Claude Code's, run the agent's command through `eval '<command>'`.
const commandLabel = (command: string) => {
  const evaluated = /\beval '((?:[^']|'"'"')*)'/.exec(command)?.[1]?.replaceAll(`'"'"'`, "'");
  const text = (evaluated ?? command).replaceAll(/\s+/g, " ").trim();
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
};

const handedOverWakeText = (kept: Pick<AgentScope.HandedOverScope, "processes">) =>
  [
    "Background work this thread started before the T3 server restarted kept running through the restart, and has now ended. Its exit status is unknown, since its shell was not T3's child: judge the result from its output.",
    ...kept.processes.map((process) => {
      const tail = process.outputPath === undefined ? "" : outputTail(process.outputPath);
      return [
        `- ${commandLabel(process.command)}`,
        process.outputPath === undefined
          ? "  Output: not written to a file."
          : `  Output: ${process.outputPath}`,
        ...(tail.length === 0 ? [] : ["  Last lines:", tail.replace(/^/gm, "    ")]),
      ].join("\n");
    }),
  ].join("\n");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const agentScope = yield* AgentScope.AgentScope;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const jobsDir = NodePath.join(stateDir, "jobs");
  const self = yield* resolveSelfInvocation();
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const storageError = (operation: string) => (cause: unknown) =>
    new JobsError({ reason: "storage", detail: `Could not ${operation} T3 jobs.`, cause });

  // A fork-only table, kept out of the numbered migrations so upstream's numbering never collides.
  yield* Effect.all([
    sql`CREATE TABLE IF NOT EXISTS t3_jobs (
      job_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, label TEXT, command TEXT NOT NULL,
      cwd TEXT NOT NULL, dir TEXT NOT NULL, unit TEXT, state TEXT NOT NULL, stop_reason TEXT,
      max_run_ms INTEGER NOT NULL, created_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER,
      wake TEXT NOT NULL, wake_attempts INTEGER NOT NULL DEFAULT 0, wake_next_at TEXT
    )`,
    // The sweep reads running jobs and owed wakes, and expires ended jobs by their end.
    sql`CREATE INDEX IF NOT EXISTS t3_jobs_open_idx ON t3_jobs(state, wake)`,
    sql`CREATE INDEX IF NOT EXISTS t3_jobs_ended_idx ON t3_jobs(ended_at)`,
  ]).pipe(Effect.mapError(storageError("create the table for")));

  const columns = yield* sql<{ name: string }>`PRAGMA table_info(t3_jobs)`.pipe(
    Effect.mapError(storageError("inspect")),
  );
  if (!columns.some(({ name }) => name === "receipt_only_on_success")) {
    yield* sql`ALTER TABLE t3_jobs ADD COLUMN receipt_only_on_success INTEGER NOT NULL DEFAULT 0`.pipe(
      Effect.mapError(storageError("upgrade")),
    );
  }

  yield* OwnerContinuations.installOwnerContinuations(sql).pipe(
    Effect.mapError(storageError("install continuation bindings for")),
  );

  yield* OwnerContinuationEvents.installOwnerContinuationEvents(sql).pipe(
    Effect.mapError(storageError("install continuation events for")),
  );

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const infos = yield* Notices.Notices;
  yield* installAgendaJobs(sql).pipe(Effect.mapError(storageError("index Agenda jobs for")));
  // Reconcile on activation and transitions only. A failed projection must
  // never turn a successful launch into a retry of the command.
  let statusesPending = true;
  const refreshStatuses = Effect.gen(function* () {
    statusesPending = false;
    yield* infos.notifyAgenda();
  });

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
    const localHost = NodeOS.hostname().split(".")[0]!.toLowerCase();
    const queueHost = environment.T3CODE_JOB_REMOTE_QUEUE_HOST?.trim();
    const excludedHosts = [
      localHost,
      ...(environment.T3CODE_JOB_REMOTE_EXCLUDE_HOSTS?.split(",")
        .map((host) => host.trim())
        .filter(Boolean) ?? []),
    ];
    if (
      input.placement === "capacity" &&
      (platform !== "linux" ||
        queueHost === undefined ||
        !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(queueHost) ||
        queueHost.split(".")[0]!.toLowerCase() === localHost ||
        excludedHosts.includes(queueHost))
    ) {
      return yield* new JobsError({
        reason: "invalid",
        detail:
          "Capacity placement requires a Linux server with a trusted off-host T3CODE_JOB_REMOTE_QUEUE_HOST.",
      });
    }
    if (
      input.placement !== "capacity" &&
      (input.memoryGiB !== undefined || input.executionMinutes !== undefined)
    ) {
      return yield* new JobsError({
        reason: "invalid",
        detail: "memoryGiB and executionMinutes require capacity placement.",
      });
    }
    if (input.executionMinutes !== undefined && input.executionMinutes > maxRunMinutes) {
      return yield* new JobsError({
        reason: "invalid",
        detail: "executionMinutes must fit within the overall maxRunMinutes deadline.",
      });
    }
    const executionMinutes =
      input.placement === "capacity"
        ? (input.executionMinutes ?? Math.min(T3_JOB_DEFAULT_EXECUTION_MINUTES, maxRunMinutes))
        : undefined;
    const jobId = `t3job-${NodeCrypto.randomBytes(6).toString("hex")}` as T3JobId;
    const dir = NodePath.join(jobsDir, jobId);
    const spec: JobSpec = {
      platform,
      command: input.command,
      cwd: input.cwd,
      maxRunMs: maxRunMinutes * 60_000,
      outputCapBytes: JOB_OUTPUT_CAP_BYTES,
      ...(executionMinutes !== undefined && queueHost !== undefined
        ? {
            capacity: {
              queueHost,
              excludedHosts,
              memoryGiB: input.memoryGiB ?? 4,
              executionMinutes,
            },
          }
        : {}),
    };
    yield* Effect.try({
      try: () => writeSpec(dir, spec),
      catch: storageError("write the directory of"),
    });
    const env = { ...process.env, T3CODE_THREAD_ID: input.threadId, T3CODE_JOB_ID: jobId };
    // The agents slice outside the server's own scopes, which a restarted server leaves running.
    const launch = yield* agentScope.wrap({
      command: self.command,
      args: selfInvocationArgs(self, ["__job-runner", dir]),
      name: "job",
      env,
      survivesRestart: true,
    });
    const createdAt = yield* now;
    const insertJob =
      sql`INSERT INTO t3_jobs (job_id, thread_id, label, command, cwd, dir, unit, state,
        max_run_ms, created_at, wake, receipt_only_on_success)
      VALUES (${jobId}, ${input.threadId}, ${input.label ?? null}, ${input.command}, ${input.cwd},
        ${dir}, ${launch.unit ?? null}, 'running', ${spec.maxRunMs}, ${createdAt}, 'pending',
        ${input.receiptOnlyOnSuccess === true ? 1 : 0})`.pipe(
        Effect.mapError(storageError("record")),
      );
    const continuation = input.continuation;
    if (continuation === undefined) {
      yield* insertJob;
    } else {
      const recorded = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const bound = yield* OwnerContinuations.bindOwnerContinuationJob(
              sql,
              continuation,
              input.threadId,
              jobId,
            );
            if (bound) yield* insertJob;
            return bound;
          }),
        )
        .pipe(Effect.mapError(storageError("record the continuation for")));
      if (!recorded) {
        yield* Effect.try({
          try: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
          catch: storageError("remove the rejected job directory of"),
        });
        return yield* new JobsError({
          reason: "invalid",
          detail: "The continuation revision is no longer ready for this job's thread.",
        });
      }
    }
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
    yield* refreshStatuses;
    return {
      jobId,
      outputPath: NodePath.join(dir, JOB_FILES.output),
      maxRunMinutes,
      ...(executionMinutes === undefined ? {} : { executionMinutes }),
    };
  });

  const readJob = (jobId: string) =>
    sql<JobRow>`SELECT * FROM t3_jobs WHERE job_id = ${jobId}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(storageError("read")),
    );

  /**
   * Asks the runner to stop through a file it watches, and stops its systemd scope, which takes
   * every process in it. Neither signals a pid, which may belong to another process by now.
   */
  const requestStop = Effect.fn("Jobs.requestStop")(function* (row: JobRow) {
    yield* Effect.try({
      try: () => NodeFS.writeFileSync(NodePath.join(row.dir, JOB_FILES.stop), ""),
      catch: storageError("ask to stop"),
    });
    if (row.unit !== null) yield* agentScope.stop(row.unit);
  });

  const stop: JobsShape["stop"] = Effect.fn("Jobs.stop")(function* (input) {
    const row = yield* readJob(input.jobId);
    if (row === undefined || (input.threadId !== undefined && row.thread_id !== input.threadId))
      return yield* new JobsError({ reason: "not_found", detail: `No job ${input.jobId} here.` });
    // A job that already ended keeps its wake; the next sweep records and sends it.
    if (row.state !== "running" || NodeFS.existsSync(NodePath.join(row.dir, JOB_FILES.status)))
      return { state: "ended" as const };
    yield* sql`UPDATE t3_jobs SET stop_reason = 'agent', wake = 'none'
      WHERE job_id = ${row.job_id} AND state = 'running'`.pipe(
      Effect.mapError(storageError("update")),
    );
    yield* requestStop(row);
    return { state: "stopping" as const };
  });

  /**
   * A delegated task whose child waits on this job reports once the job can no longer wake the
   * child; a wake that is sent starts the child's turn that reports instead.
   */
  const releaseDelegatedTask = (row: JobRow) =>
    threads.recoverDelegatedTask(ThreadId.make(row.thread_id)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not settle the delegated task waiting on a T3 job", {
          jobId: row.job_id,
          threadId: row.thread_id,
          cause,
        }),
      ),
    );

  const finish = (
    row: JobRow,
    update: { state: JobState; exitCode: number | null; endedAt: string },
  ) =>
    sql`UPDATE t3_jobs SET state = ${update.state}, exit_code = ${update.exitCode},
        ended_at = ${update.endedAt},
        wake = CASE WHEN receipt_only_on_success = 1 AND ${update.state} = 'exited'
          THEN 'none' ELSE wake END
      WHERE job_id = ${row.job_id} AND state = 'running'`.pipe(
      Effect.mapError(storageError("update")),
      Effect.tap(() =>
        Effect.sync(() => {
          statusesPending = true;
        }),
      ),
      Effect.tap(() =>
        row.wake === "none" || (row.receipt_only_on_success === 1 && update.state === "exited")
          ? releaseDelegatedTask(row)
          : Effect.void,
      ),
    );

  const settleRunning = Effect.fn("Jobs.settleRunning")(function* (row: JobRow) {
    const statusPath = NodePath.join(row.dir, JOB_FILES.status);
    const status = readJson<JobStatus>(statusPath);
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
      runner === undefined ? nowMs - createdMs > RUNNER_START_GRACE_MS : !runnerAlive(runner);
    const pastDeadline = nowMs - createdMs > row.max_run_ms + DEADLINE_GRACE_MS;
    if (gone || pastDeadline) {
      if (!gone) yield* requestStop(row);
      // A dead runner can leave its command running in the scope, which systemd still knows as ours.
      else if (row.unit !== null) yield* agentScope.stop(row.unit);
      // The runner may have written its status since the read above; that status wins.
      if (NodeFS.existsSync(statusPath)) return;
      return yield* finish(row, { state: "lost", exitCode: null, endedAt: yield* now });
    }
    const thread = yield* projections
      .findThread(ThreadId.make(row.thread_id))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
      if (row.stop_reason === null)
        yield* sql`UPDATE t3_jobs SET stop_reason = 'thread_closed', wake = 'none'
          WHERE job_id = ${row.job_id} AND state = 'running'`.pipe(
          Effect.mapError(storageError("update")),
        );
      yield* requestStop(row);
    }
  });

  const dispatchWake = Effect.fn("Jobs.dispatchWake")(function* (row: JobRow) {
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
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) return;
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
  });

  const wake = Effect.fn("Jobs.wake")(function* (row: JobRow) {
    const sent = yield* Effect.exit(dispatchWake(row));
    if (sent._tag === "Success") {
      return yield* sql`UPDATE t3_jobs SET wake = 'sent' WHERE job_id = ${row.job_id}`.pipe(
        Effect.mapError(storageError("update")),
      );
    }
    const attempts = row.wake_attempts + 1;
    if (attempts >= MAX_WAKE_ATTEMPTS) {
      yield* sql`UPDATE t3_jobs SET wake = 'failed', wake_attempts = ${attempts}
        WHERE job_id = ${row.job_id}`.pipe(Effect.mapError(storageError("update")));
      yield* releaseDelegatedTask(row);
      // Reported once: the row leaves the owed wakes with this update.
      return yield* Effect.logError("Gave up waking a thread for its ended T3 job", {
        jobId: row.job_id,
        threadId: row.thread_id,
        attempts,
        cause: sent.cause,
      });
    }
    const delayMs = Math.min(WAKE_RETRY_BASE_MS * 2 ** (attempts - 1), WAKE_RETRY_MAX_MS);
    const nextAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { milliseconds: delayMs }));
    yield* sql`UPDATE t3_jobs SET wake_attempts = ${attempts}, wake_next_at = ${nextAt}
      WHERE job_id = ${row.job_id}`.pipe(Effect.mapError(storageError("update")));
  });

  /** Removes ended jobs past their retention, folder first so a failed removal keeps the row. */
  const prune = Effect.fn("Jobs.prune")(function* () {
    const cutoff = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { milliseconds: RETENTION_MS }),
    );
    const expired = yield* sql<Pick<JobRow, "job_id" | "dir">>`
      SELECT job_id, dir FROM t3_jobs
      WHERE ended_at < ${cutoff} AND state != 'running' AND wake != 'pending'`.pipe(
      Effect.mapError(storageError("read")),
    );
    for (const row of expired) {
      // Only ever a folder this service made under its own jobs directory.
      if (NodePath.dirname(row.dir) !== jobsDir) continue;
      yield* Effect.try({
        try: () => NodeFS.rmSync(row.dir, { recursive: true, force: true }),
        catch: storageError("remove the folder of"),
      });
      yield* sql`DELETE FROM t3_jobs WHERE job_id = ${row.job_id}`.pipe(
        Effect.mapError(storageError("remove")),
      );
    }
    if (expired.length) yield* infos.notifyAgenda();
  });

  /**
   * Background work an agent's CLI left running through a server restart: the thread is woken
   * once its scope empties. Its processes were not this server's children, so no exit status.
   */
  const handoverWakeFailures = new Map<string, number>();
  const settleHandedOver = Effect.fn("Jobs.settleHandedOver")(function* (
    kept: AgentScope.HandedOverScope,
  ) {
    const thread = yield* projections
      .findThread(ThreadId.make(kept.threadId))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null)
      return yield* agentScope.settleHandedOver(kept.unit, true);
    if (!kept.ended) return;
    const text = handedOverWakeText(kept);
    const sent = yield* Effect.exit(
      threads.dispatch({
        type: "message.dispatch",
        // The unit is unique per launch, so a second dispatch after a crash is a no-op.
        commandId: CommandId.make(`command:t3-handover:${kept.unit}`),
        threadId: thread.id,
        messageId: MessageId.make(`message:t3-handover:${kept.unit}`),
        text,
        attachments: [],
        notification: {
          source: { kind: "command" },
          outcome: "completed",
          summary: "Background work kept through the restart ended",
          detail: text,
        },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      }),
    );
    if (sent._tag === "Success") {
      handoverWakeFailures.delete(kept.unit);
      return yield* agentScope.settleHandedOver(kept.unit, false);
    }
    const failures = (handoverWakeFailures.get(kept.unit) ?? 0) + 1;
    handoverWakeFailures.set(kept.unit, failures);
    if (failures < MAX_WAKE_ATTEMPTS) return;
    handoverWakeFailures.delete(kept.unit);
    yield* agentScope.settleHandedOver(kept.unit, false);
    yield* Effect.logError("Gave up waking a thread for background work kept through a restart", {
      unit: kept.unit,
      threadId: kept.threadId,
      cause: sent.cause,
    });
  });

  const wakeOwnerContinuations = Effect.fn("Jobs.wakeOwnerContinuations")(function* () {
    const checkedAt = yield* now;
    const inputFor = (wake: OwnerContinuationEvents.WakingContinuation) => ({
      ownerThreadId: wake.ownerThreadId,
      terminalRunId: wake.terminalRunId,
      now: checkedAt,
    });
    const signals = yield* OwnerContinuationEvents.pendingOwnerContinuationSignals(sql);
    for (const signal of signals) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (signal.terminalRunId !== null) {
            const candidate = { ...signal, terminalRunId: signal.terminalRunId };
            yield* OwnerContinuations.queueOwnerContinuation(sql, candidate, inputFor(candidate));
          }
          yield* OwnerContinuationEvents.markOwnerContinuationSignalHandled(sql, signal);
        }),
      );
    }
    yield* OwnerContinuations.retryStartedRequests(sql, checkedAt);
    yield* OwnerContinuations.retryDirectAssignments(sql, checkedAt);
    const deliveries = yield* OwnerContinuationEvents.pendingOwnerContinuationDeliveries(
      sql,
      checkedAt,
    );
    for (const wake of deliveries) {
      const attempts = wake.attempts + 1;
      if (!(yield* OwnerContinuations.isOwnerContinuationAdmissible(sql, wake, inputFor(wake)))) {
        yield* OwnerContinuationEvents.recordOwnerContinuationDelivery(
          sql,
          wake,
          "stale",
          attempts,
        );
        continue;
      }
      const digest = NodeCrypto.createHash("sha256")
        .update(`${wake.revision}:${wake.requestId}`)
        .digest("hex");
      const summary = `Continue Agenda request ${wake.requestId} at revision ${wake.revision}.`;
      const text = `${summary} Authorized milestone: ${wake.milestone} ${wake.artifactRef}. Approval evidence: message ${wake.approvalMessageId} in thread ${wake.approvalThreadId}.`;
      const sent = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:owner-continuation:${digest}`),
          messageId: MessageId.make(`message:owner-continuation:${digest}`),
          threadId: wake.ownerThreadId,
          text,
          attachments: [],
          notification: {
            source: {
              kind: "monitor",
              ownerContinuation: {
                requestId: wake.requestId,
                revision: wake.revision,
                terminalRunId: wake.terminalRunId,
              },
            },
            outcome: "completed",
            summary,
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(Effect.result);
      if (sent._tag === "Success") {
        yield* OwnerContinuationEvents.recordOwnerContinuationDelivery(sql, wake, "sent", attempts);
      } else if (attempts >= MAX_WAKE_ATTEMPTS) {
        yield* OwnerContinuationEvents.recordOwnerContinuationDelivery(
          sql,
          wake,
          "exhausted",
          attempts,
        );
        yield* Effect.logError("Could not deliver the authorized request continuation", {
          requestId: wake.requestId,
          revision: wake.revision,
          ownerThreadId: wake.ownerThreadId,
          cause: sent.failure,
        });
      } else {
        const delay = Math.min(WAKE_RETRY_MAX_MS, WAKE_RETRY_BASE_MS * 2 ** (attempts - 1));
        const retryAt = DateTime.formatIso(
          DateTime.add(yield* DateTime.now, { milliseconds: delay }),
        );
        yield* OwnerContinuationEvents.recordOwnerContinuationDelivery(
          sql,
          wake,
          "retry",
          attempts,
          retryAt,
        );
      }
    }
  });

  // One sweep at a time: a timed sweep beside another would send one job's wake twice.
  const sweepLock = Semaphore.makeUnsafe(1);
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
    if (statusesPending) yield* refreshStatuses;
    const owed = yield* sql<JobRow>`
      SELECT * FROM t3_jobs WHERE state != 'running' AND wake = 'pending'
        AND (wake_next_at IS NULL OR wake_next_at <= ${yield* now})`.pipe(
      Effect.mapError(storageError("read")),
    );
    yield* Effect.forEach(owed, (row) =>
      wake(row).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not record a T3 job's wake", {
            jobId: row.job_id,
            error: error.message,
          }),
        ),
      ),
    );
    yield* Effect.forEach(yield* agentScope.handedOver, (kept) =>
      settleHandedOver(kept).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not check background work kept through a restart", {
            unit: kept.unit,
            error: error.message,
          }),
        ),
      ),
    );
    yield* wakeOwnerContinuations().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not process owner continuations", { cause }),
      ),
    );
    yield* prune();
  }).pipe(sweepLock.withPermits(1), Effect.withSpan("Jobs.sweep"));

  yield* sweep.pipe(
    Effect.catch((error) => Effect.logWarning("T3 job sweep failed", { error: error.message })),
    Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
    forkParked,
  );

  return { start, stop, sweep } satisfies JobsShape;
});

export const layer = Layer.effect(Jobs, make);
