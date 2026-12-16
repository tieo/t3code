import {
  OrchestratorMcpJobStartResult,
  OrchestratorMcpJobStopResult,
  T3_JOB_DEFAULT_MAX_RUN_MINUTES,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { Argument, Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import { jsonFlag, printJson, reportThreadErrors, withThreadTools } from "./thread.ts";

const runCommand = Command.make("run", {
  ...projectLocationFlags,
  command: Argument.String("command").pipe(
    Argument.withDescription("Shell command, quoted as one argument, run with sh -c."),
  ),
  receiptOnlyOnSuccess: Flag.Boolean("receipt-only-on-success").pipe(
    Flag.withDescription(
      "Keep the exit record and output without a wake on success. Failures still wake.",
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
  toolchainPreset: Flag.String("toolchain").pipe(
    Flag.withDescription("Named toolchain preset advertised by the selected worker."),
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
    "Run a long command as a T3 job: it survives T3 restarts and by default wakes the thread once when it ends.",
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
            ...(flags.receiptOnlyOnSuccess ? { receiptOnlyOnSuccess: true } : {}),
            cwd,
            ...Option.match(flags.toolchainPreset, {
              onNone: () => ({}),
              onSome: (toolchainPreset) => ({ toolchainPreset }),
            }),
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
                ` Output: ${result.outputPath}` +
                (result.toolchainReceiptPath === undefined
                  ? ""
                  : ` Toolchain receipt: ${result.toolchainReceiptPath}`),
            );
      }),
    ).pipe(reportThreadErrors),
  ),
);

const stopCommand = Command.make("stop", {
  ...projectLocationFlags,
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
  Command.withSubcommands([runCommand, stopCommand]),
);
