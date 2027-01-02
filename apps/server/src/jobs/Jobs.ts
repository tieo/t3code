// oxlint-disable effecttsgo/node-builtin-import -- the job runner is launched detached and unreferenced, so it outlives this server.
// Commands an agent runs for this server rather than in its provider's own shell, so a T3
// restart neither kills them nor loses their result: each runs in a detached runner process
// (on systemd, in the agents slice that survives restarts), and the thread is woken once
// when it ends. Plain rows, not orchestration events: nothing replays them.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { scrubSecrets } from "../redact/secretGuard.ts";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ThreadTendingGuard } from "../orchestration-v2/ThreadTendingState.ts";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ClusterScheduler from "../scheduling/ClusterSchedulerTag.ts";
import { forkParked } from "../serverActivation.ts";
import { withJobRegistration } from "../workspace/workspaceLease.ts";
import {
  JOB_FILES,
  type JobLaunchFailure,
  type JobRunnerRecord,
  type JobSpec,
  type JobStatus,
  processIdentity,
} from "./jobRunner.ts";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpJobListInput,
  OrchestratorMcpJobListResult,
  OrchestratorMcpJobStopInput,
  OrchestratorMcpJobStopResult,
  OrchestratorMcpJobStartInput,
  OrchestratorMcpJobStartResult,
  T3_JOB_DEFAULT_EXECUTION_MINUTES,
  T3_JOB_DEFAULT_MAX_RUN_MINUTES,
  type T3JobId,
  type ThreadTendingObservation,
} from "@t3tools/contracts/orchestratorMcp";

/** Output beyond this keeps its first and last halves; the wake quotes its end. */
const JOB_OUTPUT_CAP_BYTES = 8 * 1024 * 1024;
const SWEEP_INTERVAL = Duration.seconds(15);
/** A runner that never wrote its record by then did not start. */
const RUNNER_START_GRACE_MS = 60_000;
/** A refused launch (for example a frozen slice) is retried at most this often per job. */
const RUNNER_RELAUNCH_INTERVAL_MS = 30_000;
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

export type JobState =
  | "queued"
  | "running"
  | "exited"
  | "failed"
  | "timed_out"
  | "stopped"
  | "lost";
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
  readonly remote_owner: number;
  readonly worker_environment_id: string | null;
  readonly worker_output_path: string | null;
  readonly worker_job_id: string | null;
  readonly capacity_json: string | null;
  readonly wait_reason: string | null;
  readonly retry_at: string | null;
}

interface CapacityWait {
  readonly memoryGiB: number;
  readonly executionMinutes: number;
  readonly thread?: McpInvocationContext.McpThreadCaller | undefined;
  readonly linkedEnvironments?: boolean | undefined;
  readonly runtimeModeCeiling?: McpInvocationContext.McpInvocationScope["runtimeModeCeiling"];
}

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const encodeCapacityWait = Schema.encodeEffect(UnknownJson);
const decodeCapacityWait = Schema.decodeUnknownEffect(UnknownJson);

interface ListedJob {
  readonly waitReason?: string;
  readonly retryAt?: string;
  readonly jobId: T3JobId;
  readonly label: string | null;
  readonly threadId: ThreadId;
  readonly status: JobState;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly exitCode: number | null;
  readonly outputPath: string;
}

export interface JobsShape {
  readonly releases?: Stream.Stream<ThreadId>;
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly command: string;
    readonly cwd: string;
    readonly placement?: "local" | "capacity" | undefined;
    readonly memoryGiB?: number | undefined;
    readonly label?: string | undefined;
    readonly maxRunMinutes?: number | undefined;
    readonly executionMinutes?: number | undefined;
    // Undefined keeps only a receipt on success; failure always wakes.
    // False keeps the success wake for a job whose completion resumes work.
    readonly receiptOnlyOnSuccess?: boolean | undefined;
    readonly scope?: McpInvocationContext.McpInvocationScope | undefined;
    readonly allowRemoteCaller?: boolean | undefined;
  }) => Effect.Effect<
    {
      readonly jobId: T3JobId;
      readonly outputPath: string;
      readonly maxRunMinutes: number;
      readonly executionMinutes?: number;
      readonly environmentId?: EnvironmentId;
    },
    JobsError
  >;
  /** Lists active and recent jobs, running first and newest first within each group. */
  readonly list: (input?: {
    readonly jobId?: T3JobId | undefined;
    readonly threadId?: ThreadId | undefined;
    readonly statuses?: ReadonlyArray<JobState> | undefined;
    readonly limit?: number | undefined;
  }) => Effect.Effect<{ readonly jobs: ReadonlyArray<ListedJob> }, JobsError>;
  /** Ends a running job without waking its thread. */
  readonly stop: (input: {
    readonly threadId: ThreadId | undefined;
    readonly jobId: T3JobId;
  }) => Effect.Effect<{ readonly state: "stopping" | "ended" }, JobsError>;
  readonly resumeFromReceipt: (input: {
    readonly threadId: ThreadId;
    readonly jobId: T3JobId;
    readonly endedAt: string;
    readonly expected: ThreadTendingObservation;
  }) => Effect.Effect<
    { readonly sequence: number; readonly replayed?: true },
    | JobsError
    | OrchestratorV2Error
    | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
  >;
  /** One pass over running jobs, owed wakes and expired jobs; the layer runs it on a timer. */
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
    list: unavailable,
    stop: unavailable,
    resumeFromReceipt: unavailable,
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
  // Scrubbed before the excerpt is cut; logs of an older runner are still unscrubbed.
  const lines = scrubSecrets(text)
    .replace(/\s+$/, "")
    .split("\n")
    .slice(-WAKE_TAIL_LINES)
    .join("\n");
  return lines.length > WAKE_TAIL_CHARS ? lines.slice(lines.length - WAKE_TAIL_CHARS) : lines;
};

const writeSpec = (dir: string, spec: JobSpec) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, JOB_FILES.spec), JSON.stringify(spec));
};

const writeLaunch = (path: string, attempts: number, lastAtMs: number) => {
  NodeFS.writeFileSync(path, JSON.stringify({ attempts, lastAtMs }));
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
            : input.state === "queued"
              ? "is queued: its runner launch was refused, so its command has not run yet; it will be relaunched until its deadline"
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

const RemoteJobStartTool = Tool.make("t3_job_start", {
  parameters: OrchestratorMcpJobStartInput,
  success: OrchestratorMcpJobStartResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const RemoteJobListTool = Tool.make("t3_job_list", {
  parameters: OrchestratorMcpJobListInput,
  success: OrchestratorMcpJobListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const RemoteJobStopTool = Tool.make("t3_job_stop", {
  parameters: OrchestratorMcpJobStopInput,
  success: OrchestratorMcpJobStopResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const jobServiceScope = (
  environmentId: EnvironmentId,
  threadId: string,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `job:${threadId}`,
  thread: undefined,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const agentScope = yield* AgentScope.AgentScope;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const jobsDir = NodePath.join(stateDir, "jobs");
  const releases = yield* PubSub.unbounded<ThreadId>();
  const self = yield* resolveSelfInvocation();
  const platform = yield* HostProcess.Platform;
  const schedulerOption = yield* Effect.serviceOption(ClusterScheduler.ClusterScheduler);
  const forwardingOption = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const serverEnvOption = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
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
    sql`CREATE INDEX IF NOT EXISTS t3_jobs_thread_idx ON t3_jobs(thread_id)`,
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

  if (!columns.some(({ name }) => name === "remote_owner")) {
    // Older workers created a running job without a wake only for linked
    // callers. An explicit stop also clears wake, but always sets stop_reason.
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`ALTER TABLE t3_jobs ADD COLUMN remote_owner INTEGER NOT NULL DEFAULT 0`;
          yield* sql`UPDATE t3_jobs SET remote_owner = 1
        WHERE state = 'running' AND wake = 'none' AND stop_reason IS NULL`;
        }),
      )
      .pipe(Effect.mapError(storageError("upgrade")));
  }

  if (!columns.some(({ name }) => name === "worker_environment_id")) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`ALTER TABLE t3_jobs ADD COLUMN worker_environment_id TEXT`;
          yield* sql`ALTER TABLE t3_jobs ADD COLUMN worker_output_path TEXT`;
        }),
      )
      .pipe(Effect.mapError(storageError("upgrade")));
  }

  if (!columns.some(({ name }) => name === "capacity_json")) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`ALTER TABLE t3_jobs ADD COLUMN capacity_json TEXT`;
          yield* sql`ALTER TABLE t3_jobs ADD COLUMN worker_job_id TEXT`;
          yield* sql`ALTER TABLE t3_jobs ADD COLUMN wait_reason TEXT`;
          yield* sql`ALTER TABLE t3_jobs ADD COLUMN retry_at TEXT`;
        }),
      )
      .pipe(Effect.mapError(storageError("upgrade")));
  }

  const workerLink = Effect.fn("Jobs.workerLink")(function* (row: JobRow) {
    if (
      Option.isNone(serverEnvOption) ||
      Option.isNone(forwardingOption) ||
      row.worker_environment_id === null
    ) {
      return yield* new JobsError({ reason: "launch", detail: "No link to the job worker." });
    }
    return {
      peer: forwardingOption.value,
      scope: jobServiceScope(yield* serverEnvOption.value.getEnvironmentId, row.thread_id),
      environmentId: EnvironmentId.make(row.worker_environment_id),
    };
  });

  const fromWorker = <A>(call: Effect.Effect<A, OrchestratorMcpFailure>) =>
    call.pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError(
        (cause) =>
          new JobsError({
            reason: "launch",
            detail: `Job worker unavailable: ${cause.message}`,
            cause,
          }),
      ),
    );

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  // Assigned once the sweep is defined below; a refused launch forks it to settle at once.
  let sweepOnce: Effect.Effect<void, JobsError> | undefined;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  // Launcher stderr goes to a file (a scope refusal is otherwise lost); a
  // non-zero launch exit before any runner record drops a marker the sweep
  // queues and relaunches at once. The marker is deleted before a relaunch
  // spawn, so it can only name the latest attempt.
  const spawnRunner = (
    dir: string,
    launch: { readonly command: string; readonly args: ReadonlyArray<string> },
    env: Record<string, string>,
    appendLog: boolean,
  ) => {
    const launchLogPath = NodePath.join(dir, JOB_FILES.launchLog);
    const launchLogFd = NodeFS.openSync(launchLogPath, appendLog ? "a" : "w");
    let launchEnded = false;
    const noteLaunchFailure = (exitCode: number | null, signal: string | null, error?: string) => {
      if (launchEnded) return;
      launchEnded = true;
      try {
        if (
          NodeFS.existsSync(NodePath.join(dir, JOB_FILES.runner)) ||
          NodeFS.existsSync(NodePath.join(dir, JOB_FILES.status))
        )
          return;
        const failure: JobLaunchFailure = {
          exitCode,
          signal,
          ...(error === undefined ? {} : { error }),
          // oxlint-disable-next-line effecttsgo/global-date -- a child-process callback outside the Effect runtime
          at: new Date().toISOString(),
        };
        NodeFS.writeFileSync(NodePath.join(dir, JOB_FILES.launchFailure), JSON.stringify(failure));
        const launchLog = NodeFS.readFileSync(launchLogPath, "utf8").trim();
        if (launchLog.length > 0) {
          NodeFS.appendFileSync(NodePath.join(dir, JOB_FILES.output), `${launchLog}\n`);
        }
      } catch {
        return;
      }
      if (sweepOnce !== undefined) runFork(sweepOnce.pipe(Effect.ignore));
    };
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn(launch.command, [...launch.args], {
        cwd: dir,
        env,
        detached: true,
        stdio: ["ignore", "ignore", launchLogFd],
        windowsHide: true,
      });
    } catch (cause) {
      NodeFS.closeSync(launchLogFd);
      throw cause;
    }
    NodeFS.closeSync(launchLogFd);
    child.on("error", (error) => noteLaunchFailure(null, null, error.message));
    child.on("close", (code, signal) => {
      if (code === 0 && signal === null) return;
      noteLaunchFailure(code, signal);
    });
    child.unref();
  };

  const newJobId = () => `t3job-${NodeCrypto.randomBytes(6).toString("hex")}` as T3JobId;

  const startAttempt = Effect.fn("Jobs.startAttempt")(function* (
    input: Parameters<JobsShape["start"]>[0],
    pending?: JobRow,
  ) {
    const validateCwd = Effect.try({
      try: () => {
        if (!NodePath.isAbsolute(input.cwd) || !NodeFS.statSync(input.cwd).isDirectory()) {
          throw new Error("Not an absolute directory");
        }
      },
      catch: () =>
        new JobsError({
          reason: "invalid",
          detail: `cwd must be an existing absolute directory; ${input.cwd} is not.`,
        }),
    });
    yield* validateCwd;
    if (input.allowRemoteCaller !== true) {
      const thread = yield* projections
        .findThread(input.threadId)
        .pipe(Effect.mapError(storageError("read the thread of")));
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null)
        return yield* new JobsError({
          reason: "invalid",
          detail: `Thread ${input.threadId} does not exist or is archived, so nothing would read the job's result.`,
        });
    }
    const maxRunMinutes = input.maxRunMinutes ?? T3_JOB_DEFAULT_MAX_RUN_MINUTES;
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
    const jobId = pending ? (pending.job_id as T3JobId) : newJobId();
    const dir = NodePath.join(jobsDir, jobId);
    const budget = (executionMinutes ?? maxRunMinutes) * 60_000;
    const remaining = pending
      ? Math.min(
          budget,
          pending.max_run_ms - (epochMillis(yield* now) - epochMillis(pending.created_at)),
        )
      : budget;
    // Unified cluster placement for capacity jobs: pick the best host via live memAvailableGiB + PSI
    // and execute via PeerForwarding in a transient systemd scope (no static 15 GB reservations).
    if (input.placement === "capacity" && Option.isSome(schedulerOption)) {
      const hereId = Option.isSome(serverEnvOption)
        ? yield* serverEnvOption.value.getEnvironmentId
        : undefined;
      const jobScope =
        input.scope ?? (hereId === undefined ? undefined : jobServiceScope(hereId, input.threadId));
      // A host can win placement without having this job's cwd (a checkout
      // that exists only here): its start then rejects the cwd. Exclude such
      // hosts and choose again instead of failing the start outright.
      const ruledOut: Array<EnvironmentId> = [];
      while (true) {
        const workload = {
          kind: "job" as const,
          weight: "heavy" as const,
          minMemGiB: input.memoryGiB ?? 4,
          seatGroup: "personal" as const,
          ...(hereId === undefined ? {} : { currentHostId: hereId }),
          ...(ruledOut.length === 0 ? {} : { excludedHostIds: ruledOut }),
        };
        const decision =
          jobScope !== undefined
            ? yield* schedulerOption.value.chooseHost(jobScope, workload)
            : yield* schedulerOption.value.chooseHostFromCache(workload);
        if (decision.kind === "reject") {
          return yield* new JobsError({
            reason: "invalid",
            detail:
              ruledOut.length === 0
                ? `No eligible host for capacity job placement (${decision.reason}).`
                : `No eligible host has the working directory ${input.cwd}; placement candidates without it: ${ruledOut.join(", ")}.`,
          });
        }
        if (decision.kind === "queue") {
          // A linked client cannot use this server's links on a later pass.
          if (input.scope?.client !== undefined || input.allowRemoteCaller || hereId === undefined)
            return yield* new JobsError({
              reason: "launch",
              detail: `Cluster is at capacity for job placement (${decision.reason}).`,
            });
          const wait: CapacityWait = {
            memoryGiB: workload.minMemGiB,
            executionMinutes: executionMinutes!,
            thread: input.scope?.thread,
            linkedEnvironments: input.scope?.linkedEnvironments,
            runtimeModeCeiling: input.scope?.runtimeModeCeiling,
          };
          const retryAt = DateTime.formatIso(
            DateTime.add(yield* DateTime.now, { milliseconds: decision.retryAfterMs }),
          );
          const capacityJson = yield* encodeCapacityWait(wait).pipe(
            Effect.mapError(storageError("encode a waiting")),
          );
          const record =
            sql`INSERT INTO t3_jobs (job_id,thread_id,label,command,cwd,dir,state,max_run_ms,
            created_at,wake,receipt_only_on_success,capacity_json,wait_reason,retry_at)
            VALUES (${jobId},${input.threadId},${input.label ?? null},${input.command},${input.cwd},${dir},
              'running',${maxRunMinutes * 60_000},${yield* now},'pending',${input.receiptOnlyOnSuccess === false ? 0 : 1},
              ${capacityJson},${decision.reason},${retryAt})
            ON CONFLICT(job_id) DO UPDATE SET wait_reason=excluded.wait_reason,retry_at=excluded.retry_at,
              capacity_json=excluded.capacity_json WHERE state='running' AND stop_reason IS NULL`.pipe(
              Effect.mapError(storageError("retain a waiting")),
            );
          yield* withJobRegistration(input.cwd, validateCwd.pipe(Effect.andThen(record)));
          return {
            jobId,
            outputPath: NodePath.join(dir, JOB_FILES.output),
            maxRunMinutes,
            executionMinutes: wait.executionMinutes,
          };
        }
        if (
          hereId === undefined ||
          decision.environmentId === hereId ||
          jobScope === undefined ||
          Option.isNone(forwardingOption)
        ) {
          break;
        }
        // An unknown reply must never cause a second launch. Consume the
        // pending ticket before sending, under the same lock as stop.
        if (pending) {
          if (remaining < 60_000)
            return yield* new JobsError({
              reason: "launch",
              detail: "Less than one worker minute remains.",
            });
          yield* sql`UPDATE t3_jobs SET capacity_json=NULL,wait_reason=NULL,retry_at=NULL
            WHERE job_id=${jobId}`.pipe(Effect.mapError(storageError("claim")));
        }
        const forwarded = yield* forwardingOption.value
          .call(jobScope, RemoteJobStartTool, decision.environmentId, {
            threadId: input.threadId,
            command: input.command,
            cwd: input.cwd,
            placement: "local",
            ...(input.label === undefined ? {} : { label: input.label }),
            maxRunMinutes: Math.floor(remaining / 60_000),
            ...(input.receiptOnlyOnSuccess === undefined
              ? {}
              : { receiptOnlyOnSuccess: input.receiptOnlyOnSuccess }),
          })
          .pipe(
            Effect.map((right) => ({ _tag: "Right" as const, right })),
            Effect.catchCause((cause) => Effect.succeed({ _tag: "Left" as const, cause })),
          );
        if (forwarded._tag === "Right") {
          // The worker has no local owner to wake. Keep the receipt on the
          // origin so thread tending and restart recovery see the same job.
          const { jobId: workerId, outputPath } = forwarded.right;
          if (pending) {
            yield* sql`UPDATE t3_jobs SET worker_job_id=${workerId},worker_environment_id=${decision.environmentId},
              worker_output_path=${outputPath} WHERE job_id=${jobId}`.pipe(
              Effect.mapError(storageError("record the worker of")),
            );
          } else {
            yield* sql`INSERT INTO t3_jobs (job_id, thread_id, label, command, cwd, dir, state,
              max_run_ms, created_at, wake, receipt_only_on_success, worker_environment_id, worker_output_path)
            VALUES (${workerId}, ${input.threadId}, ${input.label ?? null}, ${input.command}, ${input.cwd},
              ${NodePath.join(jobsDir, workerId)}, 'running', ${maxRunMinutes * 60_000}, ${yield* now}, 'pending',
              ${input.receiptOnlyOnSuccess === false ? 0 : 1}, ${decision.environmentId}, ${outputPath})`.pipe(
              Effect.mapError(storageError("record the worker of")),
            );
          }
          return {
            ...forwarded.right,
            jobId: pending ? jobId : workerId,
            maxRunMinutes,
            ...(executionMinutes === undefined ? {} : { executionMinutes }),
            environmentId: decision.environmentId,
          };
        }
        const cause = forwarded.cause;
        const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
        const message = String(
          (failure as { message?: unknown } | null)?.message ?? Cause.pretty(cause),
        );
        if (!message.includes("cwd must be an existing absolute directory")) {
          return yield* new JobsError({
            reason: "launch",
            detail: `Failed to start job on ${decision.environmentId}: ${message}`,
            cause: failure ?? cause,
          });
        }
        ruledOut.push(decision.environmentId);
      }
    }
    const spec: JobSpec = {
      platform,
      command: input.command,
      cwd: input.cwd,
      maxRunMs: remaining,
      outputCapBytes: JOB_OUTPUT_CAP_BYTES,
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
    const initialWake = input.allowRemoteCaller === true ? "none" : "pending";
    const record = pending
      ? sql`UPDATE t3_jobs SET unit=${launch.unit ?? null},capacity_json=NULL,wait_reason=NULL,retry_at=NULL
          WHERE job_id=${jobId}`.pipe(Effect.mapError(storageError("claim")))
      : sql`INSERT INTO t3_jobs (job_id, thread_id, label, command, cwd, dir, unit, state,
        max_run_ms, created_at, wake, receipt_only_on_success, remote_owner)
      VALUES (${jobId}, ${input.threadId}, ${input.label ?? null}, ${input.command}, ${input.cwd},
        ${dir}, ${launch.unit ?? null}, 'running', ${spec.maxRunMs}, ${yield* now}, ${initialWake},
        ${input.receiptOnlyOnSuccess === false ? 0 : 1}, ${input.allowRemoteCaller === true ? 1 : 0})`.pipe(
          Effect.mapError(storageError("record")),
        );
    yield* withJobRegistration(input.cwd, validateCwd.pipe(Effect.andThen(record)));
    yield* Effect.try({
      try: () => spawnRunner(dir, launch, env, false),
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
    return {
      jobId,
      outputPath: NodePath.join(dir, JOB_FILES.output),
      maxRunMinutes,
      ...(executionMinutes === undefined ? {} : { executionMinutes }),
    };
  });

  const start: JobsShape["start"] = (input) => startAttempt(input);
  const readJob = (jobId: string) =>
    sql<JobRow>`SELECT * FROM t3_jobs WHERE job_id = ${jobId}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(storageError("read")),
    );

  const list: JobsShape["list"] = Effect.fn("Jobs.list")(function* (input) {
    const limit = Math.min(100, Math.max(1, input?.limit ?? 50));
    const statuses =
      input?.statuses !== undefined && input.statuses.length > 0 ? input.statuses : undefined;
    const predicates = [
      ...(input?.jobId === undefined ? [] : [sql`job_id = ${input.jobId}`]),
      ...(input?.threadId === undefined ? [] : [sql`thread_id = ${input.threadId}`]),
      ...(statuses === undefined ? [] : [sql.in("state", statuses)]),
    ];
    const rows = yield* (
      predicates.length === 0
        ? sql<JobRow>`
            SELECT * FROM t3_jobs
            ORDER BY CASE WHEN state IN ('running', 'queued') THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC
            LIMIT ${limit}`
        : sql<JobRow>`
            SELECT * FROM t3_jobs
            WHERE ${sql.and(predicates)}
            ORDER BY CASE WHEN state IN ('running', 'queued') THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC
            LIMIT ${limit}`
    ).pipe(Effect.mapError(storageError("list")));
    return {
      jobs: rows.map((row) => ({
        jobId: row.job_id as T3JobId,
        label: row.label,
        threadId: ThreadId.make(row.thread_id),
        status: row.state,
        ...(row.wait_reason && row.retry_at
          ? { waitReason: row.wait_reason, retryAt: row.retry_at }
          : {}),
        startedAt: row.created_at,
        endedAt: row.ended_at,
        exitCode: row.exit_code,
        outputPath: row.worker_output_path ?? NodePath.join(row.dir, JOB_FILES.output),
        ...(row.worker_environment_id === null
          ? {}
          : { environmentId: EnvironmentId.make(row.worker_environment_id) }),
      })),
    };
  });

  /**
   * Asks the runner to stop through a file it watches, and stops its systemd scope, which takes
   * every process in it. Neither signals a pid, which may belong to another process by now.
   */
  const requestStop = Effect.fn("Jobs.requestStop")(function* (row: JobRow) {
    if (row.capacity_json !== null) {
      yield* sql`UPDATE t3_jobs SET state='stopped',ended_at=${yield* now},capacity_json=NULL,
        wait_reason=NULL,retry_at=NULL WHERE job_id=${row.job_id} AND state='running'`.pipe(
        Effect.mapError(storageError("stop")),
      );
      yield* releaseJob(row);
      return;
    }
    if (row.worker_environment_id !== null) {
      const { peer, scope, environmentId } = yield* workerLink(row);
      yield* fromWorker(
        peer.call(scope, RemoteJobStopTool, environmentId, {
          jobId: (row.worker_job_id ?? row.job_id) as T3JobId,
        }),
      );
      return;
    }
    yield* Effect.try({
      try: () => NodeFS.writeFileSync(NodePath.join(row.dir, JOB_FILES.stop), ""),
      catch: storageError("ask to stop"),
    });
    if (row.unit !== null) yield* agentScope.stop(row.unit);
  });

  const stopNow: JobsShape["stop"] = Effect.fn("Jobs.stop")(function* (input) {
    const row = yield* readJob(input.jobId);
    if (row === undefined || (input.threadId !== undefined && row.thread_id !== input.threadId))
      return yield* new JobsError({ reason: "not_found", detail: `No job ${input.jobId} here.` });
    // A job that already ended keeps its wake; the next sweep records and sends it.
    if (
      (row.state !== "running" && row.state !== "queued") ||
      (row.worker_environment_id === null &&
        NodeFS.existsSync(NodePath.join(row.dir, JOB_FILES.status)))
    )
      return { state: "ended" as const };
    yield* sql`UPDATE t3_jobs SET stop_reason = 'agent', wake = 'none'
      WHERE job_id = ${row.job_id} AND state IN ('running', 'queued')`.pipe(
      Effect.mapError(storageError("update")),
    );
    yield* requestStop(row);
    return { state: "stopping" as const };
  });

  /**
   * A delegated task whose child waits on this job reports once the job can no longer wake the
   * child; a wake that is sent starts the child's turn that reports instead.
   */
  const releaseJob = (row: JobRow) =>
    PubSub.publish(releases, ThreadId.make(row.thread_id)).pipe(
      Effect.andThen(threads.recoverDelegatedTask(ThreadId.make(row.thread_id))),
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
        capacity_json=NULL,wait_reason=NULL,retry_at=NULL,
        ended_at = ${update.endedAt},
        wake = CASE WHEN receipt_only_on_success = 1 AND ${update.state} = 'exited'
          THEN 'none' ELSE wake END
      WHERE job_id = ${row.job_id} AND state IN ('running', 'queued')`.pipe(
      Effect.mapError(storageError("update")),
      Effect.tap(() =>
        row.wake === "none" || (row.receipt_only_on_success === 1 && update.state === "exited")
          ? releaseJob(row)
          : Effect.void,
      ),
    );

  const checkOwner = Effect.fn("Jobs.checkOwner")(function* (row: JobRow) {
    // The origin owns the thread. This worker still enforces the runner's
    // deadline, reports its terminal state and handles explicit stops.
    if (row.remote_owner === 1) return;
    const thread = yield* projections
      .findThread(ThreadId.make(row.thread_id))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
      if (row.stop_reason === null)
        yield* sql`UPDATE t3_jobs SET stop_reason = 'thread_closed', wake = 'none'
          WHERE job_id = ${row.job_id} AND state IN ('running', 'queued')`.pipe(
          Effect.mapError(storageError("update")),
        );
      yield* requestStop(row);
    }
  });

  /**
   * Tells the owner its job is queued because the runner launch was refused, quoting the
   * refusal. Its own receipt, distinct from the terminal wake's, so the shared receipt
   * cannot swallow the terminal wake (or this notice) as a duplicate.
   */
  const dispatchLaunchRefused = Effect.fn("Jobs.dispatchLaunchRefused")(function* (
    row: JobRow,
    failure: JobLaunchFailure,
  ) {
    const thread = yield* projections
      .findThread(ThreadId.make(row.thread_id))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) return;
    const outputPath = NodePath.join(row.dir, JOB_FILES.output);
    const refusal =
      outputTail(outputPath).trim() ||
      failure.error ||
      (failure.exitCode === null
        ? "the launcher ended with no output"
        : `exit code ${failure.exitCode}`);
    const name = row.label === null ? row.job_id : `${row.label} (${row.job_id})`;
    const text = [
      `T3 job ${name} is queued: its runner launch was refused, so its command has not run yet. It will be relaunched until its deadline. Full output: ${outputPath}`,
      "Refusal:",
      refusal,
    ].join("\n");
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:t3-job:${row.job_id}:launch-refused`),
        threadId: ThreadId.make(row.thread_id),
        messageId: MessageId.make(`message:t3-job:${row.job_id}:launch-refused`),
        text,
        attachments: [],
        notification: {
          source: { kind: "command" },
          outcome: "failed",
          summary: `T3 job ${row.label ?? row.job_id} queued (runner launch refused)`,
          detail: text,
        },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.ignore);
  });

  /**
   * The runner never started: its launch was refused before exec (for example a frozen slice
   * made systemd-run refuse the scope), so the command never ran. Relaunch it at a bounded
   * rate until its deadline instead of losing it; the job reads queued throughout.
   */
  const relaunchRunner = Effect.fn("Jobs.relaunchRunner")(function* (row: JobRow, nowMs: number) {
    const launchPath = NodePath.join(row.dir, JOB_FILES.launch);
    const previous = readJson<{ attempts: number; lastAtMs: number }>(launchPath);
    if (previous !== undefined && nowMs - previous.lastAtMs < RUNNER_RELAUNCH_INTERVAL_MS) return;
    if (row.stop_reason !== null || NodeFS.existsSync(NodePath.join(row.dir, JOB_FILES.stop))) {
      yield* finish(row, { state: "lost", exitCode: null, endedAt: yield* now });
      return;
    }
    const thread = yield* projections
      .findThread(ThreadId.make(row.thread_id))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
      yield* sql`UPDATE t3_jobs SET stop_reason = 'thread_closed', wake = 'none'
        WHERE job_id = ${row.job_id} AND state IN ('running', 'queued')`.pipe(
        Effect.mapError(storageError("update")),
      );
      return yield* finish(row, { state: "lost", exitCode: null, endedAt: yield* now });
    }
    const attempts = (previous?.attempts ?? 0) + 1;
    const env = {
      ...process.env,
      T3CODE_THREAD_ID: row.thread_id,
      T3CODE_JOB_ID: row.job_id,
    };
    const launch = yield* agentScope.wrap({
      command: self.command,
      args: selfInvocationArgs(self, ["__job-runner", row.dir]),
      name: "job",
      env,
      survivesRestart: true,
    });
    // The stale marker names the previous attempt only; this spawn writes a fresh one if
    // it too is refused, and a runner record wins over either.
    yield* Effect.try({
      try: () => NodeFS.rmSync(NodePath.join(row.dir, JOB_FILES.launchFailure), { force: true }),
      catch: storageError("clear the launch failure of"),
    }).pipe(Effect.ignore);
    const spawned = yield* Effect.result(
      Effect.try({
        try: () => spawnRunner(row.dir, launch, env, true),
        catch: storageError("launch the queued runner for"),
      }),
    );
    if (spawned._tag === "Failure")
      yield* Effect.logWarning("Could not relaunch a queued T3 job runner", {
        jobId: row.job_id,
        error: spawned.failure.message,
      });
    yield* Effect.try({
      try: () => writeLaunch(launchPath, attempts, nowMs),
      catch: storageError("record the runner launch for"),
    }).pipe(Effect.ignore);
    yield* sql`UPDATE t3_jobs SET state = 'queued', unit = ${launch.unit ?? row.unit}
      WHERE job_id = ${row.job_id} AND state IN ('running', 'queued')`.pipe(
      Effect.mapError(storageError("update")),
    );
    yield* Effect.logWarning("A T3 job runner never started; queued and relaunching it", {
      jobId: row.job_id,
      attempts,
    });
  });

  const retryCapacity = Effect.fn("Jobs.retryCapacity")(function* (row: JobRow, json: string) {
    if (row.stop_reason !== null) return yield* requestStop(row);
    const time = yield* now;
    if (epochMillis(time) - epochMillis(row.created_at) >= row.max_run_ms)
      return yield* finish(row, { state: "timed_out", exitCode: null, endedAt: time });
    if (row.retry_at && row.retry_at > time) return;
    if (Option.isNone(serverEnvOption) || Option.isNone(schedulerOption)) return;
    const decodedWait = yield* Effect.result(decodeCapacityWait(json));
    if (decodedWait._tag === "Failure") {
      yield* Effect.logWarning("Could not decode waiting T3 job capacity metadata", {
        jobId: row.job_id,
        error: decodedWait.failure,
      });
      return;
    }
    const wait = decodedWait.success as CapacityWait;
    const threadId = ThreadId.make(row.thread_id);
    const scope = jobServiceScope(yield* serverEnvOption.value.getEnvironmentId, threadId);
    const attempt = yield* Effect.result(
      startAttempt(
        {
          threadId,
          command: row.command,
          cwd: row.cwd,
          placement: "capacity",
          memoryGiB: wait.memoryGiB,
          executionMinutes: wait.executionMinutes,
          maxRunMinutes: row.max_run_ms / 60_000,
          receiptOnlyOnSuccess: row.receipt_only_on_success === 1,
          label: row.label ?? undefined,
          scope: {
            ...scope,
            thread: wait.thread,
            ...(wait.linkedEnvironments === undefined
              ? {}
              : { linkedEnvironments: wait.linkedEnvironments }),
            ...(wait.runtimeModeCeiling === undefined
              ? {}
              : { runtimeModeCeiling: wait.runtimeModeCeiling }),
          },
        },
        row,
      ),
    );
    if (attempt._tag === "Failure") {
      yield* Effect.logWarning("Could not start a waiting T3 job", {
        jobId: row.job_id,
        error: attempt.failure.message,
      });
      yield* finish(row, { state: "failed", exitCode: null, endedAt: yield* now });
    }
  });

  const settleRunning = Effect.fn("Jobs.settleRunning")(function* (row: JobRow) {
    if (row.capacity_json !== null) return yield* retryCapacity(row, row.capacity_json);
    if (row.worker_environment_id !== null) {
      const { peer, scope, environmentId } = yield* workerLink(row);
      const threadId = ThreadId.make(row.thread_id);
      const { jobs } = yield* fromWorker(
        peer.call(scope, RemoteJobListTool, environmentId, {
          threadId,
          jobId: (row.worker_job_id ?? row.job_id) as T3JobId,
          limit: 100,
        }),
      );
      const result = jobs.find(
        (job) => job.jobId === (row.worker_job_id ?? row.job_id) && job.threadId === threadId,
      );
      if (result === undefined) {
        return yield* new JobsError({
          reason: "not_found",
          detail: `Missing worker receipt for ${row.job_id} on ${environmentId}.`,
        });
      }
      if (result.status !== "running" && result.endedAt !== null) {
        return yield* finish(row, {
          state: result.status,
          exitCode: result.exitCode,
          endedAt: result.endedAt,
        });
      }
      if (row.stop_reason !== null) return yield* requestStop(row);
      return yield* checkOwner(row);
    }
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
    const pastDeadline = nowMs - createdMs > row.max_run_ms + DEADLINE_GRACE_MS;
    if (runner !== undefined && row.state === "queued" && runnerAlive(runner)) {
      yield* sql`UPDATE t3_jobs SET state = 'running'
        WHERE job_id = ${row.job_id} AND state = 'queued'`.pipe(
        Effect.mapError(storageError("update")),
      );
    } else if (runner === undefined && !pastDeadline) {
      // A launch marker bypasses the start grace into queued + bounded relaunch
      // (mydrfqlo-1c98614a); without one, only a grace-expired start relaunches.
      const launchFailure = readJson<JobLaunchFailure>(
        NodePath.join(row.dir, JOB_FILES.launchFailure),
      );
      if (launchFailure !== undefined) {
        if (row.state !== "queued") {
          yield* sql`UPDATE t3_jobs SET state = 'queued'
            WHERE job_id = ${row.job_id} AND state IN ('running', 'queued')`.pipe(
            Effect.mapError(storageError("update")),
          );
          yield* dispatchLaunchRefused(row, launchFailure);
        }
        return yield* relaunchRunner(row, nowMs);
      }
      if (nowMs - createdMs > RUNNER_START_GRACE_MS) return yield* relaunchRunner(row, nowMs);
    }
    const gone =
      runner === undefined ? nowMs - createdMs > RUNNER_START_GRACE_MS : !runnerAlive(runner);
    if (gone || pastDeadline) {
      if (!gone) yield* requestStop(row);
      // A dead runner can leave its command running in the scope, which systemd still knows as ours.
      else if (row.unit !== null) yield* agentScope.stop(row.unit);
      // The runner may have written its status since the read above; that status wins.
      if (NodeFS.existsSync(statusPath)) return;
      return yield* finish(row, { state: "lost", exitCode: null, endedAt: yield* now });
    }
    yield* checkOwner(row);
  });

  const wakeCommand = (row: JobRow) => {
    const outputPath = row.worker_output_path ?? NodePath.join(row.dir, JOB_FILES.output);
    const text = jobWakeText({
      jobId: row.job_id,
      label: row.label,
      state: row.state,
      exitCode: row.exit_code,
      durationMs: epochMillis(row.ended_at ?? row.created_at) - epochMillis(row.created_at),
      outputPath:
        row.worker_environment_id === null
          ? outputPath
          : `${row.worker_environment_id}:${outputPath}`,
      tail: row.worker_environment_id === null ? outputTail(outputPath) : "",
    });
    // Both wake paths share the receipt, including across a crash before updating the job.
    return {
      type: "message.dispatch",
      commandId: CommandId.make(`command:t3-job:${row.job_id}`),
      threadId: ThreadId.make(row.thread_id),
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
    } as const;
  };

  const markWakeSent = (row: JobRow) =>
    sql`UPDATE t3_jobs SET wake = 'sent' WHERE job_id = ${row.job_id}
      AND wake IN ('pending', 'failed') RETURNING job_id`.pipe(
      Effect.mapError(storageError("update")),
      Effect.tap((changed) =>
        changed.length ? PubSub.publish(releases, ThreadId.make(row.thread_id)) : Effect.void,
      ),
    );

  // Check wake backoff and consume the receipt between sweeps.
  const sweepLock = Semaphore.makeUnsafe(1);
  const stop: JobsShape["stop"] = (input) => stopNow(input).pipe(sweepLock.withPermits(1));
  const resumeFromReceipt: JobsShape["resumeFromReceipt"] = Effect.fn("Jobs.resumeFromReceipt")(
    function* (input) {
      const [row] = yield* sql<JobRow>`
        SELECT * FROM t3_jobs WHERE job_id = ${input.jobId} AND thread_id = ${input.threadId}
          AND ended_at = ${input.endedAt} AND state IN ('exited', 'failed', 'timed_out', 'lost')
          AND stop_reason IS NULL AND (
            wake IN ('failed', 'sent') OR
            (wake = 'pending' AND (wake_next_at IS NULL OR wake_next_at <= ${yield* now}))
          )`.pipe(Effect.mapError(storageError("read the terminal receipt for")));
      if (row === undefined) {
        return yield* new JobsError({
          reason: "invalid",
          detail: "No matching terminal job receipt is owed to this thread.",
        });
      }
      const command = wakeCommand(row);
      const result = yield* threads.dispatch(command).pipe(
        Effect.provideService(ThreadTendingGuard, {
          commandId: command.commandId,
          expected: input.expected,
          jobId: input.jobId,
        }),
      );
      if (row.wake !== "sent") yield* markWakeSent(row);
      return result;
    },
    sweepLock.withPermits(1),
  );

  const dispatchWake = Effect.fn("Jobs.dispatchWake")(function* (row: JobRow) {
    const thread = yield* projections
      .findThread(ThreadId.make(row.thread_id))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) return;
    yield* threads.dispatch(wakeCommand(row)).pipe(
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
      return yield* markWakeSent(row);
    }
    const attempts = row.wake_attempts + 1;
    if (attempts >= MAX_WAKE_ATTEMPTS) {
      const changed = yield* sql`UPDATE t3_jobs SET wake = 'failed', wake_attempts = ${attempts}
        WHERE job_id = ${row.job_id} AND wake = 'pending' RETURNING job_id`.pipe(
        Effect.mapError(storageError("update")),
      );
      if (!changed.length) return;
      yield* releaseJob(row);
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
      WHERE job_id = ${row.job_id} AND wake = 'pending'`.pipe(
      Effect.mapError(storageError("update")),
    );
  });

  /** Removes ended jobs past their retention, folder first so a failed removal keeps the row. */
  const prune = Effect.fn("Jobs.prune")(function* () {
    const cutoff = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { milliseconds: RETENTION_MS }),
    );
    const expired = yield* sql<Pick<JobRow, "job_id" | "dir">>`
      SELECT job_id, dir FROM t3_jobs
      WHERE ended_at < ${cutoff} AND state NOT IN ('running', 'queued') AND wake != 'pending'`.pipe(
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
    if (kept.processes.length === 0) return yield* agentScope.settleHandedOver(kept.unit, false);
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

  const sweep: JobsShape["sweep"] = Effect.gen(function* () {
    const running =
      yield* sql<JobRow>`SELECT * FROM t3_jobs WHERE state IN ('running', 'queued')`.pipe(
        Effect.mapError(storageError("read")),
      );
    yield* Effect.forEach(
      running,
      (row) =>
        settleRunning(row).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not check a T3 job", {
              jobId: row.job_id,
              error: error.message,
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
    const owed = yield* sql<JobRow>`
      SELECT * FROM t3_jobs WHERE state NOT IN ('running', 'queued') AND wake = 'pending'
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
    yield* prune();
  }).pipe(sweepLock.withPermits(1), Effect.withSpan("Jobs.sweep"));
  sweepOnce = sweep;

  yield* sweep.pipe(
    Effect.catch((error) => Effect.logWarning("T3 job sweep failed", { error: error.message })),
    Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
    forkParked,
  );

  return {
    start,
    list,
    stop,
    resumeFromReceipt,
    sweep,
    releases: Stream.fromPubSub(releases),
  } satisfies JobsShape;
});

export const layer = Layer.effect(Jobs, make);
