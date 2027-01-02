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
}

interface ListedJob {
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
            : input.state === "queued" || input.state === "running"
              ? "could not start yet: its launch was refused and it is queued to be relaunched until its deadline"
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

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  // Assigned once the sweep is defined below; a refused launch forks it to settle at once.
  let sweepOnce: Effect.Effect<void, JobsError> | undefined;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  /**
   * A launcher ending before the runner records itself (a refused frozen-slice launch)
   * drops launch-failure.json, puts the refusal in output.log and forks the sweep.
   * A late runner record still wins over the marker.
   */
  const watchLaunch = (child: NodeChildProcess.ChildProcess, dir: string) => {
    const launchLogPath = NodePath.join(dir, JOB_FILES.launchLog);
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
    child.on("error", (error) => noteLaunchFailure(null, null, error.message));
    child.on("close", (code, signal) => {
      if (code === 0 && signal === null) return;
      noteLaunchFailure(code, signal);
    });
  };

  /** Opens the launch log a launcher's stderr lands in, returning its fd for the spawn. */
  const openLaunchLog = (dir: string) =>
    NodeFS.openSync(NodePath.join(dir, JOB_FILES.launchLog), "w");

  const start: JobsShape["start"] = Effect.fn("Jobs.start")(function* (input) {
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
    // Unified cluster placement for capacity jobs: pick the best host via live memAvailableGiB + PSI
    // and execute via PeerForwarding in a transient systemd scope (no static 15 GB reservations).
    if (input.placement === "capacity" && Option.isSome(schedulerOption)) {
      const hereId = Option.isSome(serverEnvOption)
        ? yield* serverEnvOption.value.getEnvironmentId
        : undefined;
      const jobScope: McpInvocationContext.McpInvocationScope | undefined =
        input.scope ??
        (hereId === undefined
          ? undefined
          : {
              environmentId: hereId,
              requestNamespace: `job:${input.threadId}`,
              thread: undefined,
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            });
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
          return yield* new JobsError({
            reason: "launch",
            detail: `Cluster is at capacity for job placement (${decision.reason}); retry after ${Math.ceil(decision.retryAfterMs / 1000)}s.`,
          });
        }
        if (
          hereId === undefined ||
          decision.environmentId === hereId ||
          jobScope === undefined ||
          Option.isNone(forwardingOption)
        ) {
          break;
        }
        const forwarded = yield* forwardingOption.value
          .call(jobScope, RemoteJobStartTool, decision.environmentId, {
            threadId: input.threadId,
            command: input.command,
            cwd: input.cwd,
            placement: "local",
            ...(input.label === undefined ? {} : { label: input.label }),
            maxRunMinutes,
            ...(input.receiptOnlyOnSuccess === undefined
              ? {}
              : { receiptOnlyOnSuccess: input.receiptOnlyOnSuccess }),
          })
          .pipe(
            Effect.map((right) => ({ _tag: "Right" as const, right })),
            Effect.catchCause((cause) => Effect.succeed({ _tag: "Left" as const, cause })),
          );
        if (forwarded._tag === "Right") {
          return {
            ...forwarded.right,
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
    const jobId = `t3job-${NodeCrypto.randomBytes(6).toString("hex")}` as T3JobId;
    const dir = NodePath.join(jobsDir, jobId);
    const spec: JobSpec = {
      platform,
      command: input.command,
      cwd: input.cwd,
      maxRunMs: maxRunMinutes * 60_000,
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
    const record =
      sql`INSERT INTO t3_jobs (job_id, thread_id, label, command, cwd, dir, unit, state,
        max_run_ms, created_at, wake, receipt_only_on_success)
      VALUES (${jobId}, ${input.threadId}, ${input.label ?? null}, ${input.command}, ${input.cwd},
        ${dir}, ${launch.unit ?? null}, 'running', ${spec.maxRunMs}, ${yield* now}, ${initialWake},
        ${input.receiptOnlyOnSuccess === false ? 0 : 1})`.pipe(
        Effect.mapError(storageError("record")),
      );
    yield* withJobRegistration(input.cwd, validateCwd.pipe(Effect.andThen(record)));
    yield* Effect.try({
      try: () => {
        const launchLogFd = openLaunchLog(dir);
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
        watchLaunch(child, dir);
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

  const list: JobsShape["list"] = Effect.fn("Jobs.list")(function* (input) {
    const limit = Math.min(100, Math.max(1, input?.limit ?? 50));
    const statuses =
      input?.statuses !== undefined && input.statuses.length > 0 ? input.statuses : undefined;
    const predicates = [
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
        startedAt: row.created_at,
        endedAt: row.ended_at,
        exitCode: row.exit_code,
        outputPath: NodePath.join(row.dir, JOB_FILES.output),
      })),
    };
  });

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
    if (
      (row.state !== "running" && row.state !== "queued") ||
      NodeFS.existsSync(NodePath.join(row.dir, JOB_FILES.status))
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

  /**
   * The runner never started: its launch was refused before exec (for example a frozen slice
   * made systemd-run refuse the scope), so the command never ran. Queue the job visibly and
   * relaunch it at a bounded rate until its deadline instead of losing it.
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
    const spawned = yield* Effect.result(
      Effect.try({
        try: () => {
          const launchLogFd = openLaunchLog(row.dir);
          let child: NodeChildProcess.ChildProcess;
          try {
            child = NodeChildProcess.spawn(launch.command, [...launch.args], {
              cwd: row.dir,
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
          watchLaunch(child, row.dir);
          child.unref();
        },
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
    }).pipe(
      Effect.ignore,
      Effect.tap(() =>
        sql`UPDATE t3_jobs SET state = 'queued', unit = ${launch.unit ?? row.unit}
          WHERE job_id = ${row.job_id} AND state IN ('running', 'queued')`.pipe(
          Effect.mapError(storageError("update")),
        ),
      ),
    );
    yield* Effect.logWarning("A T3 job runner never started; queued and relaunching it", {
      jobId: row.job_id,
      attempts,
    });
  });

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
    // The launcher itself reported its refusal (mydrfqlo-1c98614a): no runner is coming, so
    // queue and relaunch at once instead of waiting out the start grace, and wake the owner
    // quoting the refusal while the job stays queued. A runner record still wins over the
    // marker, and past the deadline the lost settle below applies with the refusal in output.
    const launchFailure = readJson<JobLaunchFailure>(
      NodePath.join(row.dir, JOB_FILES.launchFailure),
    );
    const pastDeadline = nowMs - createdMs > row.max_run_ms + DEADLINE_GRACE_MS;
    if (runner !== undefined && row.state === "queued" && runnerAlive(runner)) {
      yield* sql`UPDATE t3_jobs SET state = 'running'
        WHERE job_id = ${row.job_id} AND state = 'queued'`.pipe(
        Effect.mapError(storageError("update")),
      );
    } else if (
      runner === undefined &&
      !pastDeadline &&
      (launchFailure !== undefined || nowMs - createdMs > RUNNER_START_GRACE_MS)
    ) {
      yield* relaunchRunner(row, nowMs);
      if (launchFailure !== undefined) yield* noticeLaunchRefusal(row);
      return;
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

  const wakeCommand = (row: JobRow, notice = false) => {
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
    // The terminal paths share a receipt, including across a crash before updating the job.
    // A refused-launch notice is not the job's end, so it carries its own receipt ids and
    // never consumes the terminal wake the job still owes when it ends.
    const suffix = notice ? ":launch-refused" : "";
    return {
      type: "message.dispatch",
      commandId: CommandId.make(`command:t3-job:${row.job_id}${suffix}`),
      threadId: ThreadId.make(row.thread_id),
      messageId: MessageId.make(`message:t3-job:${row.job_id}${suffix}`),
      text,
      attachments: [],
      notification: {
        source: { kind: "command" },
        outcome: row.state === "exited" ? "completed" : "failed",
        summary: notice
          ? `T3 job ${row.label ?? row.job_id} launch refused, queued for relaunch`
          : `T3 job ${row.label ?? row.job_id} ended`,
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

  /**
   * The owner hears about a refused launch at once, quoting the refusal in output.log,
   * while the job itself stays queued for relaunch. Once only: launch-notice.json records
   * the notice, and a failed dispatch is retried by the next sweep instead of recorded.
   */
  const noticeLaunchRefusal = Effect.fn("Jobs.noticeLaunchRefusal")(function* (row: JobRow) {
    const noticePath = NodePath.join(row.dir, JOB_FILES.launchNotice);
    if (NodeFS.existsSync(noticePath)) return;
    const notedAt = yield* now;
    const writeNotice = Effect.try({
      try: () => NodeFS.writeFileSync(noticePath, notedAt),
      catch: storageError("record the launch notice for"),
    }).pipe(Effect.ignore);
    if (row.wake === "none") return yield* writeNotice;
    const thread = yield* projections
      .findThread(ThreadId.make(row.thread_id))
      .pipe(Effect.mapError(storageError("read the thread of")));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null)
      return yield* writeNotice;
    const sent = yield* Effect.exit(
      threads.dispatch(wakeCommand(row, true)).pipe(
        Effect.mapError(
          (cause) =>
            new JobsError({
              reason: "storage",
              detail: `Could not wake thread ${row.thread_id} for job ${row.job_id}.`,
              cause,
            }),
        ),
      ),
    );
    if (sent._tag === "Failure") {
      yield* Effect.logWarning("Could not wake a thread for its job's refused launch", {
        jobId: row.job_id,
        threadId: row.thread_id,
        cause: sent.cause,
      });
      return;
    }
    yield* writeNotice;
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
