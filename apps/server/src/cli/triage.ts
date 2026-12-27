// oxlint-disable effecttsgo/node-builtin-import -- hands the user's terminal to a spawned agent CLI and prompts through readline
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadlinePromises from "node:readline/promises";

import { vendorCliInstaller } from "@t3tools/shared/vendorCliInstall";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { isCommandAvailable, resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { buildTriageLaunchPrompt } from "../triage/triagePrompt.ts";
import { describeServerProcess, writeTriageSession } from "../triage/triageSession.ts";
import { baseDirFlag } from "./config.ts";
import { interactiveStdin } from "./consoleStdin.ts";
import { resolveCliCommand, resolveHostCliHint } from "./invocation.ts";

interface TriageAgent {
  readonly id: string;
  readonly command: string;
  readonly label: string;
  readonly stateDirEnv: string;
  readonly defaultStateDir: string;
  readonly promptArgs?: ReadonlyArray<string>;
}

const triageCli = (driver: string) => {
  const definition = vendorCliInstaller(driver)!;
  return { command: definition.binary, label: definition.label };
};

const TRIAGE_AGENTS = [
  {
    id: "claude",
    ...triageCli("claudeAgent"),
    stateDirEnv: "CLAUDE_CONFIG_DIR",
    defaultStateDir: ".claude",
  },
  {
    id: "codex",
    ...triageCli("codex"),
    stateDirEnv: "CODEX_HOME",
    defaultStateDir: ".codex",
  },
  {
    id: "antigravity",
    ...triageCli("antigravity"),
    stateDirEnv: "GEMINI_HOME",
    defaultStateDir: ".gemini",
    promptArgs: ["--prompt-interactive"],
  },
  {
    id: "muse",
    ...triageCli("muse"),
    stateDirEnv: "XDG_STATE_HOME",
    defaultStateDir: ".local/state",
  },
  {
    id: "opencode",
    ...triageCli("opencode"),
    stateDirEnv: "XDG_DATA_HOME",
    defaultStateDir: ".local/share",
    promptArgs: ["--prompt"],
  },
] as const satisfies ReadonlyArray<TriageAgent>;

const resolveAgentStateDir = (agent: TriageAgent) =>
  process.env[agent.stateDirEnv]?.trim() || NodePath.join(NodeOS.homedir(), agent.defaultStateDir);

export class TriageAgentUnavailableError extends Schema.TaggedError<TriageAgentUnavailableError>()(
  "TriageAgentUnavailableError",
  { agent: Schema.String },
) {
  override get message(): string {
    return `\`${this.agent}\` is not installed or was not found on PATH.`;
  }
}

export class TriageAgentSpawnError extends Schema.TaggedError<TriageAgentSpawnError>()(
  "TriageAgentSpawnError",
  { command: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not start \`${this.command}\`.`;
  }
}

export const matchAgentAnswer = <Agent extends { readonly id: string }>(
  agents: ReadonlyArray<Agent>,
  answer: string,
) => {
  const trimmed = answer.trim();
  return (
    agents.find((_, index) => String(index + 1) === trimmed) ??
    agents.find((agent) => agent.id === trimmed.toLowerCase())
  );
};

export const pickAgent = <Agent extends { readonly id: string; readonly label: string }>(
  agents: ReadonlyArray<Agent>,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
) =>
  Effect.promise(async () => {
    const readline = NodeReadlinePromises.createInterface({ input, output });
    // A readline closed by ended input leaves a pending question unsettled, and asking after a
    // close throws, so closing aborts every question.
    const closed = new AbortController();
    readline.once("close", () => closed.abort());
    try {
      const menu = agents
        .map((agent, index) => `  [${String(index + 1)}] ${agent.label}`)
        .join("\n");
      for (;;) {
        const answer = await readline.question(`Run triage with:\n${menu}\n> `, {
          signal: closed.signal,
        });
        const picked = matchAgentAnswer(agents, answer);
        if (picked !== undefined) {
          return picked;
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return undefined;
      }
      throw error;
    } finally {
      readline.close();
    }
  });

const runInteractiveSession = Effect.fn("triage.runInteractiveSession")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  return yield* Effect.callback<number, TriageAgentSpawnError>((resume) => {
    const child = NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.environment,
      // The Windows desktop launcher supplies terminal input through the reopened console.
      stdio: [interactiveStdin(), "inherit", "inherit"],
      shell: input.shell,
    });
    child.once("error", (cause) =>
      resume(Effect.fail(new TriageAgentSpawnError({ command: input.command, cause }))),
    );
    child.once("exit", (code, signal) => resume(Effect.succeed(code ?? (signal === null ? 0 : 1))));
    const exited = Effect.callback<void>((done) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        done(Effect.void);
        return;
      }
      child.once("exit", () => done(Effect.void));
      child.once("error", () => done(Effect.void));
    });
    if (child.pid === undefined) return Effect.void;
    const pid = child.pid;
    if (platform === "win32") {
      // .cmd shims run through cmd.exe, which child.kill() would end without its agent.
      return Effect.sync(() => {
        const taskkill = NodeChildProcess.spawn(
          windowsSystem32Path(env, "taskkill.exe"),
          ["/PID", String(pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true },
        );
        taskkill.once("error", () => child.kill());
        taskkill.once("exit", (code) => code !== 0 && child.kill());
      }).pipe(Effect.andThen(exited));
    }
    return Effect.sync(() => child.kill()).pipe(
      Effect.andThen(exited),
      Effect.timeout("3 seconds"),
      Effect.catch(() => Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(exited))),
    );
  });
});

const describeTriageFiles = (session: {
  readonly promptFilePath: string;
  readonly contextFilePath: string;
}) => [
  "The triage prompt and machine context were written to:",
  `  ${session.promptFilePath}`,
  `  ${session.contextFilePath}`,
];

const agentFlag = Flag.Literals(
  "agent",
  TRIAGE_AGENTS.map(({ id }) => id),
).pipe(
  Flag.withDescription("Agent CLI to use. Default: ask when multiple are installed."),
  Flag.optional,
);

const modelFlag = Flag.String("model").pipe(
  Flag.withDescription("Model passed through to the agent CLI. Default: the agent's default."),
  Flag.optional,
);

export const triageCommand = Command.make("triage", {
  baseDir: baseDirFlag,
  agent: agentFlag,
  model: modelFlag,
}).pipe(
  Command.withDescription(
    "Investigate a T3 Code problem on this machine with a local coding agent, and help file a good issue.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      // Triage is a user-facing feature: always the userdata state, never dev.
      const explicitBaseDir = Option.getOrUndefined(flags.baseDir);
      const envHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
      const baseDir = yield* resolveBaseDir(explicitBaseDir ?? Option.getOrUndefined(envHome));
      const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {});

      const session = yield* writeTriageSession({
        baseDir,
        paths,
        entry: {
          kind: "cli",
          cliVersion: packageJson.version,
          launchedAs: yield* resolveCliCommand("triage"),
        },
        server: yield* describeServerProcess(paths.serverRuntimeStatePath),
      });

      const environment = yield* withVendorCliInstallPath(yield* HostProcess.Environment);
      const installed: Array<TriageAgent> = [];
      for (const agent of TRIAGE_AGENTS) {
        if (yield* isCommandAvailable(agent.command, { env: environment })) {
          installed.push(agent);
        }
      }

      const requested = Option.getOrUndefined(flags.agent);
      let selected: TriageAgent | undefined;
      if (requested !== undefined) {
        selected = installed.find((agent) => agent.id === requested);
        if (selected === undefined) {
          return yield* new TriageAgentUnavailableError({
            agent: TRIAGE_AGENTS.find((agent) => agent.id === requested)?.command ?? requested,
          });
        }
      } else if (installed.length === 1) {
        selected = installed[0];
      } else if (installed.length > 1) {
        // The picker needs terminal output too, or its invisible prompt hangs.
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          const modelArgs = Option.match(flags.model, {
            onNone: () => [],
            onSome: (model) => ["--model", model],
          });
          const rerunCommands = yield* Effect.forEach(installed, (agent) =>
            resolveHostCliHint("triage", flags.baseDir, ["--agent", agent.id, ...modelArgs]),
          );
          process.exitCode = 1;
          yield* Console.error(
            [
              "Multiple supported agent CLIs are installed and this shell is not an interactive terminal.",
              "",
              "Re-run with one of:",
              ...rerunCommands.map((command) => `  ${command}`),
              "",
              ...describeTriageFiles(session),
              "",
              "Or paste the prompt file into any coding agent to run triage by hand.",
            ].join("\n"),
          );
          return;
        }
        const picked = yield* pickAgent(installed);
        if (picked === undefined) {
          yield* Console.log("\nNo agent started.");
          return;
        }
        selected = picked;
      }

      // Windows .cmd shims cannot carry multiline argv; the prompt file also serves as the paste fallback.
      const { sessionDir, promptFilePath } = session;

      if (selected === undefined) {
        yield* Console.log(
          [
            `No supported agent CLI (${TRIAGE_AGENTS.map(({ command }) => command).join(", ")}) was found on this machine.`,
            "",
            ...describeTriageFiles(session),
            "",
            "Paste the prompt file into any coding agent to run triage by hand.",
          ].join("\n"),
        );
        return;
      }

      const model = Option.getOrUndefined(flags.model);
      const launchPrompt = buildTriageLaunchPrompt(promptFilePath);
      // The agent starts in the session directory, so a PATH match relative to this one would
      // be searched from there. Windows keeps the bare name for its .cmd shim handling.
      const onPath =
        (yield* HostProcess.Platform) === "win32"
          ? null
          : yield* resolveCommandPath(selected.command, { env: environment });
      const command = onPath === null ? selected.command : NodePath.resolve(onPath);
      const modelArgs = model === undefined ? [] : ["--model", model];
      // OpenCode 2 accepts a model in its interactive mini command; OpenCode 1 accepts it at root.
      const prefix = yield* Effect.gen(function* () {
        if (selected.id !== "opencode" || model === undefined) return [];
        const version = yield* resolveSpawnCommand(command, ["--version"], { env: environment });
        return yield* Effect.promise(
          (signal) =>
            new Promise<ReadonlyArray<string>>((resolve) => {
              NodeChildProcess.execFile(
                version.command,
                [...version.args],
                {
                  env: environment,
                  shell: version.shell,
                  signal,
                  timeout: 5000,
                  windowsHide: true,
                },
                (error, stdout) => resolve(!error && /\bv?2\./.test(stdout.trim()) ? ["mini"] : []),
              );
            }),
        );
      });
      const spawnSpec = yield* resolveSpawnCommand(
        command,
        [...prefix, ...modelArgs, ...(selected.promptArgs ?? []), launchPrompt],
        { env: environment },
      );
      yield* Console.log(`Starting ${selected.label}. It will ask what went wrong.\n`);
      const exitCode = yield* runInteractiveSession({ ...spawnSpec, cwd: sessionDir, environment });
      if (exitCode !== 0) {
        process.exitCode = exitCode;
        yield* Console.log(
          [
            "",
            `${selected.label} exited with code ${String(exitCode)}.`,
            "",
            `${selected.label} keeps its state in ${resolveAgentStateDir(selected)}.`,
            `If that drive is out of space, free some up or set ${selected.stateDirEnv} to a folder on another drive.`,
            "",
            ...describeTriageFiles(session),
            "",
            `To retry, start \`${selected.command}\` yourself with any flags it suggested, or use any coding agent, and give it this prompt:`,
            launchPrompt,
          ].join("\n"),
        );
      }
    }),
  ),
);
