import { graphemePrefix } from "@t3tools/shared/graphemes";

import {
  NonBlankString,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadCompactWindowTokens,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  MonitorFailedRun,
  OrchestrationV2DispatchCommandResult,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  OrchestratorMcpQueueRecoveryReceipt,
  OrchestratorMcpQueueRecoveryRequest,
  OrchestratorMcpQueueCancelAllResult,
  OrchestratorMcpQueueList,
  OrchestratorMcpThreadActivityResult,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadPullRequest,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitResult,
  type OrchestratorMcpQueueEntry,
  type OrchestratorMcpRuntimeMode,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadListRow,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadStatus,
  type OrchestratorMcpModelSwitch,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import { ProjectTrackedFolders } from "@t3tools/contracts/project";
import { ThreadMetadataMcpUpdateResult } from "@t3tools/contracts/threadMetadataMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerConfig from "../config.ts";
import { mcpToolSession, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import { isNativeMaintenanceCommand } from "../orchestration-v2/CommandPolicy.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { AcpMcpBridgeError } from "../mcp/AcpMcpStdioBridge.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { readKeptCliToken } from "./keptCliToken.ts";

/**
 * Short enough that a run which stops to ask the user something is noticed
 * soon, since `t3_thread_wait` only returns on a terminal run.
 */
const WAIT_SLICE_MS = 15_000;
const WAKE_GRACE_MS = 10_000;
const WAKE_POLL_MS = 500;
const TERMINAL_RUN_STATUSES = new Set<OrchestratorMcpThreadRun["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
const READ_PAGE_LIMIT = 100;
const RUN_LOOKUP_LIMIT = 50;
const READ_ITEM_MAX_CHARS = 20_000;
const TITLE_MAX_CHARS = 80;

export class ThreadServerNotRunningError extends Schema.TaggedError<ThreadServerNotRunningError>()(
  "ThreadServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No running T3 Code server uses ${this.baseDir}. Start T3 Code, then retry.`;
  }
}

export class ThreadServerUnreachableError extends Schema.TaggedError<ThreadServerUnreachableError>()(
  "ThreadServerUnreachableError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Could not reach the T3 Code server at ${this.origin}.${reason}`;
  }
}

class ThreadSignInRefusedError extends Schema.TaggedError<ThreadSignInRefusedError>()(
  "ThreadSignInRefusedError",
  { origin: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `The T3 Code server at ${this.origin} refused the session this command just signed in with. Check that this t3 uses the same T3 Code home as the server.`;
  }
}

export class ThreadToolFailedError extends Schema.TaggedError<ThreadToolFailedError>()(
  "ThreadToolFailedError",
  { tool: Schema.String, detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

/** The server answered that it has no such tool: it predates the tool, or hides it from this session. */
class ThreadToolMissingError extends Schema.TaggedError<ThreadToolMissingError>()(
  "ThreadToolMissingError",
  { tool: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `This T3 Code server has no ${this.tool} tool. Update T3 Code, then retry.`;
  }
}

export class ThreadUsageError extends Schema.TaggedError<ThreadUsageError>()("ThreadUsageError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

export class ThreadProjectNotFoundError extends Schema.TaggedError<ThreadProjectNotFoundError>()(
  "ThreadProjectNotFoundError",
  { identifier: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No T3 Code project matches '${this.identifier}'. Pass a project id or a path inside a project.`;
  }
}

/** Exit code 2 lets a script tell "needs a human" apart from a failed run. */
export class ThreadNeedsInputError extends Schema.TaggedError<ThreadNeedsInputError>()(
  "ThreadNeedsInputError",
  { threadId: ThreadId },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = 2;

  override get message(): string {
    return `Thread ${this.threadId} is waiting for an answer. Open it in T3 Code to respond.`;
  }
}

export class ThreadRunEndedError extends Schema.TaggedError<ThreadRunEndedError>()(
  "ThreadRunEndedError",
  { threadId: ThreadId, status: Schema.String, error: Schema.optional(Schema.String) },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.error === undefined ? "." : `: ${this.error}`;
    return `Thread ${this.threadId} stopped with status ${this.status}${reason}`;
  }
}

const ThreadCliError = Schema.Union([
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadSignInRefusedError,
  ThreadToolFailedError,
  ThreadToolMissingError,
  ThreadUsageError,
  ThreadProjectNotFoundError,
  ThreadNeedsInputError,
  ThreadRunEndedError,
]);
const isThreadCliError = Schema.is(ThreadCliError);

/**
 * These errors are expected outcomes for a script, so they print as one line
 * on stderr instead of the runtime's logged stack trace.
 */
export const reportThreadErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isThreadCliError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

const decodeFailureText = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestratorMcpFailure));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const printJson = (value: unknown) => Console.log(encodeJson(value));

const ToolResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
  ),
});

const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);

const ProjectListResult = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: ProjectId,
      title: Schema.String,
      workspaceRoot: Schema.String,
      trackedFolders: Schema.optional(ProjectTrackedFolders),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.Int),
});

const ThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  runId: Schema.NullOr(RunId),
  environmentId: Schema.optional(Schema.String),
});

const toolFailureDetail = (result: typeof ToolResult.Type) => {
  const text = result.content?.find((part) => part.text !== undefined)?.text ?? "";
  return Option.match(decodeFailureText(text), {
    onNone: () => text || "The tool call failed.",
    onSome: (failure) => failure.message,
  });
};

/** JSON-RPC's invalid params: the arguments failed the tool's schema. */
const INVALID_PARAMS = -32602;
const rpcErrorDetail = (error: { readonly code: number; readonly message: string }) => {
  const message = error.message.replaceAll(/\s*\n\s*/g, " ");
  return error.code === INVALID_PARAMS
    ? `The server refused the arguments: ${message}`
    : `The server refused the request: ${message}`;
};

const makeThreadTools = (session: McpToolSession, origin: string) => {
  const unexpected = (tool: string) =>
    new ThreadToolFailedError({
      tool,
      detail: `The server sent an unexpected ${tool} result. Update the t3 CLI to match the server.`,
    });
  return {
    call: Effect.fn("cli.thread.callTool")(function* <S extends Schema.Decoder<unknown>>(
      tool: string,
      args: Readonly<Record<string, unknown>>,
      schema: S,
    ): Effect.fn.Return<
      S["Type"],
      ThreadServerUnreachableError | ThreadToolFailedError | ThreadToolMissingError
    > {
      const raw = yield* session.call(tool, args).pipe(
        Effect.mapError((cause) =>
          cause.rpcError === undefined
            ? new ThreadServerUnreachableError({ origin, cause })
            : // Effect's MCP server words an unknown or hidden tool exactly this way.
              cause.rpcError.code === -32602 &&
                cause.rpcError.message === `Tool '${tool}' not found`
              ? new ThreadToolMissingError({ tool })
              : new ThreadToolFailedError({ tool, detail: rpcErrorDetail(cause.rpcError) }),
        ),
      );
      const result = yield* decodeToolResult(raw).pipe(Effect.mapError(() => unexpected(tool)));
      if (result.isError === true) {
        return yield* new ThreadToolFailedError({ tool, detail: toolFailureDetail(result) });
      }
      return yield* Schema.decodeUnknownEffect(schema)(result.structuredContent).pipe(
        Effect.mapError(() => unexpected(tool)),
      );
    }),
  };
};
export type ThreadTools = ReturnType<typeof makeThreadTools>;

export const ThreadToolSessionConnector = Context.Reference<typeof mcpToolSession>(
  "@t3tools/server/cli/thread/ThreadToolSessionConnector",
  {
    defaultValue: () => mcpToolSession,
  },
);

/** Sends every thread, project and provider tool call to a linked environment, over the server's peer link. */
export const withEnvironment = (tools: ThreadTools, environmentId: string): ThreadTools => ({
  call: <S extends Schema.Decoder<unknown>>(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    schema: S,
  ) =>
    tools.call(
      tool,
      tool.startsWith("t3_thread_") ||
        tool.startsWith("t3_project_") ||
        tool.startsWith("t3_provider") ||
        tool === "t3_job_list" ||
        tool === "t3_job_stop" ||
        tool === "t3_pending_request" ||
        tool === "t3_queue"
        ? { ...args, environmentId }
        : args,
      schema,
    ),
});

export const environmentFlag = Flag.String("environment").pipe(
  Flag.withDescription(
    "Id of a linked environment to act in, reached over this server's peer link. Omit for this machine.",
  ),
  Flag.optional,
);

/**
 * Signs in as an MCP client of the running server, the same way an outside
 * agent does, with the session the CLI keeps for this label.
 */
export const withThreadTools = Effect.fn("cli.thread.withThreadTools")(function* <A, E, R>(
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly json: boolean;
    readonly clientLabel?: string;
    /** Names this command's answers in place of `clientLabel`, without a session of its own. */
    readonly answerName?: string;
    readonly environment?: Option.Option<string>;
  },
  run: (tools: ThreadTools) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
  );
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  const origin = runtimeState.value.origin;
  // Loads the database code, which help and a stopped server never need.
  return yield* Effect.gen(function* () {
    const label = flags.clientLabel ?? "t3 thread cli";
    const key = `mcp:full-access:${label}`;
    const connectSession = yield* ThreadToolSessionConnector;
    const connect = (token: string) =>
      connectSession({
        endpoint: new URL("/mcp", origin).href,
        authorization: `Bearer ${token}`,
        clientName: "t3-thread-cli",
        ...(flags.answerName === undefined || flags.answerName === ""
          ? {}
          : {
              headers: {
                // The server keeps this many; a longer header can pass a proxy's size limit.
                [McpInvocationContext.CLIENT_LABEL_HEADER]: encodeURIComponent(
                  Array.from(flags.answerName)
                    .slice(0, McpInvocationContext.LABEL_HEADER_MAX_LENGTH)
                    .join(""),
                ),
              },
            }),
      });
    const unreachable = (cause: AcpMcpBridgeError) =>
      cause.status === 401
        ? new ThreadSignInRefusedError({ origin })
        : new ThreadServerUnreachableError({ origin, cause });
    const signIn = Effect.gen(function* () {
      const { issueThreadCliToken } = yield* Effect.promise(() => import("./threadSession.ts"));
      const token = yield* issueThreadCliToken({ config, key, label, minimumLogLevel });
      return yield* connect(token).pipe(Effect.mapError(unreachable));
    });
    const kept = yield* readKeptCliToken(key).pipe(
      Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
    );
    const session = yield* Option.match(kept, {
      onNone: () => signIn,
      onSome: (token) =>
        connect(token).pipe(
          Effect.asSome,
          // A revoked kept session is answered with 401; signing in again replaces it.
          Effect.catchIf(
            (cause) => cause.status === 401,
            () => Effect.succeed(Option.none<McpToolSession>()),
          ),
          Effect.mapError(unreachable),
          Effect.flatMap(Option.match({ onSome: Effect.succeed, onNone: () => signIn })),
        ),
    });
    const tools = makeThreadTools(session, origin);
    return yield* run(
      Option.match(flags.environment ?? Option.none(), {
        onNone: () => tools,
        onSome: (environmentId) => withEnvironment(tools, environmentId),
      }),
    );
  }).pipe(Effect.scoped, Effect.provideService(References.MinimumLogLevel, minimumLogLevel));
});

const readMessageArgument = Effect.fn("cli.thread.readMessage")(function* (argument: string) {
  const text =
    argument === "-"
      ? yield* Stdio.Stdio.pipe(
          Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
        )
      : argument;
  if (text.trim().length === 0) {
    return yield* new ThreadUsageError({ detail: "The message is empty." });
  }
  return text;
});

const ThreadPullRequestPage = Schema.Struct({
  pullRequests: Schema.Array(
    OrchestratorMcpThreadPullRequest.mapFields(Struct.omit(["watchStartedAt"])),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});

/** Thread results preview at most 5 open pull requests; --json prints every linked one. */
const withAllPullRequests = Effect.fn("cli.thread.withAllPullRequests")(function* <
  T extends Pick<OrchestratorMcpThreadListRow, "threadId" | "pullRequests" | "pullRequestCount">,
>(tools: ThreadTools, thread: T) {
  const preview = thread.pullRequests ?? [];
  if ((thread.pullRequestCount ?? 0) <= preview.length) return thread;
  const linked: Array<(typeof ThreadPullRequestPage.Type)["pullRequests"][number]> = [];
  let cursor: string | null = null;
  do {
    const page: typeof ThreadPullRequestPage.Type = yield* tools.call(
      "list_thread_pull_requests",
      { threadId: thread.threadId, ...(cursor === null ? {} : { cursor }) },
      ThreadPullRequestPage,
    );
    linked.push(...page.pullRequests);
    cursor = page.nextCursor;
  } while (cursor !== null);
  const keyOf = (pr: { host: string; repository: string; number: number }) =>
    `${pr.host}/${pr.repository}#${pr.number}`;
  const previewByKey = new Map(preview.map((pr) => [keyOf(pr), pr]));
  return {
    ...thread,
    pullRequests: linked.map(
      (pr) => previewByKey.get(keyOf(pr)) ?? { ...pr, watchStartedAt: null },
    ),
  };
});

export const listAllProjects = Effect.fn("cli.thread.listAllProjects")(function* (
  tools: ThreadTools,
) {
  const projects: Array<(typeof ProjectListResult.Type)["projects"][number]> = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: typeof ProjectListResult.Type = yield* tools.call(
      "t3_project_list",
      { cursor, limit: 100 },
      ProjectListResult,
    );
    projects.push(...page.projects);
    cursor = page.nextCursor;
  }
  return projects;
});

/** The checkouts of the git repository at `directory`, or none outside a repository. */
const listGitCheckouts = Effect.fn("cli.thread.listGitCheckouts")(function* (directory: string) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const env = unsetInheritedRepositoryEnv(process.env, yield* HostProcess.Platform);
  const list = (args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command: "git",
        args: ["worktree", "list", "--porcelain", ...args],
        cwd: directory,
        env,
      })
      .pipe(
        Effect.option,
        Effect.map((result) =>
          Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
        ),
      );
  // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
  const stdout = (yield* list(["-z"])) ?? (yield* list([]))?.replaceAll("\n", "\0") ?? "";
  return stdout.split("\0\0").flatMap((record) => {
    const [first = "", ...attributes] = record.split("\0");
    const prunable = attributes.some((attribute) => attribute.startsWith("prunable"));
    return first.startsWith("worktree ") && !attributes.includes("bare") && !prunable
      ? [first.slice("worktree ".length)]
      : [];
  });
});

const PROJECT_ID_PATTERN =
  /^(?:[a-z][a-z0-9-]*:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A project id, or a path inside a project's folder (deepest project wins).
 * A path inside a git worktree resolves as the same path in the repository's
 * other checkouts. When no registered root matches either way, an explicitly
 * tracked folder resolves to its project by the same rules.
 */
export const resolveProject = Effect.fn("cli.thread.resolveProject")(function* (
  tools: ThreadTools,
  identifier: string,
) {
  const projects = yield* listAllProjects(tools);
  const byId = projects.find((project) => project.id === identifier);
  if (byId !== undefined) return byId;

  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  // Stored roots keep the path the project was added with, which may pass
  // through a symlink (macOS /tmp), so both sides compare as real paths.
  const realPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  const requestedPath = path.resolve(
    yield* HostProcess.WorkingDirectory,
    yield* expandHomePath(identifier),
  );
  const resolveExisting = (value: string) =>
    fileSystem.realPath(value).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.orElseSucceed(() => value),
    );
  const resolvedTarget = yield* resolveExisting(requestedPath);
  // A shell can leave a trailing CR on an id read from a CRLF file. Respect literal
  // paths first, but never treat a padded id as a new file in the cwd's project.
  const trimmedId = identifier.trim();
  if (resolvedTarget === undefined && PROJECT_ID_PATTERN.test(trimmedId)) {
    const project = projects.find((project) => project.id === trimmedId);
    if (project !== undefined) return project;
    return yield* new ThreadProjectNotFoundError({ identifier: trimmedId });
  }
  const target = resolvedTarget ?? requestedPath;
  const roots = yield* Effect.forEach(projects, (project) =>
    Effect.map(resolveExisting(project.workspaceRoot), (resolved) => ({
      project,
      root: resolved ?? project.workspaceRoot,
      absent: resolved === undefined,
    })),
  );
  const contains = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };
  const containingRoots = (candidate: string, originalPath?: string) => {
    // Projects can register the same directory through separate symlinks.
    const matchingPathLength = (root: string) =>
      originalPath !== undefined && contains(root, originalPath) ? root.length : 0;
    return roots
      .filter(({ root }) => contains(root, candidate))
      .toSorted(
        (left, right) =>
          right.root.length - left.root.length ||
          matchingPathLength(right.project.workspaceRoot) -
            matchingPathLength(left.project.workspaceRoot),
      );
  };

  const projectNotFound = () => new ThreadProjectNotFoundError({ identifier });
  const selectProject = Effect.fnUntraced(function* (matches: typeof roots) {
    const [first, second] = matches;
    if (first === undefined) return yield* projectNotFound();
    // A Windows registration can keep different casing from the path returned by realPath.
    const sameRoot = (value: string) => path.relative(first.root, value) === "";
    if (!second || !sameRoot(second.root) || contains(first.project.workspaceRoot, requestedPath)) {
      return first.project;
    }
    // An unregistered symlink can lead into a folder registered under several names.
    // Prefer the physical path if registered, never the first alias in list order.
    const tied = matches.filter(({ root }) => sameRoot(root));
    const physical = tied.find(({ project }) => sameRoot(project.workspaceRoot));
    if (physical) return physical.project;
    const names = tied.map(({ project }) => `${project.title} (${project.id})`);
    return yield* new ThreadUsageError({
      detail: `'${identifier}' matches several projects: ${names.join(", ")}. Pass a project id instead.`,
    });
  });
  const containing = containingRoots(target, requestedPath);
  if (resolvedTarget !== undefined && containing.length > 0) {
    return yield* selectProject(containing);
  }
  const containingMatch = containing[0];
  const statIfExists = (value: string) =>
    fileSystem.stat(value).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.mapError(projectNotFound),
    );
  // Git needs an existing cwd, so a path that doesn't exist yet resolves
  // through its nearest existing ancestor.
  let existing = target;
  let info = yield* statIfExists(existing);
  while (info === undefined) {
    const parent = path.dirname(existing);
    if (parent === existing) return yield* projectNotFound();
    existing = parent;
    info = yield* statIfExists(existing);
  }
  let gitDirectory = info.type === "File" ? path.dirname(target) : target;
  let checkoutTarget = target;
  if (resolvedTarget === undefined || existing !== target) {
    if (existing !== target && info.type !== "Directory") return yield* projectNotFound();
    gitDirectory = yield* realPath(existing);
    checkoutTarget = path.join(gitDirectory, path.relative(existing, target));
    if (info.type === "File") gitDirectory = path.dirname(gitDirectory);
    const canonical = containingRoots(checkoutTarget, requestedPath);
    if (canonical[0] !== undefined) {
      // A registration whose own root is absent only matches by spelling; keep it unless the
      // canonical match is closer.
      const depth = (root: string, candidate: string) => {
        const relative = path.relative(root, candidate);
        return relative === "" ? 0 : relative.split(path.sep).length;
      };
      return containingMatch?.absent &&
        depth(containingMatch.root, target) <= depth(canonical[0].root, checkoutTarget)
        ? containingMatch.project
        : yield* selectProject(canonical);
    }
  }
  if (containingMatch?.absent) return containingMatch.project;

  const resolveTrackedFolder = Effect.fnUntraced(function* (linkedTargets: readonly string[] = []) {
    const tracked = yield* Effect.forEach(projects, (project) =>
      Effect.gen(function* () {
        const trackedRoots = yield* Effect.forEach(
          (project.trackedFolders ?? []).filter((folder) => folder.discovered !== true),
          (folder) => realPath(folder.path),
        );
        return { project, trackedRoots };
      }),
    );
    const matches = new Map<ProjectId, (typeof projects)[number]>();
    for (const candidate of [checkoutTarget, ...linkedTargets]) {
      let deepest = 0;
      const closest = [];
      for (const { project, trackedRoots } of tracked) {
        for (const root of trackedRoots) {
          if (root.length < deepest || !contains(root, candidate)) continue;
          if (root.length > deepest) closest.length = 0;
          deepest = root.length;
          closest.push(project);
        }
      }
      for (const project of closest) matches.set(project.id, project);
      if (candidate === checkoutTarget && matches.size > 0) break;
    }
    const [match, ...others] = matches.values();
    if (match === undefined) return yield* projectNotFound();
    if (others.length > 0) {
      const names = [match, ...others].map((project) => `${project.title} (${project.id})`);
      return yield* new ThreadUsageError({
        detail: `'${identifier}' is in a folder tracked by several projects: ${names.join(", ")}. Pass a project id instead.`,
      });
    }
    return match;
  });

  const listed = yield* listGitCheckouts(gitDirectory).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, realPath)),
    Effect.provide(ProcessRunner.layer),
  );
  const ownCheckout = listed
    .filter((checkout) => contains(checkout, checkoutTarget))
    .toSorted((left, right) => right.length - left.length)[0];
  if (ownCheckout === undefined) return yield* resolveTrackedFolder();
  const relative = path.relative(ownCheckout, checkoutTarget);
  const matches = new Map<ProjectId, (typeof projects)[number]>();
  const linkedTargets = listed
    .filter((checkout) => checkout !== ownCheckout)
    .map((checkout) => path.join(checkout, relative));
  for (const candidate of linkedTargets) {
    const checkoutMatches = containingRoots(candidate);
    const deepestLength = checkoutMatches[0]?.root.length;
    for (const { project, root } of checkoutMatches) {
      if (root.length !== deepestLength) break;
      matches.set(project.id, project);
    }
  }
  const [match, ...others] = matches.values();
  if (match === undefined) return yield* resolveTrackedFolder(linkedTargets);
  if (others.length > 0) {
    const names = [match, ...others].map((project) => `${project.title} (${project.id})`);
    return yield* new ThreadUsageError({
      detail: `'${identifier}' is in a git worktree shared by several projects: ${names.join(", ")}. Pass a project id instead.`,
    });
  }
  return match;
});

/** Every item on a timeline view, oldest first. */
const readTimeline = Effect.fn("cli.thread.readTimeline")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  view: "messages" | "activity",
) {
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let afterPosition: number | null = -1;
  let page: OrchestratorMcpThreadReadResult;
  do {
    page = yield* tools.call(
      "t3_thread_read",
      {
        threadId,
        view,
        limit: READ_PAGE_LIMIT,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
        afterPosition,
      },
      OrchestratorMcpThreadReadResult,
    );
    items.push(...page.items);
    afterPosition = page.nextPosition;
  } while (page.hasMore && afterPosition !== null);
  return items;
});

/** The server's words for an argument it does not know, from servers that predate it. */
const refusesArgument = (error: ThreadToolFailedError, argument: string) =>
  error.tool === "t3_thread_read" &&
  /Unknown arguments?/.test(error.detail) &&
  error.detail.includes(`"${argument}"`);

/**
 * A run's own items on a timeline view, oldest first: its newest page of them. Positions follow
 * item ordinals, which a long turn carries past the next run's, so only the server's run filter
 * can tell which items are the run's. A server that predates the filter is read whole.
 */
const readRunItems = Effect.fn("cli.thread.readRunItems")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  view: "messages" | "activity",
) {
  return yield* tools
    .call(
      "t3_thread_read",
      {
        threadId,
        runId,
        view,
        limit: READ_PAGE_LIMIT,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
      },
      OrchestratorMcpThreadReadResult,
    )
    .pipe(
      Effect.map((page) => page.items.filter((item) => item.runId === runId)),
      Effect.catchIf(
        (error) => error._tag === "ThreadToolFailedError" && refusesArgument(error, "runId"),
        () =>
          readTimeline(tools, threadId, view).pipe(
            Effect.map((items) => items.filter((item) => item.runId === runId)),
          ),
      ),
    );
});

// After a reconnect, the provider's withdrawn draft can sort after the reply that replaced it.
const isWithdrawnReply = (item: OrchestratorMcpThreadTimelineItem) =>
  item.type === "assistant_message" && item.status === "cancelled" && item.text === "";

/**
 * The latest `count` user and assistant messages, oldest first. Positions
 * count every timeline item, so the read starts near the end and widens
 * backward only while tool and plan items leave too few messages.
 */
export const readLatestMessages = Effect.fn("cli.thread.readLatestMessages")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  count: number,
) {
  let { thread } = yield* tools.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: 1 },
    OrchestratorMcpThreadReadResult,
  );
  if (count === 0) return { thread, messages: [] };
  let messages: Array<OrchestratorMcpThreadTimelineItem> = [];
  // The newest window has no upper bound, so items added since the first
  // read are still shown.
  let before: number | undefined;
  let start = thread.itemCount;
  let span = Math.max(count, READ_PAGE_LIMIT);
  do {
    const end = before;
    start = Math.max(0, start - span);
    const window: Array<OrchestratorMcpThreadTimelineItem> = [];
    let afterPosition = start - 1;
    let page: OrchestratorMcpThreadReadResult;
    do {
      page = yield* tools.call(
        "t3_thread_read",
        {
          threadId,
          view: "messages",
          limit: READ_PAGE_LIMIT,
          maxCharsPerItem: READ_ITEM_MAX_CHARS,
          runLimit: 1,
          afterPosition,
        },
        OrchestratorMcpThreadReadResult,
      );
      window.push(
        ...page.items.filter(
          (item) =>
            (item.type === "user_message" || item.type === "assistant_message") &&
            !isWithdrawnReply(item) &&
            (end === undefined || item.position < end),
        ),
      );
      afterPosition = page.nextPosition ?? Number.POSITIVE_INFINITY;
    } while (page.hasMore && afterPosition < (end ?? Number.POSITIVE_INFINITY) - 1);
    // Only the first read carries pull request previews; later pages omit them.
    thread = Object.assign({}, thread, page.thread);
    // A window can hold the whole --messages count, too many to spread as arguments.
    messages = window.concat(messages);
    before = start;
    span *= 2;
  } while (messages.length < count && start > 0);
  return { thread, messages: messages.slice(Math.max(0, messages.length - count)) };
});

/** Every message waiting in a thread's queue, in the order the queue delivers them. */
const readQueue = Effect.fn("cli.thread.readQueue")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
) {
  const entries: Array<OrchestratorMcpQueueEntry> = [];
  let cursor: number | null = 0;
  do {
    const page: OrchestratorMcpQueueList = yield* tools.call(
      "t3_queue",
      { threadId, action: "list", cursor, limit: 100 },
      OrchestratorMcpQueueList,
    );
    entries.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return entries;
});

/** Item text past the read's per-item cap. */
const readFullText = Effect.fn("cli.thread.readFullText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  item: OrchestratorMcpThreadTimelineItem,
) {
  let text = item.text ?? "";
  let nextTextOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
  while (nextTextOffset !== null) {
    const page = yield* tools.call(
      "t3_thread_read",
      {
        threadId,
        itemId: item.itemId,
        textOffset: nextTextOffset,
        runLimit: 1,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
      },
      OrchestratorMcpThreadReadResult,
    );
    const chunk = page.items.find((candidate) => candidate.itemId === item.itemId);
    if (chunk === undefined) break;
    text += chunk.text ?? "";
    nextTextOffset = chunk.textTruncated ? (chunk.nextTextOffset ?? null) : null;
  }
  return text;
});

/** The run's last assistant message, or its last error when it did not complete. */
const runResultText = Effect.fn("cli.thread.runResultText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  type: "assistant_message" | "error",
) {
  const items = yield* readRunItems(
    tools,
    threadId,
    runId,
    type === "assistant_message" ? "messages" : "activity",
  );
  const item = items.findLast(
    (candidate) => candidate.type === type && !isWithdrawnReply(candidate),
  );
  return item === undefined ? null : yield* readFullText(tools, threadId, item);
});

/** The latest run's last error once it ended without completing, else null. */
export const latestRunError = Effect.fn("cli.thread.latestRunError")(function* (
  tools: ThreadTools,
  thread: Pick<OrchestratorMcpThreadDetail, "threadId" | "status" | "latestRunId">,
) {
  const { status, latestRunId } = thread;
  if (latestRunId === null || status === "idle" || status === "completed") return null;
  if (!TERMINAL_RUN_STATUSES.has(status)) return null;
  return yield* runResultText(tools, thread.threadId, latestRunId, "error");
});

type WaitOutcome =
  | {
      readonly type: "ended";
      readonly runId: RunId | null;
      readonly status: OrchestratorMcpThreadStatus;
      readonly output?: Schema.Json;
    }
  | { readonly type: "needs_input" };

/**
 * Whether the thread has nothing left to do: no active run and no delegated
 * or background work. Only then is the work a later wait settles on this
 * send's own.
 */
const threadIsIdle = Effect.fn("cli.thread.threadIsIdle")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
) {
  const waited = yield* tools.call(
    "t3_thread_wait",
    { threadId, timeoutMs: 1, untilDelegatedWorkSettled: true },
    OrchestratorMcpThreadWaitResult,
  );
  return !waited.timedOut;
});

/**
 * The runs after `runId`, and whether one holds a message someone sent.
 * Background work wakes a run with a notification, never a user message, so
 * such a run is another request and its reply is not this one's.
 */
const runsAfter = Effect.fn("cli.thread.runsAfter")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
) {
  const { recentRuns } = yield* tools.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: RUN_LOOKUP_LIMIT },
    OrchestratorMcpThreadReadResult,
  );
  const own = recentRuns.find((run) => run.runId === runId);
  if (own === undefined) return { later: [], sent: true };
  const later = recentRuns.filter((run) => run.ordinal > own.ordinal);
  if (later.length === 0) return { later, sent: false };
  const sent = yield* Effect.forEach(later, (run) =>
    readRunItems(tools, threadId, run.runId, "messages"),
  ).pipe(
    Effect.map((runs) => runs.some((items) => items.some((item) => item.type === "user_message"))),
  );
  return { later, sent };
});

/**
 * Waits for this exact run, following a restart to its continuation, so a
 * message another client sends meanwhile cannot stand in for its result.
 * With `followWakes`, a completed run is followed further to the runs its
 * background work wakes, as long as no one else sends to the thread.
 */
export const waitForRun = Effect.fn("cli.thread.waitForRun")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  followWakes = false,
) {
  const waitSlice = (timeoutMs: number, untilDelegatedWorkSettled?: true) =>
    tools.call(
      "t3_thread_wait",
      {
        threadId,
        runId,
        timeoutMs,
        ...(untilDelegatedWorkSettled ? { untilDelegatedWorkSettled } : {}),
      },
      OrchestratorMcpThreadWaitResult,
    );
  const ended = (waited: OrchestratorMcpThreadWaitResult) =>
    ({
      type: "ended",
      runId: waited.runId,
      status: waited.status,
      ...(waited.output === undefined ? {} : { output: waited.output }),
    }) satisfies WaitOutcome;
  const ownRun = Effect.gen(function* () {
    while (true) {
      const waited = yield* waitSlice(WAIT_SLICE_MS);
      if (!waited.timedOut) return ended(waited);
      // A pending request on this run, or on an earlier run this one is queued
      // behind, blocks it until someone answers.
      const { thread } = yield* tools.call(
        "t3_thread_read",
        { threadId, limit: 1, runLimit: 1 },
        OrchestratorMcpThreadReadResult,
      );
      if (thread.pendingRequestCount > 0) {
        // The count is thread-wide: if this run ended since the slice, the
        // request belongs to a later run.
        const recheck = yield* waitSlice(1);
        return recheck.timedOut ? ({ type: "needs_input" } satisfies WaitOutcome) : ended(recheck);
      }
    }
  });
  const outcome = yield* ownRun;
  if (!followWakes || outcome.type !== "ended" || outcome.status !== "completed") return outcome;
  const finalRunId = outcome.runId ?? runId;
  // A provider records the run that background work wakes only after that
  // work has ended, so the thread briefly looks settled in between.
  const wakeRunRecorded = Effect.gen(function* () {
    for (let waited = 0; waited < WAKE_GRACE_MS; waited += WAKE_POLL_MS) {
      yield* Effect.sleep(WAKE_POLL_MS);
      const after = yield* runsAfter(tools, threadId, finalRunId);
      if (after.sent) return false;
      if (after.later.length > 0) return true;
    }
    return false;
  });
  let workOutlivedRun = false;
  while (true) {
    const waited = yield* waitSlice(WAIT_SLICE_MS, true);
    // `resultRun` is the thread's latest finished run, whoever sent it.
    const result = waited.timedOut ? undefined : waited.resultRun;
    // A later run can submit the result the asked run owes, so read it again.
    const settled = waited.output === undefined ? outcome : { ...outcome, output: waited.output };
    const after = yield* runsAfter(tools, threadId, finalRunId);
    if (after.sent) return settled;
    if (!waited.timedOut) {
      if (result !== undefined && after.later.some((run) => run.runId === result.runId)) {
        // A run that work woke was not asked for the result; the run before it holds it.
        return {
          type: "ended",
          runId: result.runId,
          status: result.status,
          ...(settled.output === undefined ? {} : { output: settled.output }),
        } satisfies WaitOutcome;
      }
      if (!workOutlivedRun) return settled;
      if (after.later.some((run) => !TERMINAL_RUN_STATUSES.has(run.status))) continue;
      if (after.later.length === 0 && (yield* wakeRunRecorded)) continue;
      return settled;
    }
    workOutlivedRun = true;
    const { thread } = yield* tools.call(
      "t3_thread_read",
      { threadId, limit: 1, runLimit: 1 },
      OrchestratorMcpThreadReadResult,
    );
    // Earlier runs have ended, so the request is on a run this one's work woke.
    if (thread.pendingRequestCount > 0) return { type: "needs_input" } satisfies WaitOutcome;
  }
});

const modelSwitchLine = (modelSwitch: OrchestratorMcpModelSwitch) => {
  const selectionName = (selection: ModelSelection) => `${selection.instanceId}/${selection.model}`;
  return modelSwitch.reason === "model_list"
    ? `Started on ${selectionName(modelSwitch.to)} from the model list · recorded on ${selectionName(modelSwitch.from)}`
    : `${selectionName(modelSwitch.from)} was out of usage · ran on ${selectionName(modelSwitch.to)}`;
};

/**
 * With --json the result always reaches stdout, so a script keeps the thread
 * id even when the run fails.
 */
const finishRun = Effect.fn("cli.thread.finishRun")(function* (
  tools: ThreadTools,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly json: boolean;
    readonly followWakes: boolean;
  },
) {
  const outcome = yield* waitForRun(tools, input.threadId, input.runId, input.followWakes);
  const runId = outcome.type === "ended" ? (outcome.runId ?? input.runId) : input.runId;
  const status = outcome.type === "ended" ? outcome.status : "waiting";
  const reply =
    status === "completed"
      ? yield* runResultText(tools, input.threadId, runId, "assistant_message")
      : null;
  const error =
    status === "completed" || status === "waiting"
      ? null
      : yield* runResultText(tools, input.threadId, runId, "error");
  if (input.json) {
    const output = outcome.type === "ended" ? outcome.output : undefined;
    yield* printJson({
      threadId: input.threadId,
      runId,
      status,
      reply,
      error,
      ...(output === undefined ? {} : { output }),
    });
  } else if (reply !== null) {
    yield* Console.log(reply);
  }
  if (outcome.type === "needs_input") {
    return yield* new ThreadNeedsInputError({ threadId: input.threadId });
  }
  if (status !== "completed") {
    return yield* new ThreadRunEndedError({
      threadId: input.threadId,
      status,
      ...(error === null ? {} : { error }),
    });
  }
});

const titleFromMessage = (message: string) => {
  const firstLine =
    message
      .trim()
      .split(/[\r\n\u2028\u2029]/, 1)[0]
      ?.trim() ?? "";
  if (firstLine.length <= TITLE_MAX_CHARS) return firstLine;
  return `${graphemePrefix(firstLine, TITLE_MAX_CHARS - 1).trimEnd()}…`;
};

export const RUNTIME_MODE_FLAG_VALUES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;

/** The --runtime-mode value as a launch mode: undefined when not named, null when it names no mode. */
export const runtimeModeFromFlag = (
  value: Option.Option<string>,
): OrchestratorMcpRuntimeMode | undefined | null =>
  Option.match(value, {
    onNone: () => undefined,
    onSome: (mode) =>
      (RUNTIME_MODE_FLAG_VALUES as readonly string[]).includes(mode)
        ? (mode as OrchestratorMcpRuntimeMode)
        : null,
  });

/** A title read off a `/compact` message was not chosen, so the next real message names the thread. */
const launchTitle = (title: Option.Option<string>, message: string) =>
  Option.match(title, {
    onSome: (title) => ({ title, generateTitle: false }),
    onNone: () => ({
      title: titleFromMessage(message),
      generateTitle: isNativeMaintenanceCommand({ text: message, attachments: [] }),
    }),
  });

const launchWorkspaceStrategy = Effect.fnUntraced(function* (input: {
  readonly local: boolean;
  readonly worktree: Option.Option<string>;
  readonly branch: Option.Option<string>;
}) {
  if (input.local) {
    if (Option.isSome(input.worktree) || Option.isSome(input.branch)) {
      return yield* new ThreadUsageError({
        detail: "--local can't be combined with --worktree or --branch.",
      });
    }
    return { type: "root" as const };
  }
  if (Option.isNone(input.worktree)) {
    if (Option.isSome(input.branch)) {
      return yield* new ThreadUsageError({ detail: "--branch needs --worktree <base-ref>." });
    }
    // The server applies the project's default for new threads.
    return undefined;
  }
  return {
    type: "worktree" as const,
    baseRef: input.worktree.value,
    ...Option.match(input.branch, { onNone: () => ({}), onSome: (branch) => ({ branch }) }),
  };
});

/**
 * Options are model specific, so they need an explicit model. `true` and
 * `false` become booleans because boolean options such as fastMode only match
 * a boolean.
 */
export const launchModelSelection = Effect.fn("cli.thread.launchModelSelection")(function* (input: {
  readonly provider: Option.Option<string>;
  readonly model: Option.Option<string>;
  readonly option: ReadonlyArray<string>;
}) {
  if (Option.isSome(input.provider) !== Option.isSome(input.model)) {
    return yield* new ThreadUsageError({ detail: "--provider and --model go together." });
  }
  if (Option.isNone(input.provider) || Option.isNone(input.model)) {
    if (input.option.length > 0) {
      return yield* new ThreadUsageError({ detail: "--option needs --provider and --model." });
    }
    return undefined;
  }
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  for (const entry of input.option) {
    const separator = entry.indexOf("=");
    const id = separator < 0 ? "" : entry.slice(0, separator).trim();
    const value = separator < 0 ? "" : entry.slice(separator + 1).trim();
    if (id.length === 0 || value.length === 0) {
      return yield* new ThreadUsageError({ detail: `--option '${entry}' is not id=value.` });
    }
    if (options.some((option) => option.id === id)) {
      return yield* new ThreadUsageError({ detail: `--option ${id} is given more than once.` });
    }
    options.push({ id, value: value === "true" ? true : value === "false" ? false : value });
  }
  return {
    instanceId: input.provider.value,
    model: input.model.value,
    ...(options.length === 0 ? {} : { options }),
  };
});

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of text."),
  Flag.withDefault(false),
);
const waitFlag = Flag.Boolean("wait").pipe(
  Flag.withDescription(
    "Wait for the agent to finish and print its reply. Exits 1 if the run fails and 2 if it waits for an answer.",
  ),
  Flag.withDefault(false),
);
const outputSchemaFlag = Flag.String("output-schema").pipe(
  Flag.withDescription(
    "File holding a JSON Schema. The agent must return data matching it; --wait --json prints it as `output`.",
  ),
  Flag.optional,
);
const clientRequestIdFlag = Flag.String("client-request-id").pipe(
  Flag.withDescription(
    "Idempotency key forwarded to t3_thread_send. Reuse it to retry the same send after a lost response; a new send gets a new key.",
  ),
  Flag.optional,
);
const decodeClientRequestIdValue = Schema.decodeUnknownEffect(OrchestratorMcpClientRequestId);
const decodeClientRequestId = (value: string) =>
  decodeClientRequestIdValue(value).pipe(
    Effect.mapError(
      (cause) =>
        new ThreadUsageError({ detail: `'${value}' is not a valid client request id.`, cause }),
    ),
  );
const decodeOutputSchema = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const readOutputSchema = Effect.fn("cli.thread.readOutputSchema")(function* (
  path: Option.Option<string>,
) {
  if (Option.isNone(path)) return {};
  const fileSystem = yield* FileSystem.FileSystem;
  const usage = () =>
    new ThreadUsageError({ detail: `${path.value} does not hold a JSON Schema object.` });
  const text = yield* fileSystem
    .readFileString(yield* expandHomePath(path.value))
    .pipe(Effect.mapError(usage));
  return { outputSchema: yield* decodeOutputSchema(text).pipe(Effect.mapError(usage)) };
});
const messageArgument = Argument.String("message").pipe(
  Argument.withDescription("Message for the agent, or - to read it from stdin."),
);
const threadArgument = Argument.String("thread").pipe(Argument.withDescription("Thread id."));
const runArgument = Argument.String("run").pipe(
  Argument.withDescription("Queued run id, as `t3 thread queue` lists it."),
);

const providerFlag = Flag.String("provider").pipe(
  Flag.withDescription("Provider instance id. Pass with --model."),
  Flag.optional,
);
const modelOptionFlag = Flag.String("option").pipe(
  Flag.withDescription(
    "Model option as id=value (Codex: reasoningEffort=high; Claude: effort=high). Ids depend on the model. Repeat for more. Needs --provider and --model.",
  ),
  Flag.atLeast(0),
);

const decodeThreadIdValue = Schema.decodeUnknownEffect(ThreadId);
const decodeTitle = Schema.decodeUnknownEffect(TrimmedNonEmptyString);
const decodeThreadId = (value: string) =>
  decodeThreadIdValue(value.trim()).pipe(
    Effect.mapError(
      (cause) => new ThreadUsageError({ detail: `'${value}' is not a thread id.`, cause }),
    ),
  );
const decodeRunIdValue = Schema.decodeUnknownEffect(RunId);
const decodeRunId = (value: string) =>
  decodeRunIdValue(value.trim()).pipe(
    Effect.mapError(
      (cause) => new ThreadUsageError({ detail: `'${value}' is not a run id.`, cause }),
    ),
  );

// Older servers refuse arguments they do not know, naming them in quotes.
const refusesExcludeLocalSubagents = (error: { readonly _tag: string; readonly message: string }) =>
  error._tag === "ThreadToolFailedError" && error.message.includes('"excludeLocalSubagents"');

const threadListCommand = Command.make("list", {
  ...projectLocationFlags,
  environment: environmentFlag,
  project: Flag.String("project").pipe(
    Flag.withSchema(NonBlankString),
    Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
    Flag.withDefault("."),
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("List threads from every project instead of one."),
    Flag.withDefault(false),
  ),
  provider: Flag.String("provider").pipe(
    Flag.withDescription("Only threads on this provider instance id."),
    Flag.optional,
  ),
  updatedSince: Flag.String("updated-since").pipe(
    Flag.withDescription("Only threads updated at or after this ISO date-time."),
    Flag.optional,
  ),
  queued: Flag.Boolean("queued").pipe(
    Flag.withDescription("Only threads with at least one queued run."),
    Flag.withDefault(false),
  ),
  queueInfo: Flag.Boolean("queue-info").pipe(
    Flag.withDescription("Show each thread's queued run count and hold reasons."),
    Flag.withDefault(false),
  ),
  counts: Flag.Boolean("counts").pipe(
    Flag.withDescription(
      "Also print filtered-set counts (failed, queued, settled, snoozed, by status).",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List threads, newest first. Filters and counts mirror t3_thread_list."),
  Command.withHandler((flags) =>
    withThreadTools(
      flags,
      Effect.fn("cli.thread.list")(function* (tools) {
        // A linked environment has no path on this machine: list all of its projects, or the one named by id.
        const remoteAll = flags.all || (Option.isSome(flags.environment) && flags.project === ".");
        const scope = remoteAll
          ? { allProjects: true }
          : { projectId: (yield* resolveProject(tools, flags.project)).id };
        const filters = {
          ...(Option.isSome(flags.provider) ? { providerInstanceId: flags.provider.value } : {}),
          ...(Option.isSome(flags.updatedSince) ? { updatedSince: flags.updatedSince.value } : {}),
          ...(flags.queued ? { queued: true } : {}),
          ...(flags.queueInfo ? { includeQueueInfo: true } : {}),
          ...(flags.counts ? { includeCounts: true } : {}),
        };
        const threads: Array<OrchestratorMcpThreadListRow> = [];
        const listPage = (cursor: number, excludeLocalSubagents: boolean) =>
          tools.call(
            "t3_thread_list",
            {
              ...scope,
              ...filters,
              includeSubagents: true,
              ...(excludeLocalSubagents ? { excludeLocalSubagents } : {}),
              limit: 100,
              cursor,
            },
            OrchestratorMcpThreadListResult,
          );
        let firstCounts: OrchestratorMcpThreadListResult["counts"];
        let excludeLocalSubagents = true;
        let cursor: number | null = 0;
        while (cursor !== null) {
          const pageCursor: number = cursor;
          const page: OrchestratorMcpThreadListResult = yield* listPage(
            pageCursor,
            excludeLocalSubagents,
          ).pipe(
            Effect.catchIf(refusesExcludeLocalSubagents, () => {
              excludeLocalSubagents = false;
              return listPage(pageCursor, false);
            }),
          );
          // Servers without excludeLocalSubagents still return local subagents.
          firstCounts ??= page.counts;
          threads.push(
            ...page.threads.filter((thread) => thread.relationshipToParent !== "subagent"),
          );
          cursor = page.nextCursor;
        }
        if (flags.json) {
          const enriched = yield* Effect.forEach(threads, (thread) =>
            withAllPullRequests(tools, thread),
          );
          return yield* printJson(
            flags.counts && firstCounts !== undefined
              ? { threads: enriched, counts: firstCounts }
              : enriched,
          );
        }
        for (const thread of threads) {
          const status = thread.waitingForInput === true ? "needs input" : thread.status;
          const queue =
            thread.queuedRunCount === undefined
              ? ""
              : `  queued:${thread.queuedRunCount}${thread.queueHoldReasons === undefined ? "" : ` holds:${thread.queueHoldReasons.join(",")}`}`;
          yield* Console.log(`${thread.threadId}  ${status.padEnd(11)}  ${thread.title}${queue}`);
        }
        if (flags.counts && firstCounts !== undefined) {
          yield* Console.log(
            `counts: total=${firstCounts.total} failed=${firstCounts.failed} queued=${firstCounts.queued} settled=${firstCounts.settled} snoozed=${firstCounts.snoozed} byStatus=${Object.entries(
              firstCounts.byStatus,
            )
              .map(([status, n]) => `${status}:${n}`)
              .join(",")}`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const threadActivityCommand = Command.make("activity", {
  ...projectLocationFlags,
  environment: environmentFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List queued or executing threads and pending background work."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 thread cli" },
      Effect.fn("cli.thread.activity")(function* (tools) {
        const threads: Array<OrchestratorMcpThreadActivityResult["threads"][number]> = [];
        let cursor: number | null = 0;
        while (cursor !== null) {
          const page: OrchestratorMcpThreadActivityResult = yield* tools.call(
            "t3_thread_activity",
            { cursor, limit: 100 },
            OrchestratorMcpThreadActivityResult,
          );
          threads.push(...page.threads);
          cursor = page.nextCursor;
        }
        if (flags.json) return yield* printJson(threads);
        for (const thread of threads) {
          yield* Console.log(
            `${thread.threadId}  ${thread.status.padEnd(11)}  ${thread.pendingBackgroundCount} background`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const threadStartCommand = Command.make("start", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withSchema(NonBlankString),
    Argument.withDescription("Project id or a path inside the project, such as ."),
  ),
  message: messageArgument,
  title: Flag.String("title").pipe(
    Flag.withDescription("Thread title. Defaults to the message's first line."),
    Flag.optional,
  ),
  generateTitle: Flag.Boolean("generate-title").pipe(
    Flag.withDescription(
      "Generate the thread's title from the message. Until it's ready, the thread shows --title or the first line.",
    ),
    Flag.withDefault(false),
  ),
  provider: providerFlag,
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug. Defaults to the project's default model."),
    Flag.optional,
  ),
  option: modelOptionFlag,
  worktree: Flag.String("worktree").pipe(
    Flag.withDescription(
      "Run in a new git worktree based on this branch, tag, or commit, instead of the project folder.",
    ),
    Flag.optional,
  ),
  branch: Flag.String("branch").pipe(
    Flag.withDescription("Branch name for the new worktree."),
    Flag.optional,
  ),
  local: Flag.Boolean("local").pipe(
    Flag.withDescription("Run in the project folder, even when new threads default to a worktree."),
    Flag.withDefault(false),
  ),
  runtimeMode: Flag.String("runtime-mode").pipe(
    Flag.withDescription(
      "Runtime mode for the new thread: approval-required, auto-accept-edits, auto, or full-access. Defaults to the project's default mode.",
    ),
    Flag.optional,
  ),
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Start a thread in a project and print its id."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const message = yield* readMessageArgument(flags.message);
      const output = yield* readOutputSchema(flags.outputSchema);
      const workspaceStrategy = yield* launchWorkspaceStrategy(flags);
      const runtimeMode = runtimeModeFromFlag(flags.runtimeMode);
      if (runtimeMode === null)
        return yield* new ThreadUsageError({
          detail: `--runtime-mode must be one of: ${RUNTIME_MODE_FLAG_VALUES.join(", ")}.`,
        });
      const modelSelection = yield* launchModelSelection(flags);
      const launch = launchTitle(flags.title, message);
      const title = yield* decodeTitle(launch.title).pipe(
        Effect.mapError((cause) => new ThreadUsageError({ detail: "The title is empty.", cause })),
      );
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.start")(function* (tools) {
          const project = yield* resolveProject(tools, flags.project);
          const launched = yield* tools.call(
            "t3_thread_launch",
            {
              projectId: project.id,
              title,
              ...(flags.generateTitle || launch.generateTitle ? { generateTitle: true } : {}),
              message,
              ...output,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              ...(modelSelection === undefined ? {} : { modelSelection }),
              ...(runtimeMode === undefined ? {} : { runtimeMode }),
            },
            ThreadLaunchResult,
          );
          if (launched.environmentId !== undefined && !flags.json) {
            yield* Console.error(
              `Thread ${launched.threadId} is on environment ${launched.environmentId}; reach it with --environment ${launched.environmentId} or --federated.`,
            );
          }
          if (flags.wait && launched.runId !== null) {
            if (!flags.json) yield* Console.error(`Thread ${launched.threadId}`);
            return yield* finishRun(tools, {
              threadId: launched.threadId,
              runId: launched.runId,
              json: flags.json,
              followWakes: true,
            });
          }
          yield* flags.json ? printJson(launched) : Console.log(launched.threadId);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

/**
 * The messages `show` prints: the delivered ones, then the queued ones in delivery order. A queued
 * message has no timeline item yet, so a sender reading the thread back after a timed-out send
 * finds it only among these.
 */
export const shownMessages = Effect.fn("cli.thread.shownMessages")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  latest: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
) {
  const delivered = yield* Effect.forEach(latest, (item) =>
    readFullText(tools, threadId, item).pipe(
      Effect.map((text) => ({
        role:
          item.type === "assistant_message"
            ? "assistant"
            : item.createdBy === "system"
              ? "system"
              : "user",
        state: "delivered" as const,
        runId: item.runId,
        messageId: item.messageId,
        createdBy: item.createdBy,
        creationSource: item.creationSource,
        senderThreadId: item.senderThreadId ?? null,
        ...(item.modelSwitch === undefined ? {} : { modelSwitch: item.modelSwitch }),
        text,
      })),
    ),
  );
  const queued = (yield* readQueue(tools, threadId)).map((entry) => ({
    role: entry.createdBy === "system" ? ("system" as const) : ("user" as const),
    state: "queued" as const,
    position: entry.position ?? null,
    runId: entry.queuedRunId,
    messageId: entry.messageId ?? null,
    ...(entry.senderThreadId === undefined ? {} : { senderThreadId: entry.senderThreadId }),
    text: entry.text,
    ...(entry.truncated ? { textTruncated: true } : {}),
  }));
  return [...delivered, ...queued];
});

const federatedFlag = Flag.Boolean("federated").pipe(
  Flag.withDescription(
    "When not found on this machine, search linked environments over peer links.",
  ),
  Flag.withDefault(false),
);

interface FederatedThreadLocation {
  readonly exists: boolean;
  readonly threadId: ThreadId;
  readonly environmentId: string | null;
  readonly label: string | null;
  readonly local: boolean;
}

export const locateThreadFederated = Effect.fn("cli.thread.locateFederated")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  federated: boolean,
): Effect.fn.Return<
  FederatedThreadLocation,
  ThreadServerUnreachableError | ThreadToolFailedError | ThreadToolMissingError
> {
  const localCheck = yield* tools
    .call("t3_thread_read", { threadId, limit: 1 }, OrchestratorMcpThreadReadResult)
    .pipe(Effect.option);
  if (Option.isSome(localCheck)) {
    return {
      exists: true,
      threadId,
      environmentId: null,
      label: null,
      local: true,
    };
  }
  if (!federated) {
    return {
      exists: false,
      threadId,
      environmentId: null,
      label: null,
      local: false,
    };
  }
  const linked = yield* tools
    .call("t3_environment_links", {}, OrchestratorMcpEnvironmentLinksResult)
    .pipe(Effect.orElseSucceed(() => null));
  if (linked === null) {
    return {
      exists: false,
      threadId,
      environmentId: null,
      label: null,
      local: false,
    };
  }
  const peers = linked.links.filter((link) => link.environmentId !== linked.environmentId);
  const matches = yield* Effect.forEach(
    peers,
    (peer) =>
      withEnvironment(tools, peer.environmentId)
        .call("t3_thread_read", { threadId, limit: 1 }, OrchestratorMcpThreadReadResult)
        .pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.map((result) =>
            Option.isSome(result)
              ? ({
                  exists: true,
                  threadId,
                  environmentId: peer.environmentId,
                  label: peer.label,
                  local: false,
                } satisfies FederatedThreadLocation)
              : null,
          ),
          Effect.orElseSucceed(() => null),
        ),
    { concurrency: 4 },
  );
  const found = matches.find((entry) => entry !== null);
  return (
    found ?? {
      exists: false,
      threadId,
      environmentId: null,
      label: null,
      local: false,
    }
  );
});

const threadExistsCommand = Command.make("exists", {
  ...projectLocationFlags,
  environment: environmentFlag,
  federated: federatedFlag,
  thread: threadArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Check whether a thread exists on this server or, with --federated, on any linked environment.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.exists")(function* (tools) {
          const location = yield* locateThreadFederated(
            tools,
            threadId,
            flags.federated && Option.isNone(flags.environment),
          );
          if (flags.json) {
            yield* printJson(location);
          } else if (location.exists) {
            yield* Console.log(
              location.local
                ? "local"
                : location.label
                  ? `${location.environmentId} (${location.label})`
                  : (location.environmentId ?? "remote"),
            );
          }
          if (!location.exists) {
            return yield* new ThreadToolFailedError({
              tool: "t3_thread_read",
              detail: `Thread ${threadId} was not found${flags.federated ? " on this server or any linked environment" : ""}.`,
            });
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadSendCommand = Command.make("send", {
  monitorFailedRun: Flag.String("monitor-failed-run").pipe(
    Flag.withSchema(Schema.fromJsonString(MonitorFailedRun)),
    Flag.withDescription(
      "Only wake for a monitor alert while the specified thread's latest run is this failure.",
    ),
    Flag.optional,
  ),
  ...projectLocationFlags,
  environment: environmentFlag,
  federated: federatedFlag,
  thread: threadArgument,
  message: messageArgument,
  fresh: Flag.Boolean("fresh").pipe(
    Flag.withDescription(
      "Start a new provider session without the thread's earlier context, like /clear in the composer.",
    ),
    Flag.withDefault(false),
  ),
  clientRequestId: clientRequestIdFlag,
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Send a message to a thread. A busy thread queues it as a turn of its own after the messages already waiting; nothing is interrupted. Answer pending questions explicitly in T3 Code. See `t3 thread queue`.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const message = yield* readMessageArgument(flags.message);
      const clientRequestId = Option.isSome(flags.clientRequestId)
        ? yield* decodeClientRequestId(flags.clientRequestId.value)
        : undefined;
      const output = yield* readOutputSchema(flags.outputSchema);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.send")(function* (tools) {
          let targetTools = tools;
          if (flags.federated && Option.isNone(flags.environment)) {
            const location = yield* locateThreadFederated(tools, threadId, true);
            if (!location.exists) {
              return yield* new ThreadToolFailedError({
                tool: "t3_thread_send",
                detail: `Thread ${threadId} was not found on this server or any linked environment.`,
              });
            }
            if (!location.local && location.environmentId !== null) {
              targetTools = withEnvironment(tools, location.environmentId);
            }
          }
          // Work already running when this is sent is not this message's to wait for.
          const followWakes = flags.wait ? yield* threadIsIdle(targetTools, threadId) : false;
          const sent = yield* targetTools.call(
            "t3_thread_send",
            {
              threadId,
              message,
              mode: "queue",
              ...(flags.fresh ? { freshContext: true } : {}),
              ...(clientRequestId === undefined ? {} : { clientRequestId }),
              ...output,
              ...Option.match(flags.monitorFailedRun, {
                onNone: () => ({}),
                onSome: (monitorFailedRun) => ({ monitorFailedRun }),
              }),
            },
            OrchestratorMcpThreadSendResult,
          );
          if (flags.wait) {
            if (!flags.json && sent.modelSwitch !== undefined) {
              yield* Console.log(modelSwitchLine(sent.modelSwitch));
            }
            return yield* finishRun(targetTools, {
              threadId,
              runId: sent.runId,
              json: flags.json,
              followWakes,
            });
          }
          if (flags.json) {
            yield* printJson(sent);
          } else {
            yield* Console.log(
              sent.status === "cancelled" && Option.isSome(flags.monitorFailedRun)
                ? "Monitor alert recorded. Its turn was cancelled."
                : sent.delivery === "queued"
                  ? sent.queuePosition == null
                    ? "Queued."
                    : `Queued at position ${sent.queuePosition} of ${sent.queueLength ?? sent.queuePosition}.`
                  : "Sent.",
            );
            if (sent.modelSwitch !== undefined) {
              yield* Console.log(modelSwitchLine(sent.modelSwitch));
            }
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

/** Unset leaves the provider's own default, which only the provider knows. */
const compactWindowLabel = (configuration: {
  readonly compactWindowTokens?: number | null | undefined;
  readonly compactWindowSupported?: boolean | null | undefined;
}) =>
  configuration.compactWindowTokens == null
    ? "provider default"
    : configuration.compactWindowSupported === false
      ? `${configuration.compactWindowTokens} (not applied by this provider)`
      : String(configuration.compactWindowTokens);

const ThreadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  compactWindowTokens: Schema.optional(Schema.NullOr(ThreadCompactWindowTokens)),
  compactWindowSupported: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const threadShowCommand = Command.make("show", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: threadArgument,
  messages: Flag.Int("messages").pipe(
    Flag.withSchema(NonNegativeInt),
    Flag.withDescription("How many of the latest messages to print."),
    Flag.withDefault(10),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show a thread's state and its latest messages."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.show")(function* (tools) {
          const { thread, messages: latest } = yield* readLatestMessages(
            tools,
            threadId,
            flags.messages,
          );
          const messages = yield* shownMessages(tools, threadId, latest);
          const error = yield* latestRunError(tools, thread);
          const { compactWindowTokens = null, compactWindowSupported = null } = yield* tools.call(
            "t3_thread_configure",
            { threadId },
            ThreadConfiguration,
          );
          if (flags.json) {
            return yield* printJson({
              thread: yield* withAllPullRequests(tools, thread),
              messages,
              error,
              compactWindowTokens,
              compactWindowSupported,
            });
          }
          yield* Console.log(thread.title);
          yield* Console.log(
            [
              thread.threadId,
              thread.status,
              `${thread.providerInstanceId}/${thread.model}`,
              `compact-window=${compactWindowLabel({ compactWindowTokens, compactWindowSupported })}`,
            ].join("  "),
          );
          if (thread.worktreePath !== null) {
            yield* Console.log(`${thread.branch ?? "(no branch)"}  ${thread.worktreePath}`);
          }
          if (thread.pendingRequestCount > 0) {
            yield* Console.log(`Waiting for ${thread.pendingRequestCount} answer(s).`);
          }
          if (error !== null) {
            yield* Console.log(`Error: ${error}`);
          }
          for (const entry of messages) {
            const label =
              entry.state === "queued"
                ? `${entry.role}, queued${entry.position === null ? "" : ` #${entry.position}`}`
                : entry.role;
            yield* Console.log(`\n[${label}]\n${entry.text}`);
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const QUEUE_TEXT_CHARS = 120;

/** The queue as `t3 thread queue` lists it: each message cut to its first characters. */
export const queueListing = Effect.fn("cli.thread.queueListing")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
) {
  return (yield* readQueue(tools, threadId)).map((entry) => {
    const characters = Array.from(entry.text);
    return {
      position: entry.position ?? null,
      messageId: entry.messageId ?? null,
      runId: entry.queuedRunId,
      senderThreadId: entry.senderThreadId ?? null,
      queuedAt: entry.queuedAt ?? null,
      source: entry.source ?? null,
      text: characters.slice(0, QUEUE_TEXT_CHARS).join(""),
      textTruncated: entry.truncated || characters.length > QUEUE_TEXT_CHARS,
    };
  });
});

const threadQueueCommand = Command.make("queue", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: threadArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List the messages waiting in a thread's queue, next to run first, with their message ids.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.queue")(function* (tools) {
          const items = yield* queueListing(tools, threadId);
          if (flags.json) return yield* printJson({ threadId, items });
          if (items.length === 0) return yield* Console.log("Queue is empty.");
          for (const item of items) {
            yield* Console.log(
              [
                `#${item.position ?? "?"}`,
                item.messageId ?? "-",
                item.queuedAt ?? "-",
                item.source ?? "-",
                item.senderThreadId === null ? "-" : `from ${item.senderThreadId}`,
                `${item.text.replaceAll(/\s+/g, " ")}${item.textTruncated ? "…" : ""}`,
              ].join("  "),
            );
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadRenameCommand = Command.make("rename", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: threadArgument,
  title: Argument.String("title").pipe(Argument.withDescription("The thread's new title.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Rename a thread."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const title = yield* decodeTitle(flags.title).pipe(
        Effect.mapError((cause) => new ThreadUsageError({ detail: "The title is empty.", cause })),
      );
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.rename")(function* (tools) {
          const renamed = yield* tools.call(
            "t3_thread_update",
            { threadId, action: "rename", title },
            ThreadMetadataMcpUpdateResult,
          );
          yield* flags.json ? printJson(renamed) : Console.log(renamed.title);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const ThreadBulkOrganizeResult = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      ok: Schema.Boolean,
      sequence: Schema.optional(NonNegativeInt),
      error: Schema.optional(Schema.String),
    }),
  ),
});

const threadDeleteCommand = Command.make("delete", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: threadArgument,
  id: Flag.String("id").pipe(
    Flag.withDescription("Additional thread ids to delete in the same call. Repeat for more."),
    Flag.atLeast(0),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Permanently delete a thread and its history; archiving only hides a thread. Repeat --id to delete many in one call.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadIds = yield* Effect.forEach(
        [flags.thread, ...flags.id],
        (value) => decodeThreadId(value),
        { concurrency: 1 },
      );
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.delete")(function* (tools) {
          if (threadIds.length === 1) {
            const result = yield* tools.call(
              "t3_thread_organize",
              { threadId: threadIds[0], action: "delete" },
              OrchestrationV2DispatchCommandResult,
            );
            yield* flags.json ? printJson(result) : Console.log("Deleted.");
            return;
          }
          const result = yield* tools.call(
            "t3_thread_organize",
            { threadIds, action: "delete" },
            ThreadBulkOrganizeResult,
          );
          if (flags.json) {
            yield* printJson(result);
          } else {
            for (const entry of result.results) {
              yield* Console.log(
                entry.ok
                  ? `deleted ${entry.threadId}`
                  : `FAILED ${entry.threadId}: ${entry.error ?? "unknown error"}`,
              );
            }
          }
          const failed = result.results.filter((entry) => !entry.ok);
          if (failed.length > 0) {
            return yield* new ThreadToolFailedError({
              tool: "t3_thread_organize",
              detail: `${failed.length} of ${result.results.length} threads were not deleted.`,
            });
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadStopRetryingCommand = Command.make("stop-retrying", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: threadArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Keep a thread's queue held after a provider failure instead of sending it again automatically.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.stopRetrying")(function* (tools) {
          const result = yield* tools.call(
            "t3_queue",
            { threadId, action: "stop_retrying" },
            OrchestrationV2DispatchCommandResult,
          );
          yield* flags.json ? printJson(result) : Console.log("Stopped retrying.");
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadClearQueueCommand = Command.make("clear-queue", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: threadArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Cancel every queued message on a thread, including a held backlog. The active turn keeps running.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.clearQueue")(function* (tools) {
          const result = yield* tools.call(
            "t3_queue",
            { threadId, action: "cancel_all" },
            OrchestratorMcpQueueCancelAllResult,
          );
          yield* flags.json
            ? printJson(result)
            : Console.log(`Cancelled ${result.cancelled} queued message(s).`);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadCancelQueuedCommand = Command.make("cancel-queued", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: threadArgument,
  run: runArgument,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Cancel one queued message by its run id, as `t3 thread queue` lists it. The active turn keeps running. Use only for a message proven stale (for example a deploy-queue failure notice superseded by a proven recovery); clear-queue cancels everything waiting.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const queuedRunId = yield* decodeRunId(flags.run);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.cancelQueued")(function* (tools) {
          const result = yield* tools.call(
            "t3_queue",
            { threadId, action: "cancel", queuedRunId },
            OrchestrationV2DispatchCommandResult,
          );
          yield* flags.json ? printJson(result) : Console.log(`Cancelled queued run ${flags.run}.`);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const decodeQueueRecoveryRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      threadId: ThreadId,
      modelSelection: OrchestratorMcpModelSelection,
      queueRecovery: OrchestratorMcpQueueRecoveryRequest,
    }),
  ),
  { onExcessProperty: "error" },
);
const ThreadQueueRecoveryResult = Schema.Struct({
  sequence: NonNegativeInt,
  recovery: OrchestratorMcpQueueRecoveryReceipt,
});

const threadRecoverQueueCommand = Command.make("recover-queue", {
  ...projectLocationFlags,
  request: Flag.String("request").pipe(
    Flag.withDescription(
      "JSON containing threadId, modelSelection and queueRecovery with runId, expectedModelSelection and clientRequestId.",
    ),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Start the exact quota-held queue head on a configured target under external recovery.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const request = yield* decodeQueueRecoveryRequest(flags.request).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadUsageError({ detail: `Invalid queue recovery request: ${cause.message}` }),
        ),
      );
      yield* withThreadTools(flags, (tools) =>
        tools
          .call("t3_thread_move_seat", request, ThreadQueueRecoveryResult)
          .pipe(
            Effect.flatMap((result) =>
              flags.json
                ? printJson(result)
                : Console.log(`Queue recovery accepted for ${result.recovery.runId}.`),
            ),
          ),
      );
    }).pipe(reportThreadErrors),
  ),
);

const ThreadConfigured = Schema.Struct({
  sequence: NonNegativeInt,
  // A busy thread keeps the change pending until it is free.
  status: Schema.optional(Schema.Literals(["applied", "pending"])),
  message: Schema.optional(Schema.String),
});

const threadConfigureCommand = Command.make("configure", {
  ...projectLocationFlags,
  environment: environmentFlag,
  thread: threadArgument,
  provider: providerFlag,
  ifSmartFrom: Flag.String("if-smart-from").pipe(
    Flag.withDescription("Move an idle thread still on this source seat under external recovery."),
    Flag.optional,
  ),
  instance: Flag.String("instance").pipe(
    Flag.withDescription("Provider instance (seat) id, the same as --provider."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription(
      "Model slug. Without --provider the thread keeps its seat; pass another to move a thread off a seat that cannot run it.",
    ),
    Flag.optional,
  ),
  option: modelOptionFlag,
  compactWindow: Flag.Int("compact-window").pipe(
    Flag.withSchema(ThreadCompactWindowTokens),
    Flag.withDescription(
      "Compact this thread's context once it reaches this many tokens (100000 to 1000000).",
    ),
    Flag.optional,
  ),
  clearCompactWindow: Flag.Boolean("clear-compact-window").pipe(
    Flag.withDescription("Compact this thread at its provider's default size again."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a thread's provider, model, options, and compaction window, or change them with --model or --compact-window. A busy thread keeps a model change pending until it is free; the next message then runs on it.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      if (flags.clearCompactWindow && Option.isSome(flags.compactWindow)) {
        return yield* new ThreadUsageError({
          detail: "Pass one of --compact-window or --clear-compact-window.",
        });
      }
      const compactWindowTokens = flags.clearCompactWindow
        ? null
        : Option.getOrUndefined(flags.compactWindow);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.configure")(function* (tools) {
          const read = tools.call("t3_thread_configure", { threadId }, ThreadConfiguration);
          const explicit = Option.orElse(flags.provider, () => flags.instance);
          // Only --model keeps the thread's seat.
          const provider =
            Option.isSome(flags.model) && Option.isNone(explicit)
              ? Option.some((yield* read).modelSelection.instanceId)
              : explicit;
          const modelSelection = yield* launchModelSelection({
            provider,
            model: flags.model,
            option: flags.option,
          });
          let pending: string | undefined;
          if (Option.isSome(flags.ifSmartFrom)) {
            if (!modelSelection || Option.isNone(explicit) || compactWindowTokens !== undefined) {
              return yield* new ThreadUsageError({
                detail:
                  "--if-smart-from requires a target instance and model without a compaction change.",
              });
            }
            yield* tools.call(
              "t3_thread_move_seat",
              {
                threadId,
                fromInstanceId: flags.ifSmartFrom.value,
                modelSelection,
              },
              OrchestrationV2DispatchCommandResult,
            );
          } else if (modelSelection !== undefined || compactWindowTokens !== undefined) {
            const written = yield* tools.call(
              "t3_thread_configure",
              {
                threadId,
                ...(modelSelection === undefined ? {} : { modelSelection }),
                ...(compactWindowTokens === undefined ? {} : { compactWindowTokens }),
              },
              ThreadConfigured,
            );
            if (written.status === "pending") pending = written.message;
          }
          const configuration = yield* read;
          if (flags.json) {
            return yield* printJson({
              ...configuration.modelSelection,
              compactWindowTokens: configuration.compactWindowTokens ?? null,
              compactWindowSupported: configuration.compactWindowSupported ?? null,
            });
          }
          if (pending !== undefined) yield* Console.log(pending);
          const { instanceId, model, options = [] } = configuration.modelSelection;
          yield* Console.log(
            [
              `${instanceId}/${model}`,
              ...options.map((option) => `${option.id}=${option.value}`),
              `compact-window=${compactWindowLabel(configuration)}`,
            ].join("  "),
          );
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const ThreadOrganized = Schema.Union([
  Schema.Struct({ sequence: NonNegativeInt }),
  Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
]);

const makeSettlementCommand = (action: "settle" | "unsettle") =>
  Command.make(action, {
    ...projectLocationFlags,
    environment: environmentFlag,
    thread: threadArgument,
    json: jsonFlag,
  }).pipe(
    Command.withDescription(
      action === "settle"
        ? "Settle a thread so it leaves the active list. A new message brings it back."
        : "Bring a settled thread back to the active list.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const threadId = yield* decodeThreadId(flags.thread);
        yield* withThreadTools(
          flags,
          Effect.fn("cli.thread.organize")(function* (tools) {
            yield* tools.call("t3_thread_organize", { threadId, action }, ThreadOrganized);
            yield* flags.json
              ? printJson({ threadId, settled: action === "settle" })
              : Console.log(action === "settle" ? "Settled." : "Unsettled.");
          }),
        );
      }).pipe(reportThreadErrors),
    ),
  );

export const threadCommand = Command.make("thread").pipe(
  Command.withDescription("Start, message, and read threads on the running server."),
  Command.withSubcommands([
    threadListCommand,
    threadActivityCommand,
    threadExistsCommand,
    threadStartCommand,
    threadSendCommand,
    threadShowCommand,
    threadConfigureCommand,
    threadRecoverQueueCommand,
    threadQueueCommand,
    threadClearQueueCommand,
    threadCancelQueuedCommand,
    threadRenameCommand,
    makeSettlementCommand("settle"),
    makeSettlementCommand("unsettle"),
    threadStopRetryingCommand,
    threadDeleteCommand,
  ]),
);
