import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { projectLocationFlags } from "./config.ts";
import {
  environmentFlag,
  jsonFlag,
  printJson,
  reportThreadErrors,
  withThreadTools,
} from "./thread.ts";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import {
  OrchestratorMcpJobListResult,
  OrchestratorMcpJobStartResult,
  OrchestratorMcpJobStopResult,
  T3_JOB_DEFAULT_MAX_RUN_MINUTES,
  T3JobStatus,
} from "@t3tools/contracts/orchestratorMcp";

const runCommand = Command.make("run", {
  ...projectLocationFlags,
  command: Argument.String("command").pipe(
    Argument.withDescription("Shell command, quoted as one argument, run with sh -c."),
  ),
  receiptOnlyOnSuccess: Flag.Boolean("receipt-only-on-success").pipe(
    Flag.withDescription(
      "Keep the exit record and output without a wake on success (the default). Failures still wake.",
    ),
  ),
  wakeOnSuccess: Flag.Boolean("wake-on-success").pipe(
    Flag.withDescription(
      "Wake the thread on success too, when this job's completion is how dependent work resumes.",
    ),
  ),
  label: Flag.String("label").pipe(
    Flag.withDescription("Short name for the wake message."),
    Flag.optional,
  ),
  placement: Flag.Literals("placement", ["local", "capacity"]).pipe(
    Flag.withDescription("Run locally or queue a copy of the worktree on a trusted build host."),
    Flag.optional,
  ),
  memoryGiB: Flag.Int("memory-gib").pipe(
    Flag.withDescription("Memory reservation in GiB for capacity placement. Default: 4."),
    Flag.optional,
  ),
  maxMinutes: Flag.Int("max-minutes").pipe(
    Flag.withDescription(
      `Overall deadline in minutes, including queue time. Default: ${T3_JOB_DEFAULT_MAX_RUN_MINUTES}.`,
    ),
    Flag.optional,
  ),
  executionMinutes: Flag.Int("execution-minutes").pipe(
    Flag.withDescription("Capacity job execution deadline in minutes, starting after admission."),
    Flag.optional,
  ),
  thread: Flag.String("thread").pipe(
    Flag.withDescription("Thread to wake when it ends. Default: $T3CODE_THREAD_ID."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Run a long command as a T3 job: it survives T3 restarts, keeps a receipt on success by default and wakes the thread on failure.",
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 job cli" },
      Effect.fn("cli.jobs.run")(function* (tools) {
        const environment = yield* HostProcess.Environment;
        const threadId =
          Option.getOrUndefined(flags.thread) ?? environment.T3CODE_THREAD_ID?.trim();
        const cwd = (yield* Path.Path).resolve(".");
        const placement = Option.getOrUndefined(flags.placement);
        const memoryGiB = Option.getOrUndefined(flags.memoryGiB);
        const executionMinutes = Option.getOrUndefined(flags.executionMinutes);
        const result = yield* tools.call(
          "t3_job_start",
          {
            command: flags.command,
            ...(flags.wakeOnSuccess
              ? { receiptOnlyOnSuccess: false }
              : flags.receiptOnlyOnSuccess
                ? { receiptOnlyOnSuccess: true }
                : {}),
            cwd,
            ...(placement === undefined ? {} : { placement }),
            ...(memoryGiB === undefined ? {} : { memoryGiB }),
            ...(executionMinutes === undefined ? {} : { executionMinutes }),
            ...(threadId === undefined || threadId === "" ? {} : { threadId }),
            ...Option.match(flags.label, { onNone: () => ({}), onSome: (label) => ({ label }) }),
            ...Option.match(flags.maxMinutes, {
              onNone: () => ({}),
              onSome: (maxRunMinutes) => ({ maxRunMinutes }),
            }),
          },
          OrchestratorMcpJobStartResult,
        );
        yield* flags.json
          ? printJson(result)
          : Console.log(
              `Started ${result.jobId}.` +
                (result.executionMinutes === undefined
                  ? ""
                  : ` Overall limit: ${result.maxRunMinutes} min. Execution limit after admission: ${result.executionMinutes} min.`) +
                ` Output: ${result.outputPath}`,
            );
      }),
    ).pipe(reportThreadErrors),
  ),
);

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: Flag.String("thread").pipe(
    Flag.withDescription("Filter to jobs owned by this thread id."),
    Flag.optional,
  ),
  status: Flag.Literals("status", T3JobStatus.literals).pipe(
    Flag.withDescription("Filter by job status."),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withDescription("Maximum number of jobs to return (1-100)."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List running T3 jobs; pass --status for ended ones."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 job cli" },
      Effect.fn("cli.jobs.list")(function* (tools) {
        const threadId = Option.getOrUndefined(flags.thread);
        const status = Option.getOrUndefined(flags.status);
        const limit = Option.getOrUndefined(flags.limit);
        const result = yield* tools.call(
          "t3_job_list",
          {
            ...(threadId === undefined ? {} : { threadId }),
            ...(status === undefined ? {} : { statuses: [status] }),
            ...(limit === undefined ? {} : { limit }),
          },
          OrchestratorMcpJobListResult,
        );
        if (flags.json) {
          yield* printJson(result);
          return;
        }
        if (result.jobs.length === 0) {
          yield* Console.log("No jobs.");
          return;
        }
        for (const job of result.jobs) {
          const label = job.label === null ? "" : ` (${job.label})`;
          yield* Console.log(
            `${job.jobId} [${job.status}]${label} thread=${job.threadId} started=${job.startedAt} output=${job.outputPath}`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const stopCommand = Command.make("stop", {
  ...projectLocationFlags,
  environment: environmentFlag,
  job: Argument.String("job").pipe(Argument.withDescription("The job's id.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Stop a T3 job. It does not wake its thread."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 job cli" },
      Effect.fn("cli.jobs.stop")(function* (tools) {
        const result = yield* tools.call(
          "t3_job_stop",
          { jobId: flags.job },
          OrchestratorMcpJobStopResult,
        );
        yield* flags.json
          ? printJson(result)
          : Console.log(result.state === "ended" ? "Already ended." : "Stopping.");
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const jobCommand = Command.make("job").pipe(
  Command.withDescription(
    "Long commands that outlive T3 restarts and wake their thread when done.",
  ),
  Command.withSubcommands([runCommand, listCommand, stopCommand]),
);
