import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as PullProtocol from "./PullProtocol.ts";
import type { McpClientSession } from "../../auth/EnvironmentAuth.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import {
  CommandId,
  MessageId,
  TurnItemId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import {
  isCompactionCommandMessage,
  isMovedThreadId,
  linkOriginIsFenced,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpImportedMessage,
  type OrchestratorMcpImportedSender,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ThreadHandoffOption, ThreadHandoffProjectChoice } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as RunPlacement from "../../scheduling/RunPlacement.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";

import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { type ProjectListRow, ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as ClusterPlacement from "../../scheduling/ClusterPlacement.ts";
import * as ClusterScheduler from "../../scheduling/ClusterSchedulerTag.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import { importableContext } from "../../orchestration-v2/importedHistory.ts";
import { isBufferedProviderNotification } from "../../orchestration-v2/NotificationMailbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { importedThreadId } from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { isPeerTransportFailure } from "../PeerMcpClient.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ErrorReporting from "../../observability/ErrorReporting.ts";
import * as HandoffGit from "./HandoffGit.ts";
import { UPLOAD_OWNER_REFUSAL } from "./HandoffImport.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

type HandoffState = OrchestrationV2ThreadHandoff["state"];

/**
 * Moves a thread to a linked environment with its conversation and files: this copy takes no
 * turns while moving and only reads once moved; a failed move releases it. An agent asks with
 * a card; unless `handoffAutoAccept` is on here, the user accepts and picks the machine.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    readonly answerPull: (
      caller: McpClientSession,
      input: PullProtocol.Request,
    ) => Effect.Effect<Uint8Array, ThreadHandoffError>;
    /** Where the thread can go: linked environments that can accept the move. */
    readonly options: (
      threadId: ThreadId,
    ) => Effect.Effect<
      { readonly options: ReadonlyArray<ThreadHandoffOption>; readonly scratch: boolean },
      ThreadHandoffError
    >;
    /**
     * Shows a card asking the user to move this thread. Nothing moves until a client
     * answers with `start`, unless `handoffAutoAccept` is on here and the suggestion
     * names a linked environment: then the move starts server-side with no card,
     * and a refusal is this call's error.
     */
    readonly propose: (
      scope: McpInvocationContext.McpInvocationScope,
      input: {
        readonly environmentId?: EnvironmentId | undefined;
        readonly projectId?: ProjectId | undefined;
        readonly continuationPrompt?: string | undefined;
      },
    ) => Effect.Effect<
      {
        readonly environmentId?: EnvironmentId;
        readonly label?: string;
        readonly autoAccepted?: boolean | undefined;
      },
      ThreadHandoffError
    >;
    /**
     * Moves `threadId` to `environmentId`, for its user. With `turnItemId` it accepts that
     * request, and while the asking turn still runs the thread moves once it ends. Returns the
     * state the move is in.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
      readonly turnItemId?: TurnItemId | undefined;
      /** Internal: `propose` passes this when the machine accepts the ask itself. */
      readonly autoAccepted?: boolean | undefined;
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /**
     * Declines the request `turnItemId`, cancels a move still waiting for its turn to end, or
     * clears a failed one, so its notice closes on every client.
     */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId | undefined;
      readonly handoffId?: string | undefined;
    }) => Effect.Effect<void, ThreadHandoffError>;
    /**
     * Makes a thread that was moved here an ordinary thread of this environment, for a user
     * here: it arrived fenced when its link is below full access, since this environment
     * cannot tell that a person accepted the move there.
     */
    readonly adopt: (threadId: ThreadId) => Effect.Effect<void, ThreadHandoffError>;
    /** Runs moves whose turn ended, and settles any a restart cut short. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
    /** Settles one thread's move now: what the follower does when its turn ends. */
    readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
    /** Recheck runnable queues after pressure changes, completion and on the timer. */
    readonly balance: () => Effect.Effect<void>;
  }
>()("t3/peer/handoff/ThreadHandoff") {}

const stillFenced = (threadId: ThreadId) =>
  isMovedThreadId(threadId)
    ? "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on."
    : "This thread was started over a limited link, so it cannot move to another machine.";

const SUBAGENTS_STILL_WORK =
  "Background subagents are still working in this thread. Move it once they finish, or stop them and move it: it brings their reports and, where it can, the files they changed so far.";

const MAX_SUBAGENTS_CARRIED = 500;
const MAX_SUBAGENT_REPORT_CHARS = 8_000;
const MAX_SUBAGENT_REPORTS_CHARS = 150_000;
const MAX_SUBAGENT_LISTING_CHARS = 190_000;

const CONTEXT_LEFT_NOTICE =
  " Context attached to earlier messages, such as review comments and terminal excerpts, did not arrive because T3 Code on this machine is older. Ask the user for it if you need it.";

/** A branch name there for a subagent's work, distinct per move and per subagent checkout. */
const movedBranch = (handoffId: string, index: number, from: string | null) => {
  const slug = (from ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${HandoffGit.MOVED_BRANCH_PREFIX}${handoffId.slice(0, 8)}/${index + 1}-${slug || "subagent"}`;
};

// An older peer can omit the group, pin or message context, but must not silently lose the branches.
const refusesArgument = (failure: OrchestratorMcpFailure, name: string) =>
  failure.code === "invalid_request" &&
  /^Invalid parameters for tool 't3_thread_import': Unknown arguments? (.+?)\. Accepted arguments: /
    .exec(failure.message)?.[1]
    ?.split(", ")
    .includes(`"${name}"`) === true;

// Older peers returned invalid_request for conflicts that prove the thread already landed.
const ALREADY_IMPORTED_REFUSAL = /^This handoff was already imported /;
const NOT_PENDING = "The file must be a pending upload from t3_attachment_prepare_upload.";

const isLegacyWorkspaceRefusal = (message: string) =>
  message === "Only the caller that prepared a pending upload can import it." ||
  message === "The upload was not found. Upload it again." ||
  message === NOT_PENDING ||
  message === "The No project folder could not be unpacked safely." ||
  message ===
    "The destination cannot preserve all file names in this folder. Check for names that differ only by case." ||
  message ===
    "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again." ||
  message.endsWith(
    " is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.",
  ) ||
  message.endsWith(
    " here has commits the handed-off work lacks. Reconcile the branches, then hand off again.",
  );

const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({
    reason: "failed",
    message: refusesArgument(cause, "scratch")
      ? "Update T3 Code on the other machine before moving a No project thread."
      : refusesArgument(cause, "subagentBranches")
        ? "Update T3 Code on the other machine before moving a thread with subagent branches."
        : // A lost transport's message ends in retry advice for an agent; a user reads this one.
          isPeerTransportFailure(cause)
          ? cause.diagnosis
          : cause.message,
    cause,
  });

/** The error as an agent hears it: a lost transport also says whether to retry. */
const messageForAgent = ({ message, cause }: ThreadHandoffError) =>
  isPeerTransportFailure(cause) ? cause.message : message;

const checkoutReport = (moved: HandoffGit.HandoffExtra | undefined) => {
  if (moved === undefined) return undefined;
  if (moved.pushedCommit) return `Its work is on the remote at commit ${moved.pushedCommit}.`;
  if (moved.left) return `The work in its own checkout stayed on that machine. ${moved.left}`;
  if (moved.commit === null) return undefined;
  const where = `The work from its own checkout is here as the branch ${moved.branch}`;
  if (moved.separateIndex) {
    return `${where}. Its last commit holds the working tree and its parent holds the staged version.`;
  }
  return moved.uncommitted
    ? `${where}, whose last commit holds what was uncommitted when the thread moved.`
    : `${where}.`;
};

// History selection keeps or drops whole messages. Keep the branch inventory newest
// and split on report boundaries so long reports cannot crowd out every other one.
const reportMessages = (summary: string, sections: ReadonlyArray<string>) => {
  const reports = [summary];
  let bytes = Buffer.byteLength(JSON.stringify(summary));
  for (const section of sections) {
    const size = Buffer.byteLength(JSON.stringify(section)) + 4;
    if (bytes + size > 12_000) {
      reports.push(section);
      bytes = size;
    } else {
      reports[reports.length - 1] += `\n\n${section}`;
      bytes += size;
    }
  }
  return reports;
};

type MoveDestination = Pick<OrchestrationV2ThreadHandoff, "environmentId" | "label">;

function completedCommandSummary(message: OrchestrationV2ConversationMessage) {
  const notice = message.notification;
  return message.creationSource === "server" &&
    message.createdBy === "agent" &&
    notice?.source.kind === "command" &&
    notice.outcome === "completed" &&
    notice.sourceRunId === undefined &&
    notice.detail === message.text &&
    notice.summary.length <= 512 &&
    !ClusterScheduler.referencesLocalPath(notice.summary)
    ? notice.summary
    : undefined;
}

function placementHistory(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  cwd: string | undefined,
  runId: RunId,
  originalPrompt: string | undefined,
) {
  if (messages.length > 2000) return "history_limit";
  const requiredFiles = new Set<string>();
  const rebased = [];
  let prompt: string | undefined;
  let commandSummary: string | undefined;
  for (const message of messages) {
    if (message.attachments.length) return "history_attachment";
    let text = message.text;
    const command = completedCommandSummary(message);
    const current = message.runId === runId && message.role === "user";
    if (ClusterScheduler.referencesLocalPath(text)) {
      if (cwd?.startsWith("/") && cwd !== "/") {
        text = text.replace(
          /(^|[\s("'=\x60])(\/[\w.-]+\/[^\s"'\x60)\]]*)/g,
          (match: string, prefix: string, token: string) => {
            if (!token.startsWith(cwd + "/")) return match;
            const relative = token.slice(cwd.length + 1);
            const file = relative.replace(/:\d+(?::\d+)?$/, "");
            if (
              file
                .split("/")
                .some(
                  (part) =>
                    !/^[\w.-]+$/.test(part) || part === "." || part === ".." || part === ".git",
                )
            )
              return match;
            requiredFiles.add(file);
            return prefix + "./" + relative;
          },
        );
      }
      // The completed command's launcher is not an input. Check its arguments and output paths.
      const inputs = command ? text.replace(/^- \/bin\/sh -c /gm, "- ") : text;
      if (ClusterScheduler.referencesLocalPath(inputs))
        return current ? "prompt_external_path" : "history_external_path";
    }
    if (current && message.text === originalPrompt) {
      prompt = text;
      commandSummary = command;
    }
    rebased.push(text === message.text ? message : { ...message, text });
  }
  if (prompt === undefined) return "prompt_changed";
  return { messages: rebased, requiredFiles, prompt, commandSummary };
}

const make = Effect.gen(function* () {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const crypto = yield* Digest.Digest;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  // Optional so compositions without settings simply never auto-accept.
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const errorReporting = Option.getOrElse(
    yield* Effect.serviceOption(ErrorReporting.ErrorReporting),
    () => ErrorReporting.disabled,
  );
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** The thread's agent, acting on its own behalf there through the link. */
  const scopeFor = (thread: {
    readonly id: ThreadId;
    readonly providerInstanceId: string;
  }): McpInvocationContext.McpThreadInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `handoff:${thread.id}`,
    thread: {
      threadId: thread.id,
      providerSessionId: `handoff:${thread.id}`,
      providerInstanceId: thread.providerInstanceId as never,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const setHandoff = (
    threadId: ThreadId,
    expected: HandoffState | null,
    handoff: OrchestrationV2ThreadHandoff | null,
    step: string,
    /** The move a clear ends, so clearing a later one is its own command. */
    clearing?: string,
    acceptRequestId?: TurnItemId,
    placementTargetRunId?: RunId,
  ) =>
    threads
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(
          `command:handoff:${threadId}:${handoff?.handoffId ?? clearing ?? "clear"}:${step}`,
        ),
        threadId,
        expected,
        handoff,
        ...(acceptRequestId === undefined ? {} : { acceptRequestId }),
        ...(placementTargetRunId === undefined ? {} : { placementTargetRunId }),
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) =>
            new ThreadHandoffError({
              reason: "refused",
              message:
                error._tag === "OrchestratorDispatchError" && typeof error.cause === "string"
                  ? error.cause
                  : error.message,
            }),
        ),
      );

  /**
   * Ends a move as failed. An agent whose request was accepted, by the user or by this machine,
   * ended its turn to wait for the move, so it is woken with the reason, as a link request's
   * answer wakes its agent.
   */
  const failMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    expected: HandoffState,
    failed: Extract<OrchestrationV2ThreadHandoff, { readonly state: "failed" }>,
    autoAccepted: boolean,
    agentError = failed.lastError,
  ) {
    yield* Effect.logWarning("handoff.move-failed", {
      threadId,
      handoffId: failed.handoffId,
      environmentId: failed.environmentId,
      label: failed.label,
      lastError: failed.lastError,
    });
    errorReporting.report({
      kind: "handoff-move-failed",
      level: "error",
      message: `Thread handoff to ${failed.label} failed: ${failed.lastError}`,
      fingerprint: ["handoff-move-failed", failed.environmentId, failed.lastError],
      tags: {
        threadId,
        handoffId: failed.handoffId,
        destination: failed.environmentId,
      },
    });
    yield* setHandoff(threadId, expected, failed, "failed");
    yield* Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      });
      const accepted = records.turnItems.some(
        (item) =>
          item.type === "handoff_request" &&
          item.acceptedHandoffId === failed.handoffId &&
          item.failure !== undefined,
      );
      if (
        (!accepted && !autoAccepted) ||
        records.thread.archivedAt !== null ||
        records.thread.deletedAt !== null
      ) {
        return;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:handoff:${threadId}:${failed.handoffId}:tell-agent`),
        threadId,
        messageId: MessageId.make(`message:handoff-failed:${failed.handoffId}`),
        text: `${
          autoAccepted
            ? `Moving this thread to ${failed.label}`
            : `The user accepted moving this thread to ${failed.label}, but the move`
        } failed: ${agentError} The thread stays here.`,
        notification: {
          source: { kind: "background_task" },
          outcome: "failed",
          summary: `Could not move to ${failed.label}`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.ignoreCause({ log: true }));
  });

  /**
   * The thread's mode there: its own, lowered to the most its link allows. The other
   * environment refuses a broader one outright, which would fail the whole move.
   */
  const modeWithinLink = (environmentId: EnvironmentId, mode: RuntimeMode) =>
    links.get(environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.map((link) =>
        link === undefined ||
        link.access === "read-only" ||
        runtimeModeRank(mode) <= runtimeModeRank(link.access)
          ? mode
          : link.access,
      ),
    );

  const remoteProjects = Effect.fn("ThreadHandoff.remoteProjects")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
  ) {
    // Pages can shift while they are read, so a project can appear twice.
    const byId = new Map<ProjectId, ProjectListRow>();
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<ProjectListRow>;
        readonly nextCursor: number | null;
      } = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100, cursor })
        .pipe(Effect.mapError(fromRemote));
      for (const project of page.projects) byId.set(project.id, project);
      cursor = page.nextCursor;
    }
    return [...byId.values()];
  });

  const inspectRemoteProject = Effect.fn("ThreadHandoff.inspectRemoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const here = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity reads blank while its cache is cold.
    const identity =
      here === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    if (identity === null) {
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: "Choose the destination project for this thread.",
      } as const;
    }
    const matches = projectsWithRepository(
      yield* remoteProjects(scope, environmentId),
      identity,
    ).map(({ id, title, workspaceRoot }): ThreadHandoffProjectChoice => ({
      id,
      title,
      workspaceRoot,
    }));
    if (matches.length === 1) return { projectId: matches[0]!.id, reason: null } as const;
    return {
      projectId: null,
      projectSelectionRequired: true,
      reason:
        matches.length === 0
          ? `No project there has this repository (${repositoryGroupingKeyOf(identity)}). Add it there first.`
          : `Several projects there have this repository; pick one: ${matches.map((p) => p.title).join(", ")}.`,
      ...(matches.length > 1 ? { projectChoices: matches } : {}),
    } as const;
  });

  // Decide before accepting a move. Losing Git metadata between acceptance
  // and departure must never silently change a checkout into a folder move.
  const plainProject = Effect.fn("ThreadHandoff.plainProject")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    if (yield* managedFolders.isScratchProject(thread.projectId)) return false;
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (!project || project.trackedFolders?.length) return false;
    const root = path.resolve(project.workspaceRoot);
    if (thread.worktreePath !== null && path.resolve(thread.worktreePath) !== root) return false;
    if (path.dirname(root) === root || (yield* git.canPack(root))) return false;
    return yield* Effect.gen(function* () {
      return (
        (yield* fileSystem.lstat(root)).type === "Directory" &&
        !(yield* fileSystem.exists(path.join(root, ".git")))
      );
    }).pipe(Effect.orElseSucceed(() => false));
  });

  /** A scratch folder that has become a Git checkout still moves with its history. */
  const remoteProject = Effect.fn("ThreadHandoff.remoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    thread: OrchestrationV2AppThread,
    requested: ProjectId | undefined,
    registerIfMissing: boolean,
  ) {
    if (
      thread.worktreePath !== null &&
      (yield* managedFolders.isScratchProject(thread.projectId)) &&
      !(yield* git.canPack(thread.worktreePath))
    )
      return undefined;
    // An id the destination does not have, such as this machine's own, names no choice.
    if (
      requested !== undefined &&
      (yield* remoteProjects(scope, environmentId)).some((project) => project.id === requested)
    )
      return requested;
    const match = yield* inspectRemoteProject(scope, environmentId, thread.projectId);
    if (match.projectId !== null) return match.projectId;
    // An auto-accepted move must not bounce back as a user card when the
    // target has no project for this repository: register it there, then
    // re-match. Ambiguous repositories still need a choice.
    if (registerIfMissing && !("projectChoices" in match)) {
      const here = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (here !== undefined) {
        yield* forwarding
          .call(scope, ProjectToolkit.tools.t3_project_create, environmentId, {
            environmentId,
            title: here.title,
            workspaceRoot: here.workspaceRoot,
            createWorkspaceRootIfMissing: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        const created = yield* inspectRemoteProject(scope, environmentId, thread.projectId);
        if (created.projectId !== null) return created.projectId;
      }
    }
    // The agent can only answer with an id; a user picks from the card's list.
    const choices =
      registerIfMissing && "projectChoices" in match
        ? ` Pass projectId: ${match.projectChoices
            .map((choice) => `${choice.id} for ${choice.workspaceRoot}`)
            .join(", ")}.`
        : "";
    return yield* new ThreadHandoffError({
      reason: "project_required",
      message: `${match.reason}${choices}`,
    });
  });

  /** The thread's subagents, newest last, each with the thread it ran in. */
  const subagentsOf = Effect.fn("ThreadHandoff.subagentsOf")(function* (threadId: ThreadId) {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
    const listed = yield* Effect.forEach(
      subagents.slice(-MAX_SUBAGENTS_CARRIED),
      (subagent) =>
        (subagent.childThreadId === null
          ? Effect.undefined
          : threads
              .getThreadRecords(
                subagent.childThreadId,
                subagent.result?.trim() ? [] : ["messages"],
                {
                  messageRoles: ["assistant"],
                  recentMessageLimit: 1,
                },
              )
              .pipe(Effect.orElseSucceed(() => undefined))
        ).pipe(
          Effect.map((records) => ({
            subagent,
            child: records?.thread,
            last: records?.messages?.at(-1)?.text.trim().slice(0, MAX_SUBAGENT_REPORT_CHARS),
          })),
        ),
      { concurrency: 8 },
    );
    return { listed, unlisted: subagents.length - listed.length };
  });

  /**
   * What the thread's subagents were asked and last reported, and where the work from their
   * own checkouts is now. They stay here, and the agent that continues there cannot ask this
   * machine for them.
   */
  const subagentReports = (
    { listed, unlisted }: Effect.Success<ReturnType<typeof subagentsOf>>,
    extras: ReadonlyArray<HandoffGit.HandoffExtra>,
  ) => {
    if (listed.length === 0 && extras.length === 0) return [];
    const work = new Map(extras.map((extra) => [extra.cwd, extra]));
    let budget = MAX_SUBAGENT_REPORTS_CHARS;
    let listing = 0;
    let unfit = 0;
    const sections: Array<string> = [];
    // Newest first: when there are too many to carry in full, the older ones keep one line.
    for (const { subagent, child, last } of listed.toReversed()) {
      const moved = child?.worktreePath == null ? undefined : work.get(child.worktreePath);
      const heading = `${(subagent.title ?? child?.title ?? "Subagent").slice(0, 200)} (${subagent.status})`;
      const where = checkoutReport(moved);
      const task = subagent.prompt.trim();
      const said =
        subagent.result?.trim() || last || subagent.progress?.trim() || "It reported nothing.";
      const section =
        budget > 0
          ? [
              `## ${heading}`,
              `Task: ${task.slice(0, 2_000)}`,
              ...(where === undefined ? [] : [where]),
              said.slice(0, MAX_SUBAGENT_REPORT_CHARS),
            ].join("\n\n")
          : [`- ${heading}`, `Task: ${task.slice(0, 100)}`, `Report: ${said.slice(0, 160)}`, where]
              .filter(Boolean)
              .join(" ")
              .replace(/\s+/g, " ");
      if (listing + section.length > MAX_SUBAGENT_LISTING_CHARS) {
        unfit++;
        continue;
      }
      budget -= section.length;
      listing += section.length + 2;
      sections.push(section);
    }
    const branches = extras.flatMap((extra) =>
      extra.commit === null ? [] : [extra.branch + (extra.lfs ? " (Git LFS pointers)" : "")],
    );
    const missing = extras.flatMap((extra) =>
      extra.cwd === undefined && extra.left ? [`${extra.branch} stayed behind. ${extra.left}`] : [],
    );
    const names = branches.join(", ");
    const summary = [
      "Subagents this thread started before it moved stayed on the source machine. Their reports are in the imported conversation.",
      ...(names
        ? [
            names.length <= 4_000
              ? `Branches carried by this move: ${names}.`
              : `This move carried ${branches.length} branches. List them with git branch --list 't3code/moved/*'.`,
          ]
        : []),
      ...(missing.length
        ? [`${missing.length} previously carried branches did not move this time.`]
        : []),
      ...(unlisted + unfit > 0 ? [`${unlisted + unfit} earlier subagents are not listed.`] : []),
    ].join("\n\n");
    const inventory = names.length > 4_000 ? branches.map((branch) => `- ${branch}`) : [];
    return reportMessages(summary, [...sections, ...missing, ...inventory]);
  };

  /** Who sent a prompt the user did not type, as `destination` can name them. */
  const senderFor = Effect.fnUntraced(function* (
    item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
    destination: MoveDestination,
    titles: Map<ThreadId, string>,
  ) {
    const { createdBy, creationSource, scheduledTaskId, senderThreadId } = item;
    if (createdBy === "user" && scheduledTaskId === undefined) return undefined;
    let from = item.linkedSender;
    if (from === undefined && senderThreadId !== undefined) {
      let title = titles.get(senderThreadId);
      if (title === undefined) {
        // Only a label: clients show a generic name without it.
        const shell = yield* threads
          .getThreadShell(senderThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        title = shell?.title ?? "";
        titles.set(senderThreadId, title);
      }
      from = { environmentId: hereId, threadId: senderThreadId, title };
    }
    const sender: OrchestratorMcpImportedSender = {
      createdBy,
      creationSource,
      ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
      ...(from === undefined
        ? {}
        : from.environmentId === destination.environmentId
          ? { senderThreadId: from.threadId }
          : { linkedSender: { ...from, receiverLabel: destination.label } }),
    };
    return sender;
  });

  /** The conversation the thread shows: with what a fork inherits, without what was rewound. */
  const shownMessages = Effect.fn("ThreadHandoff.shownMessages")(function* (
    threadId: ThreadId,
    destination: MoveDestination,
  ) {
    const newestFirst: Array<OrchestratorMcpImportedMessage> = [];
    const titles = new Map<ThreadId, string>();
    let beforePosition = Number.POSITIVE_INFINITY;
    while (newestFirst.length < 2_000) {
      const page = yield* threads.getTimelinePage(threadId, {
        view: "messages",
        beforePosition,
        limit: 2_000,
      });
      for (const { item } of page.items.toReversed()) {
        if (
          (item.type !== "user_message" && item.type !== "assistant_message") ||
          (item.type === "assistant_message" && item.streaming) ||
          item.text.trim() === ""
        )
          continue;
        const context = item.type === "user_message" ? importableContext(item.context) : undefined;
        const sender =
          item.type === "user_message" ? yield* senderFor(item, destination, titles) : undefined;
        newestFirst.push({
          role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
          text: item.text.slice(0, 200_000),
          createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
          ...(context ? { context } : {}),
          ...(sender ? { sender } : {}),
        });
      }
      if (!page.hasEarlier) break;
      beforePosition = page.items[0]!.position;
    }
    return newestFirst;
  });

  /** Picks the messages a move carries. Without context, its room goes to older messages. */
  const conversation = (
    threadId: ThreadId,
    destination: MoveDestination,
    reports: ReadonlyArray<string>,
  ) =>
    shownMessages(threadId, destination).pipe(
      Effect.zipWith(DateTime.now, (items, now) => (withContext: boolean) => {
        const chunks: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
          role: "assistant",
          text,
          createdAt: DateTime.formatIso(now),
        }));
        const sizeOf = (message: OrchestratorMcpImportedMessage) =>
          Buffer.byteLength(JSON.stringify(message)) + 1;
        let room = 4 * 1024 * 1024 - chunks.reduce((sum, message) => sum + sizeOf(message), 0);
        // Automated prompts can fill a move by themselves. Hold room for the instructions the
        // agent's history protects there: the first and the last the user typed.
        const held = new Set<OrchestratorMcpImportedMessage>();
        if (items.some((item) => item.sender !== undefined)) {
          const typed = (item: OrchestratorMcpImportedMessage) =>
            item.role === "user" && item.sender === undefined && !isCompactionCommandMessage(item);
          for (const item of [items.find(typed), items.findLast(typed)]) {
            if (item === undefined || held.has(item)) continue;
            held.add(item);
            const { context: _context, ...textOnly } = item;
            room -= sizeOf(textOnly);
          }
        }
        let slots = 2_000 - chunks.length - held.size;
        let full = false;
        // Newest first, so recent context outlasts old messages. The cap keeps it from
        // taking the whole conversation's place.
        let contextRoom = 2 * 1024 * 1024;
        const messages: Array<OrchestratorMcpImportedMessage> = [];
        for (const item of items) {
          if (full && !held.has(item)) continue;
          const { context, ...textOnly } = item;
          const textBytes = sizeOf(textOnly);
          if (!held.has(item)) {
            full = slots === 0 || textBytes > room;
            if (full) continue;
            slots -= 1;
            room -= textBytes;
          }
          const contextBytes = context === undefined ? 0 : sizeOf(item) - textBytes;
          if (!withContext || contextBytes > Math.min(room, contextRoom)) {
            messages.push(textOnly);
            continue;
          }
          room -= contextBytes;
          contextRoom -= contextBytes;
          messages.push(item);
        }
        if (chunks.length > 0) {
          // Both import budgets favor recent messages. Keep the last exchange after the reports.
          const user = messages.findIndex((message) => message.role === "user");
          const assistant = messages.findIndex((message) => message.role === "assistant");
          messages.splice(Math.max(user, assistant) + 1, 0, ...chunks);
        }
        return messages.reverse();
      }),
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The conversation could not be read.",
            cause,
          }),
      ),
    );

  const hash = yield* PullProtocol.makeDigest;
  const placementRevision = (
    thread: OrchestrationV2AppThread,
    runId: RunId,
    messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ) =>
    hash(
      thread.id,
      runId,
      thread.projectId,
      thread.worktreePath ?? "",
      JSON.stringify([thread.modelSelection, thread.runtimeMode, thread.interactionMode]),
      JSON.stringify(messages.map(({ id, role, text, runId }) => [id, role, text, runId])),
    );

  const readHistory = (threadId: ThreadId, placing: boolean) =>
    threads
      .getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: placing ? 2001 : 2000,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "The conversation could not be read.",
              cause,
            }),
        ),
      );

  const placedConversation = (
    history: ReadonlyArray<OrchestrationV2ConversationMessage>,
    reports: ReadonlyArray<string>,
    excludeRun?: RunId,
  ) =>
    DateTime.now.pipe(
      Effect.map((now) => {
        const chunks: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
          role: "assistant",
          text,
          createdAt: DateTime.formatIso(now),
        }));
        const messages: Array<OrchestratorMcpImportedMessage> = [];
        let bytes = chunks.reduce(
          (sum, message) => sum + Buffer.byteLength(JSON.stringify(message)) + 1,
          0,
        );
        for (const message of history.toReversed()) {
          if (messages.length + chunks.length === 2_000) break;
          if (
            (excludeRun !== undefined && message.runId === excludeRun) ||
            message.streaming ||
            message.notification !== undefined ||
            message.delegatedCompletion !== undefined ||
            message.text.trim() === ""
          )
            continue;
          const imported = {
            role: message.role === "user" ? ("user" as const) : ("assistant" as const),
            text: message.text.slice(0, 200_000),
            createdAt: DateTime.formatIso(message.createdAt),
          };
          bytes += Buffer.byteLength(JSON.stringify(imported)) + 1;
          if (bytes > 4 * 1024 * 1024) break;
          messages.push(imported);
        }
        if (chunks.length > 0) {
          // Both import budgets favor recent messages. Keep the last exchange after the reports.
          const user = messages.findIndex((message) => message.role === "user");
          const assistant = messages.findIndex((message) => message.role === "assistant");
          messages.splice(Math.max(user, assistant) + 1, 0, ...chunks);
        }
        return messages.reverse();
      }),
    );

  /** Uploads the bundle there through its signed upload route. */
  const upload = Effect.fn("ThreadHandoff.upload")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    packed: Pick<HandoffGit.HandoffPackage, "bundlePath" | "bundleBytes"> & {
      readonly snapshot?: string;
    },
    beforeSend?: (attachmentId: string) => Effect.Effect<void, ThreadHandoffError>,
  ) {
    const mimeType =
      packed.snapshot === undefined ? "application/x-tar" : "application/x-git-bundle";
    const prepared = yield* forwarding
      .call(scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, environmentId, {
        upload: {
          type: "file",
          name:
            packed.snapshot === undefined
              ? "scratch.tar"
              : `${packed.snapshot.slice(0, 12)}.bundle`,
          mimeType,
          sizeBytes: packed.bundleBytes,
        },
      })
      .pipe(Effect.mapError(fromRemote));
    const resolved = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
        ),
      );
    const bytes = yield* fileSystem.readFile(packed.bundlePath).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The bundle could not be read.",
            cause,
          }),
      ),
    );
    if (beforeSend) yield* beforeSend(prepared.attachmentId);
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, mimeType)),
        ),
      )
      .pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- the request error names the signed upload URL
            new ThreadHandoffError({
              reason: "failed",
              message: "The linked environment stopped answering mid-upload.",
            }),
        ),
      );
    if (response.status !== 204) {
      // The route answers a refusal with its reason as text.
      const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: `The linked environment refused the upload (HTTP ${response.status})${
          detail === "" ? "." : `: ${detail.slice(0, 300)}`
        }`,
      });
    }
    return prepared.attachmentId;
  });

  type Departing = Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>;
  // Subagent snapshot commits belong to a particular upload. Repacking can change their ids.
  interface Recovery {
    readonly handoffId: string;
    upload?: {
      readonly bundle: NonNullable<Departing["sentBundle"]>;
      readonly extras: ReadonlyArray<HandoffGit.HandoffExtra>;
      readonly lfs: boolean;
    };
  }
  const recovering = new Map<ThreadId, Recovery>();
  const packWorkspace = Effect.fn("ThreadHandoff.packWorkspace")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
  ) {
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const cwd = thread.worktreePath ?? project?.workspaceRoot;
    // The other repositories the thread works in: its task folder's worktrees, or the
    // project's folders when it runs in the project folder itself. A retry confirming an
    // import skips them: the attempt that sent it already found them clean.
    const taskFolder =
      thread.worktreePath === null || handoff.confirmingImport === true
        ? null
        : yield* taskFolders
            .find(thread.worktreePath)
            .pipe(
              Effect.mapError(
                (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
              ),
            );
    const trackedFolders =
      handoff.confirmingImport === true
        ? []
        : taskFolder !== null
          ? taskFolder.repositories.map(({ worktreePath, name }) => ({
              path: worktreePath,
              name,
            }))
          : project !== undefined && cwd === project.workspaceRoot
            ? yield* projectFolders({
                workspaceRoot: project.workspaceRoot,
                trackedFolders: project.trackedFolders ?? [],
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              )
            : [];
    const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "No temp space for the move.",
            cause,
          }),
      ),
    );
    const packed =
      cwd === undefined
        ? undefined
        : yield* git
            .pack({
              cwd,
              handoffId: handoff.handoffId,
              outDir: tempDir,
              trackedFolders,
            })
            .pipe(
              // A folder outside git is refused too: moving only the conversation leaves its files behind.
              Effect.mapError(
                (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
              ),
            );
    return packed;
  });

  /** The move itself, from `departing`: package, send, import, then mark departed. */
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Departing,
  ) {
    const threadId = thread.id;
    const previous = recovering.get(threadId);
    const recovery: Recovery =
      previous?.handoffId === handoff.handoffId ? previous : { handoffId: handoff.handoffId };
    const stopRecovering = () => {
      if (recovering.get(threadId) === recovery) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    // An earlier send got no answer, so the thread may already be there.
    let mayHaveLanded = uncertain;
    if (uncertain) recovering.set(threadId, recovery);
    const scope = scopeFor(thread);
    let replaceBundle = false;
    let receiverBase: string | undefined;
    const attempt = Effect.gen(function* () {
      const projectId =
        handoff.sentScratch !== undefined ||
        (handoff.projectId === undefined && (yield* plainProject(thread)))
          ? undefined
          : (handoff.projectId ??
            (yield* remoteProject(scope, handoff.environmentId, thread, undefined, false)));
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      // The other repositories the thread works in: its task folder's worktrees, or the
      // project's folders when it runs in the project folder itself. A retry confirming an
      // import skips them: the attempt that sent it already found them clean.
      const taskFolder =
        projectId === undefined || thread.worktreePath === null || handoff.confirmingImport === true
          ? null
          : yield* taskFolders
              .find(thread.worktreePath)
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      const trackedFolders =
        projectId === undefined || handoff.confirmingImport === true
          ? []
          : taskFolder !== null
            ? taskFolder.repositories.map(({ worktreePath, name }) => ({
                path: worktreePath,
                name,
              }))
            : project !== undefined && cwd === project.workspaceRoot
              ? yield* projectFolders({
                  workspaceRoot: project.workspaceRoot,
                  trackedFolders: project.trackedFolders ?? [],
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                )
              : [];
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
              cause,
            }),
        ),
      );
      const records = yield* readHistory(threadId, handoff.placementRunId !== undefined);
      const placementData =
        handoff.placementRunId === undefined
          ? undefined
          : placementHistory(
              records.messages,
              projectId === undefined ? undefined : cwd,
              handoff.placementRunId,
              handoff.continuationPrompt,
            );
      if (typeof placementData === "string")
        return yield* new ThreadHandoffError({ reason: "refused", message: placementData });
      if (
        handoff.placementRunId &&
        handoff.placementRevision &&
        handoff.placementRevision !==
          (yield* placementRevision(thread, handoff.placementRunId, records.messages))
      )
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Placement inputs changed.",
        });
      const subagents = yield* subagentsOf(threadId);
      const checkouts = new Map<string, string>();
      for (const { child } of subagents.listed.toReversed()) {
        if (
          child?.worktreePath != null &&
          child.worktreePath !== cwd &&
          !checkouts.has(child.worktreePath)
        ) {
          checkouts.set(
            child.worktreePath,
            movedBranch(handoff.handoffId, checkouts.size, child.branch),
          );
        }
      }
      const requested = [
        ...(thread.movedSubagentBranches ?? []).map((branch) => ({ branch })),
        ...[...checkouts].map(([cwd, branch]) => ({ cwd, branch })),
      ];
      // The saved bundle can outlive its checkout. Only extra branches need commit ids
      // missing from the saved state. Confirm those moves before rebuilding their bundle.
      const saved = replaceBundle || recovery.upload ? undefined : handoff.sentBundle;
      const confirmOnly = saved !== undefined && requested.length > 0;
      let scratch = handoff.sentScratch;
      const uploadScratch = Effect.gen(function* () {
        if (!project) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "The No project folder is unavailable.",
          });
        }
        const plain = yield* plainProject(thread);
        const archive = yield* HandoffScratch.pack(
          plain ? path.dirname(project.workspaceRoot) : project.workspaceRoot,
          plain ? project.workspaceRoot : thread.worktreePath,
          tempDir,
          handoff.placementRunId !== undefined,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        // Remember a replacement before POST. Shutdown can lose the reply to a stored archive.
        return yield* upload(
          scope,
          handoff.environmentId,
          archive,
          scratch === undefined
            ? undefined
            : (sentScratch) =>
                setHandoff(
                  threadId,
                  "departing",
                  { ...handoff, confirmingImport: true, sentScratch },
                  `replace-scratch:${sentScratch}`,
                ).pipe(Effect.uninterruptible),
        );
      });
      if (projectId === undefined && scratch === undefined) {
        scratch = yield* uploadScratch;
      }
      if (replaceBundle && cwd === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "The checkout for this move is unavailable.",
        });
      }
      const useDestination =
        handoff.useDestinationProject === true && handoff.placementRunId === undefined;
      if (useDestination && !handoff.confirmingImport && !(yield* plainProject(thread)))
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "The source project changed during the move.",
        });
      const packed =
        useDestination || projectId === undefined || cwd === undefined || saved || recovery.upload
          ? undefined
          : yield* git
              .pack({
                cwd,
                handoffId: handoff.handoffId,
                requireCompleteWorkspace: handoff.placementRunId !== undefined,
                ...(receiverBase === undefined ? {} : { receiverBase }),
                ...(placementData ? { requiredFiles: placementData.requiredFiles } : {}),
                outDir: tempDir,
                trackedFolders,
                extras: requested,
              })
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      if (
        handoff.placementRunId !== undefined &&
        !saved &&
        !recovery.upload &&
        scratch === undefined &&
        (!packed || packed.lfs || packed.extras.some((extra) => extra.left || extra.lfs))
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Incomplete workspace for placement.",
        });
      }
      if (packed !== undefined) {
        if (replaceBundle && handoff.confirmingImport) uncertain = true;
        const attachmentId = yield* upload(scope, handoff.environmentId, packed);
        const { branch, tip, snapshot, extras, lfs } = packed;
        recovery.upload = { bundle: { attachmentId, branch, tip, snapshot }, extras, lfs };
      }
      // Save a reusable replacement before import, even on a retry of a failed state write.
      // Bundles with extra branches still need their in-memory snapshot ids.
      if (
        handoff.confirmingImport &&
        recovery.upload?.extras.length === 0 &&
        recovery.upload.bundle.attachmentId !== handoff.sentBundle?.attachmentId
      ) {
        yield* setHandoff(
          threadId,
          "departing",
          { ...handoff, sentBundle: recovery.upload.bundle },
          `replace-bundle:${recovery.upload.bundle.attachmentId}`,
        ).pipe(Effect.uninterruptible);
      }
      const bundle =
        recovery.upload?.bundle ??
        (confirmOnly ? { ...saved, attachmentId: "confirm-only" } : saved);
      const extras = recovery.upload?.extras ?? [];
      const subagentBranches = extras.flatMap(({ branch, commit }) =>
        commit === null ? [] : [{ branch, commit }],
      );
      const continuation =
        placementData?.prompt ??
        handoff.continuationPrompt ??
        (bundle === undefined && scratch === undefined
          ? "This thread was moved here with its conversation. Continue where it left off."
          : DEFAULT_CONTINUATION);
      const lfsNotice = saved
        ? ` If the moved checkout or its subagent branches contain Git LFS pointers, follow this guidance. ${LFS_DOWNLOAD_GUIDANCE}`
        : recovery.upload?.lfs
          ? ` Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
          : extras.some((extra) => extra.commit !== null && extra.lfs)
            ? ` Some moved subagent branches contain Git LFS pointers. ${LFS_DOWNLOAD_GUIDANCE}`
            : "";
      const promptWith = (notice: string) =>
        continuation.slice(0, 120_000 - notice.length) + notice;
      const reports = subagentReports(subagents, extras);
      const placedMessages =
        handoff.placementRunId === undefined
          ? []
          : yield* placedConversation(
              placementData?.messages ?? records.messages,
              reports,
              handoff.placementRunId,
            );
      const messagesToMove =
        handoff.placementRunId === undefined
          ? yield* conversation(threadId, handoff, reports)
          : (_withContext: boolean) => placedMessages;
      const importArgs = {
        ...(handoff.placementRevision ? { placementRevision: handoff.placementRevision } : {}),
        source: {
          environmentId: hereId,
          threadId,
          handoffId: handoff.handoffId,
        },
        ...(scratch === undefined ? { projectId } : {}),
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: yield* modeWithinLink(handoff.environmentId, thread.runtimeMode),
        interactionMode: thread.interactionMode,
        messages: messagesToMove(true),
        continuationPrompt: promptWith(lfsNotice),
        ...(placementData?.commandSummary
          ? { completedCommandSummary: placementData.commandSummary }
          : {}),
        ...(subagentBranches.length === 0 ? {} : { subagentBranches }),
        ...(bundle === undefined ? {} : { bundle }),
      };
      const optional: Pick<OrchestratorMcpThreadImportInput, "group" | "pin" | "messageContext"> = {
        ...(thread.group ? { group: thread.group } : {}),
        ...(thread.pinnedAt
          ? { pin: { pinnedAt: thread.pinnedAt, orderKey: thread.pinOrderKey ?? null } }
          : {}),
        ...(importArgs.messages.some((message) => message.context) ? { messageContext: true } : {}),
      };
      const importWith = (args: typeof importArgs & typeof optional) =>
        Effect.suspend(() =>
          forwarding.call(
            scope,
            ProjectToolkit.tools.t3_thread_import,
            handoff.environmentId,
            scratch === undefined ? args : { ...args, scratch },
          ),
        );
      const sendImport = importWith({ ...importArgs, ...optional }).pipe(
        Effect.catchIf(
          (error) =>
            (refusesArgument(error, "group") ||
              refusesArgument(error, "pin") ||
              refusesArgument(error, "messageContext")) &&
            !refusesArgument(error, "subagentBranches"),
          (error) => {
            const { group, pin, messageContext } = optional;
            return importWith({
              ...importArgs,
              ...(group && !refusesArgument(error, "group") ? { group } : {}),
              ...(pin && !refusesArgument(error, "pin") ? { pin } : {}),
              ...(refusesArgument(error, "messageContext")
                ? {
                    messages: messagesToMove(false),
                    continuationPrompt: promptWith(lfsNotice + CONTEXT_LEFT_NOTICE),
                  }
                : messageContext
                  ? { messageContext }
                  : {}),
            });
          },
        ),
      );
      // Older importers treated a failed shell lookup as absence. Their workspace
      // refusals need an independent read of this exact move before releasing the source.
      const importThere = sendImport.pipe(
        Effect.catchIf(
          (failure) =>
            !handoff.placementRevision &&
            mayHaveLanded &&
            failure.code === "invalid_request" &&
            !ALREADY_IMPORTED_REFUSAL.test(failure.message),
          (failure) =>
            Effect.gen(function* () {
              // Git and submodule failures have variable messages. A non-pending id
              // can confirm an import but cannot prepare a new checkout.
              if (!isLegacyWorkspaceRefusal(failure.message)) {
                if (!bundle) return yield* failure;
                const probe = yield* Effect.result(
                  importWith({
                    ...importArgs,
                    bundle: { ...bundle, attachmentId: "confirm-only" },
                  }),
                );
                if (probe._tag === "Success") return probe.success;
                if (
                  probe.failure.code !== "invalid_request" ||
                  probe.failure.message !== NOT_PENDING
                )
                  return yield* failure;
              }
              const id = yield* importedThreadId(crypto, importArgs.source);
              const read = yield* Effect.result(
                forwarding.readThread(scope, handoff.environmentId, {
                  threadId: id,
                  limit: 1,
                  runLimit: 1,
                }),
              );
              const missing =
                read._tag === "Failure" &&
                read.failure.code === "thread_not_found" &&
                read.failure.message === `Thread ${id} is no longer available.`;
              return yield* new OrchestratorMcpFailure({
                code: missing ? "thread_not_found" : "orchestration_error",
                message: failure.message,
              });
            }),
        ),
      );
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* setHandoff(
          threadId,
          "departing",
          {
            ...handoff,
            confirmingImport: true,
            ...(bundle === undefined ? {} : { sentBundle: bundle }),
            ...(scratch === undefined ? {} : { sentScratch: scratch }),
          },
          receiverBase === undefined
            ? "confirming-import"
            : `replace-bundle:${bundle?.attachmentId}`,
        ).pipe(
          Effect.tap(() => Effect.sync(() => recovering.set(threadId, recovery))),
          Effect.uninterruptible,
        );
      }
      const sendOrResend = Effect.gen(function* () {
        const first = yield* Effect.result(importThere);
        if (first._tag === "Success" || first.failure.code !== "orchestration_error") return first;
        mayHaveLanded = true;
        const second = yield* Effect.result(importThere);
        return second._tag === "Failure" && second.failure.code === "orchestration_error"
          ? first
          : second;
      });
      let reply = yield* sendOrResend;
      // A receiver missing the base can still take this exact generation.
      // Retry the bundle against its reported base before racing revocation.
      if (
        reply._tag === "Failure" &&
        bundle &&
        !handoff.confirmingImport &&
        !replaceBundle &&
        reply.failure.code === "thread_not_found" &&
        reply.failure.handoffBase !== undefined
      ) {
        receiverBase = reply.failure.handoffBase;
        delete recovery.upload;
        replaceBundle = true;
        return yield* fromRemote(reply.failure);
      }
      if (handoff.placementRevision && reply._tag === "Failure") {
        // A missing thread does not rule out a delayed import. Only the matching
        // persisted rejection makes the source runnable again.
        uncertain = true;
        const revoked = yield* Effect.result(
          forwarding.call(scope, ProjectToolkit.tools.t3_thread_import, handoff.environmentId, {
            ...importArgs,
            messages: [],
            revokePlacement: true,
          }),
        );
        if (
          revoked._tag === "Failure" &&
          revoked.failure.code === "thread_not_found" &&
          revoked.failure.message === `Placement revoked: ${handoff.handoffId}`
        )
          uncertain = false;
        return yield* fromRemote(reply.failure);
      }
      // The receiver forgets pending upload owners on restart. A lost reply alone
      // must still confirm the saved upload, even when the source folder is gone.
      if (
        scratch !== undefined &&
        reply._tag === "Failure" &&
        (reply.failure.code === "invalid_request" || reply.failure.code === "thread_not_found") &&
        reply.failure.message === UPLOAD_OWNER_REFUSAL
      ) {
        // The replacement command is durable even if its import reply never arrived.
        const replaced = yield* receipts
          .getByCommandId(
            CommandId.make(
              `command:handoff:${threadId}:${handoff.handoffId}:replace-scratch:${scratch}`,
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
            ),
          );
        const missing = reply.failure.code === "thread_not_found";
        if (Option.isSome(replaced)) {
          uncertain = !missing;
          return yield* fromRemote(reply.failure);
        }
        const replacement = yield* Effect.result(uploadScratch);
        if (replacement._tag === "Failure") {
          uncertain = mayHaveLanded && !missing;
          return yield* replacement.failure;
        }
        scratch = replacement.success;
        reply = yield* sendOrResend;
      }
      if (reply._tag === "Success") return reply.success;
      if (
        bundle !== undefined &&
        (reply.failure.code === "thread_not_found" || reply.failure.code === "invalid_request") &&
        (confirmOnly
          ? reply.failure.message ===
            "The file must be a pending upload from t3_attachment_prepare_upload."
          : reply.failure.message === UPLOAD_OWNER_REFUSAL ||
            reply.failure.message === "The upload was not found. Upload it again.")
      ) {
        delete recovery.upload;
        // Only a confirmed miss lets a missing checkout end the move. A second
        // lost upload stays scheduled until the next sweep.
        uncertain =
          replaceBundle || !handoff.confirmingImport || reply.failure.code !== "thread_not_found";
        replaceBundle = true;
        return yield* fromRemote(reply.failure);
      }
      // On retry even a peer's invalid_request can precede the import lookup.
      uncertain =
        ALREADY_IMPORTED_REFUSAL.test(reply.failure.message) ||
        (mayHaveLanded && reply.failure.code !== "thread_not_found");
      return yield* fromRemote(reply.failure);
    }).pipe(Effect.scoped, Effect.result);
    let result = yield* attempt;
    // Replace once per sweep. On the initial send the next sweep must read the persisted fence.
    if (replaceBundle && (handoff.confirmingImport || receiverBase !== undefined)) {
      result = yield* attempt;
    }
    if (result._tag === "Failure") {
      if (uncertain) return yield* result.failure;
      yield* failMove(
        threadId,
        "departing",
        {
          state: "failed",
          handoffId: handoff.handoffId,
          environmentId: handoff.environmentId,
          label: handoff.label,
          ...(handoff.placementRunId ? { placementRunId: handoff.placementRunId } : {}),
          lastError: result.failure.message,
        },
        handoff.autoAccepted === true,
        messageForAgent(result.failure),
      );
      stopRecovering();
      return yield* result.failure;
    }
    if (handoff.placementRunId !== undefined && result.success.runId === null) {
      recovering.set(threadId, recovery);
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: "The peer has not confirmed the reserved turn.",
      });
    }
    const departed: OrchestrationV2ThreadHandoff = {
      state: "departed",
      handoffId: handoff.handoffId,
      environmentId: handoff.environmentId,
      label: handoff.label,
      threadId: result.success.threadId,
    };
    yield* setHandoff(
      threadId,
      "departing",
      departed,
      "departed",
      undefined,
      undefined,
      handoff.placementRunId === undefined ? undefined : (result.success.runId ?? undefined),
    );
    stopRecovering();
    // Either upload may have landed before a reply was lost. Only now can we discard the other.
    const original = handoff.sentBundle?.attachmentId;
    const rebuilt = recovery.upload?.bundle.attachmentId;
    if (original && rebuilt && original !== rebuilt) {
      for (const attachmentId of result.success.created ? [original] : [original, rebuilt]) {
        yield* forwarding
          .call(scope, AttachmentToolkit.tools.t3_attachment_discard, handoff.environmentId, {
            attachmentId,
          })
          .pipe(Effect.ignore, Effect.forkIn(handoffs));
      }
    }
    return departed;
  });

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
  const depart = Effect.fn("ThreadHandoff.departCurrent")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "not_found",
            message: "The thread was not found.",
            cause,
          }),
      ),
    );
    const handoff = thread.handoff;
    if (handoff?.state !== "departing") {
      recovering.delete(threadId);
      return handoff;
    }
    const { handoffId } = handoff;
    if (handoffId.startsWith("pull-")) return handoff;
    if (departing.has(handoffId)) return undefined;
    departing.add(handoffId);
    return yield* departOnce(thread, handoff).pipe(
      Effect.ensuring(Effect.sync(() => departing.delete(handoffId))),
    );
  });

  /** Background subagents outlive their turn and still change the checkout a move would pack. */
  const subagentsStillWork = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false,
      ),
      Effect.orElseSucceed(() => false),
    );

  const options: ThreadHandoff["Service"]["options"] = Effect.fn("ThreadHandoff.options")(
    function* (threadId) {
      const records = yield* threads.getThreadRecords(threadId, []).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "not_found",
              message: "The thread was not found.",
              cause,
            }),
        ),
      );
      const listed = yield* links.list.pipe(
        Effect.mapError(
          (cause) => new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
        ),
      );
      const cwd =
        records.thread.worktreePath ??
        (yield* projects.getById(records.thread.projectId).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.orElseSucceed(() => undefined),
        ));
      const notGit = cwd !== undefined && !(yield* git.canPack(cwd));
      const scratch =
        notGit &&
        ((records.thread.worktreePath !== null &&
          (yield* managedFolders.isScratchProject(records.thread.projectId))) ||
          (yield* plainProject(records.thread)));
      const options = yield* Effect.forEach(
        listed,
        (link) =>
          Effect.gen(function* () {
            const destination = { environmentId: link.environmentId, label: link.label };
            if (link.status !== "reachable" || link.access === "read-only") {
              return {
                ...destination,
                projectId: null,
                reason:
                  link.status === "expired"
                    ? "The link expired."
                    : link.status !== "reachable"
                      ? "Not answering right now."
                      : "This link is read-only, so nothing can be moved over it.",
              };
            }
            if (scratch) return { ...destination, projectId: null, reason: null };
            if (notGit) {
              return {
                ...destination,
                projectId: null,
                reason:
                  "This thread's folder is not a Git repository with a commit, so it cannot move.",
              };
            }
            return yield* inspectRemoteProject(
              scopeFor(records.thread),
              link.environmentId,
              records.thread.projectId,
            ).pipe(
              Effect.map((match) => ({ ...destination, ...match })),
              Effect.catch((error) =>
                Effect.succeed({ ...destination, projectId: null, reason: error.message }),
              ),
            );
          }),
        { concurrency: 4 },
      );
      return { options, scratch };
    },
  );

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

  const requestCards = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) =>
          records.turnItems.flatMap((item) =>
            item.type === "handoff_request" && item.runId !== null && item.nodeId !== null
              ? [{ ...item, runId: item.runId, nodeId: item.nodeId }]
              : [],
          ),
        ),
        Effect.mapError(notFound),
      );
  type RequestCard = Effect.Success<ReturnType<typeof requestCards>>[number];

  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const pulls = yield* KeyedLock.make<ThreadId>();
  const answerPull: ThreadHandoff["Service"]["answerPull"] = Effect.fn("ThreadHandoff.answerPull")(
    function* (caller, input) {
      const { threadId, turnItemId, projectId, sourceEnvironmentId } = input;
      const environmentId = caller.peerEnvironmentId;
      const deny = () =>
        PullProtocol.refused("There is no matching handoff request for this link and project.");
      if (
        !caller.peerLink ||
        caller.access !== "full-access" ||
        environmentId === undefined ||
        sourceEnvironmentId !== hereId ||
        environmentId === hereId
      )
        return yield* deny();
      // The public move id binds all retries to the exact authenticated session and approval.
      const handoffId =
        "pull-" +
        (yield* hash(
          caller.sessionId,
          environmentId,
          hereId,
          threadId,
          turnItemId,
          projectId,
        )).slice(0, 32);
      const label = caller.label.replace(/^T3 Code · /, "");
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      const current = thread.handoff;
      if (current?.handoffId !== handoffId) {
        if (
          input.step !== "prepare" ||
          (current !== undefined && current.state !== "failed") ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin))
        )
          return yield* deny();
        const card = (yield* requestCards(threadId)).find(
          (candidate) => candidate.id === turnItemId,
        );
        if (
          card?.handoffStatus !== "pending" ||
          card.environmentId !== environmentId ||
          (card.projectId !== undefined && card.projectId !== projectId)
        )
          return yield* deny();
        const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(notFound));
        if (shell === null) return yield* notFound();
        if (shell.activeRunId !== null)
          return yield* PullProtocol.refused("Finish the current turn before moving this thread.");
        if (shell.pendingBackgroundTasks?.some((task) => task.kind === "subagent"))
          return yield* PullProtocol.refused(SUBAGENTS_STILL_WORK);
        yield* setHandoff(
          threadId,
          current?.state ?? null,
          {
            state: "departing",
            handoffId,
            projectId,
            environmentId,
            label,
            ...(card.continuationPrompt === undefined
              ? {}
              : { continuationPrompt: card.continuationPrompt }),
          },
          // A busy-thread refusal gets a durable command receipt. Only the move id spans attempts.
          `pull:${yield* random.uuidV4()}`,
          undefined,
          turnItemId,
        );
        return yield* PullProtocol.encode({ state: "ready", handoffId });
      }
      if (current.state === "departed")
        return yield* PullProtocol.encode({
          state: "departed",
          handoffId,
          threadId: current.threadId,
        });
      if (current.state === "failed")
        return yield* PullProtocol.encode({ state: "aborted", handoffId });
      if (current.state !== "departing") return yield* deny();
      if (input.step === "prepare")
        return yield* PullProtocol.encode({ state: "ready", handoffId });
      if (input.step === "abort") {
        yield* setHandoff(
          threadId,
          "departing",
          {
            state: "failed",
            handoffId,
            environmentId,
            label,
            lastError: "The destination could not import the thread.",
          },
          "failed",
        );
        return yield* PullProtocol.encode({ state: "aborted", handoffId });
      }
      if (input.step === "complete") {
        const landed = yield* importedThreadId(crypto, {
          environmentId: hereId,
          threadId,
          handoffId,
        });
        yield* setHandoff(
          threadId,
          "departing",
          { state: "departed", handoffId, environmentId, label, threadId: landed },
          "departed",
        );
        return yield* PullProtocol.encode({ state: "departed", handoffId, threadId: landed });
      }
      const records = yield* threads
        .getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user", "assistant"],
          recentMessageLimit: 2001,
        })
        .pipe(Effect.mapError(notFound));
      const messages = records.messages
        .filter(
          (m) =>
            !m.streaming &&
            m.notification === undefined &&
            m.delegatedCompletion === undefined &&
            (m.text.trim() !== "" || m.attachments.length > 0),
        )
        .map((m) => ({
          role: m.role === "user" ? ("user" as const) : ("assistant" as const),
          text: m.text,
          createdAt: DateTime.formatIso(m.createdAt),
          attachments: m.attachments,
        }));
      if (input.step === "export-chunk") {
        const page = PullProtocol.paginateRecordsToNdjsonChunk(
          messages,
          input.cursor ?? 0,
          PullProtocol.MAX_HANDOFF_CHUNK_BYTES,
        );
        return yield* PullProtocol.encode(
          {
            state: "chunk",
            handoffId,
            cursor: page.cursor,
            nextCursor: page.nextCursor,
            done: page.done,
            chunkBytes: page.chunk.length,
          },
          [page.chunk],
        );
      }
      const packed = yield* packWorkspace(thread, current);
      if (packed === undefined)
        return yield* PullProtocol.refused("The source workspace was not found.");
      const missing = () => PullProtocol.refused("A handoff file is missing or incomplete.");
      const bundleBytes = yield* fileSystem
        .readFile(packed.bundlePath)
        .pipe(Effect.mapError(missing));
      const bundleMeta = {
        branch: packed.branch,
        tip: packed.tip,
        snapshot: packed.snapshot,
        sizeBytes: packed.bundleBytes,
      };
      const packageHeader: Extract<PullProtocol.Header, { readonly state: "package" }> = {
        state: "package",
        handoffId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        messages,
        continuationPrompt: current.continuationPrompt ?? DEFAULT_CONTINUATION,
        bundle: bundleMeta,
      };
      const inlineHeaderBytes = yield* PullProtocol.encodedHeaderBytes(packageHeader);
      if (
        records.messages.length > 2000 ||
        messages.some((m) => m.text.length > 200000) ||
        inlineHeaderBytes > PullProtocol.MAX_HANDOFF_INLINE_BYTES
      ) {
        return yield* PullProtocol.encode(
          {
            state: "chunked",
            handoffId,
            title: thread.title,
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            continuationPrompt: current.continuationPrompt ?? DEFAULT_CONTINUATION,
            totalMessages: messages.length,
            bundle: bundleMeta,
          },
          [bundleBytes],
        );
      }
      const files = [bundleBytes];
      let total = 0;
      for (const m of messages) {
        for (const attachment of m.attachments) {
          const file = resolveAttachmentPath({ attachmentsDir, attachment });
          total += attachment.sizeBytes;
          if (total > PullProtocol.maxAttachments)
            return yield* PullProtocol.refused("The attachments exceed the handoff size limit.");
          if (
            file === null ||
            parseThreadSegmentFromAttachmentId(attachment.id) !==
              toSafeThreadAttachmentSegment(threadId)
          )
            return yield* missing();
          const info = yield* fileSystem.stat(file).pipe(Effect.mapError(missing));
          if (Number(info.size) !== attachment.sizeBytes) return yield* missing();
          files.push(yield* fileSystem.readFile(file).pipe(Effect.mapError(missing)));
        }
      }
      return yield* PullProtocol.encode(packageHeader, files);
    },
    Effect.scoped,
    (effect, _caller, input) => pulls.withLock(input.threadId, effect),
  );

  const recordRequest = (
    card: Pick<
      RequestCard,
      "id" | "threadId" | "runId" | "nodeId" | "environmentId" | "label" | "projectId"
    > & { readonly continuationPrompt?: string | undefined },
    handoffStatus: RequestCard["handoffStatus"],
  ) =>
    threads
      .dispatch({
        type: "handoff_request.record",
        commandId: CommandId.make(`handoff-request:${card.id}:${handoffStatus}`),
        threadId: card.threadId,
        runId: card.runId,
        nodeId: card.nodeId,
        turnItemId: card.id,
        ...(card.environmentId === undefined ? {} : { environmentId: card.environmentId }),
        ...(card.label === undefined ? {} : { label: card.label }),
        ...(card.projectId === undefined ? {} : { projectId: card.projectId }),
        ...(card.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: card.continuationPrompt }),
        handoffStatus,
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /** Ends requests still open, which a newer request or a move by other means replaces. */
  const closeOpenRequests = (threadId: ThreadId) =>
    requestCards(threadId).pipe(
      Effect.flatMap((cards) =>
        Effect.forEach(
          cards.filter((card) => card.handoffStatus === "pending"),
          (card) => recordRequest(card, "cancelled"),
          { discard: true },
        ),
      ),
    );

  const propose: ThreadHandoff["Service"]["propose"] = Effect.fn("ThreadHandoff.propose")(
    function* (scope, input) {
      if (scope.thread === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Only an agent running in a T3 thread can ask to move it.",
        });
      }
      const threadId = scope.thread.threadId;
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], { runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES })
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: stillFenced(thread.id),
        });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      // The card belongs to the turn that asks, as a link or secret request does.
      const run = ThreadManagement.latestActiveRun(records);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Asking to move a thread requires an active run of that thread's own agent.",
        });
      }
      const suggested =
        input.environmentId === undefined
          ? undefined
          : yield* links.get(input.environmentId).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            );
      const suggestion =
        input.environmentId === undefined
          ? {}
          : {
              environmentId: input.environmentId,
              ...(suggested === undefined ? {} : { label: suggested.label }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            };
      // This machine may accept its own agents' moves without a client answering.
      // Fails closed — no settings service or no flag, no move. An auto-accepted
      // move never records a card: no card exists to leave pending when the move
      // refuses, and a refusal is the agent's error, not the user's question.
      const autoAccept =
        input.environmentId !== undefined &&
        serverSettings._tag === "Some" &&
        (yield* serverSettings.value.getSettings.pipe(
          Effect.map((settings) => settings.handoffAutoAccept === true),
          Effect.orElseSucceed(() => false),
        ));
      yield* closeOpenRequests(threadId);
      if (autoAccept) {
        yield* startMove(
          {
            threadId,
            environmentId: input.environmentId!,
            projectId: input.projectId,
            continuationPrompt: input.continuationPrompt,
          },
          true,
        );
        return { ...suggestion, autoAccepted: true };
      }
      const requestId = TurnItemId.make(
        `turn-item:handoff-request:${(yield* random.uuidV4()).replaceAll("-", "")}`,
      );
      const request = {
        id: requestId,
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        ...suggestion,
        continuationPrompt: input.continuationPrompt,
      };
      yield* recordRequest(request, "pending");
      return suggestion;
    },
  );

  /**
   * The move itself. `agentInitiated` is an auto-accepted proposal: it moves
   * without a card, so a busy thread defers to turn end with no request to accept.
   */
  const scheduler = yield* Effect.serviceOption(ClusterScheduler.ClusterScheduler);
  const reservations = new Map<EnvironmentId, number>();
  const releaseReservation = (id: EnvironmentId) =>
    Effect.sync(() => {
      const left = (reservations.get(id) ?? 1) - 1;
      if (left > 0) reservations.set(id, left);
      else reservations.delete(id);
    });
  const startMove = Effect.fn("ThreadHandoff.startMove")(function* (
    input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
      readonly turnItemId?: TurnItemId | undefined;
      readonly continuationPrompt?: string | undefined;
      readonly placementRunId?: RunId;
      readonly placementRevision?: string;
    },
    agentInitiated: boolean,
  ) {
    const records = yield* threads
      .getThreadRecords(input.threadId, ["runs"])
      .pipe(Effect.mapError(notFound));
    const thread = records.thread;
    if (thread.archivedAt !== null) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "Unarchive the thread to move it.",
      });
    }
    // Moving on over a broader link would shed the limit this thread arrived with.
    if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: stillFenced(thread.id),
      });
    }
    const current = thread.handoff?.state ?? null;
    if (current === "pending" || current === "departing" || current === "departed") {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: `This thread's move is already ${current}.`,
      });
    }
    const request =
      input.turnItemId === undefined
        ? undefined
        : (yield* requestCards(input.threadId)).find((card) => card.id === input.turnItemId);
    if (input.turnItemId !== undefined && request?.handoffStatus !== "pending") {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "This request to move the thread was already answered.",
      });
    }
    const link = yield* links.get(input.environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.mapError(
        (cause) => new ThreadHandoffError({ reason: "refused", message: cause.message }),
      ),
    );
    if (link === undefined) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "That environment is not linked.",
      });
    }
    if (input.placementRunId !== undefined && link.access === "read-only") {
      return yield* new ThreadHandoffError({ reason: "refused", message: "read_only_link" });
    }
    // The project the agent named holds only for the machine it suggested.
    const projectHint =
      input.projectId ??
      (request?.environmentId === input.environmentId ? request.projectId : undefined);
    // Resolved once and kept, so a restart mid-move lands in the same project.
    const plain = input.placementRunId === undefined && (yield* plainProject(thread));
    // A named peer project already holds the files the agent needs. With
    // no named target, carry the folder into an isolated scratch workspace.
    const projectId =
      plain && projectHint === undefined
        ? undefined
        : yield* remoteProject(
            scopeFor(thread),
            input.environmentId,
            thread,
            projectHint,
            agentInitiated && input.placementRunId === undefined,
          );
    const token = (yield* random.uuidV4()).replaceAll("-", "");
    const handoffId =
      input.placementRunId === undefined
        ? token
        : `place-${token}${input.placementRevision ? "-v2" : ""}`;
    const busy = records.runs.some((run) =>
      ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
    );
    const base = {
      handoffId,
      environmentId: input.environmentId,
      label: link.label,
      projectId,
      ...(plain && projectId !== undefined ? { useDestinationProject: true as const } : {}),
      // The balancer's placement of an unstarted turn has no agent waiting on it.
      ...(agentInitiated && input.placementRunId === undefined
        ? { autoAccepted: true as const }
        : {}),
      ...((request?.continuationPrompt ?? input.continuationPrompt) === undefined
        ? {}
        : { continuationPrompt: request?.continuationPrompt ?? input.continuationPrompt }),
    };
    // Once the move starts, the server owns it even if the client stops waiting.
    return yield* Effect.gen(function* () {
      if (input.placementRunId !== undefined) {
        const moving: Departing = {
          state: "departing",
          ...base,
          placementRunId: input.placementRunId,
          ...(input.placementRevision
            ? {
                placementRevision: input.placementRevision,
                prepareUntilMs:
                  (yield* Clock.currentTimeMillis) + ClusterPlacement.MAX_SNAPSHOT_AGE_MS,
              }
            : {}),
        };
        yield* setHandoff(input.threadId, current, moving, "departing");
        recovering.set(input.threadId, { handoffId });
        yield* depart(input.threadId).pipe(
          Effect.tap((result) =>
            Effect.logInfo("ThreadHandoff.placement result", {
              threadId: input.threadId,
              target: input.environmentId,
              state: result?.state,
              targetThreadId: result?.state === "departed" ? result.threadId : undefined,
            }),
          ),
          Effect.ignoreCause({ log: true }),
          Effect.ensuring(
            Effect.andThen(
              releaseReservation(input.environmentId),
              Option.isSome(scheduler) ? scheduler.value.invalidateCache : Effect.void,
            ),
          ),
          Effect.forkIn(handoffs),
        );
        return moving;
      }
      if (busy) {
        // The agent that asked is still in its turn; anything else the user stops first.
        // An auto-accepted proposal is that agent, card or no card.
        if (request === undefined && !agentInitiated) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "The thread is running a turn. Stop it, then move it.",
          });
        }
        const pending: OrchestrationV2ThreadHandoff = {
          state: "pending",
          ...base,
          acceptedAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* setHandoff(input.threadId, current, pending, "pending", undefined, request?.id);
        recovering.set(input.threadId, { handoffId: pending.handoffId });
        // The turn may have ended while the other machine was asked about its projects.
        yield* settle(input.threadId);
        const settled = yield* threads
          .getThreadRecords(input.threadId, [])
          .pipe(Effect.mapError(notFound));
        if (settled.thread.handoff === undefined) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "A message sent in the meantime keeps this thread here.",
          });
        }
        return settled.thread.handoff;
      }
      if (yield* subagentsStillWork(input.threadId)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: SUBAGENTS_STILL_WORK,
        });
      }
      const moving: OrchestrationV2ThreadHandoff = { state: "departing", ...base };
      yield* setHandoff(input.threadId, current, moving, "departing", undefined, request?.id);
      if (request === undefined) {
        yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
      }
      return (yield* depart(input.threadId)) ?? moving;
    }).pipe(Effect.forkIn(handoffs), Effect.flatMap(Fiber.join));
  });

  const start: ThreadHandoff["Service"]["start"] = (input) =>
    startMove(input, input.autoAccepted === true);

  const cancel: ThreadHandoff["Service"]["cancel"] = Effect.fn("ThreadHandoff.cancel")(
    function* (input) {
      if (input.turnItemId !== undefined) {
        const request = (yield* requestCards(input.threadId)).find(
          (card) => card.id === input.turnItemId,
        );
        if (request?.handoffStatus !== "pending") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This request to move the thread was already answered.",
          });
        }
        return yield* recordRequest(request, "declined");
      }
      const { thread } = yield* threads
        .getThreadRecords(input.threadId, [])
        .pipe(Effect.mapError(notFound));
      const handoff = thread.handoff;
      if (
        (handoff?.state !== "pending" && handoff?.state !== "failed") ||
        (input.handoffId !== undefined && handoff.handoffId !== input.handoffId)
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      yield* setHandoff(
        input.threadId,
        handoff.state,
        null,
        handoff.state === "failed" ? "dismiss" : "cancel",
        handoff.handoffId,
      );
    },
  );

  const adopt: ThreadHandoff["Service"]["adopt"] = Effect.fn("ThreadHandoff.adopt")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      if (!isMovedThreadId(thread.id) || thread.linkOrigin === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread was not moved here from a linked environment.",
        });
      }
      yield* threads
        .dispatch({
          type: "thread.link-origin.adopt",
          commandId: CommandId.make(`command:handoff:${threadId}:adopt`),
          threadId,
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError(
            (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
          ),
        );
    },
  );

  /** A pending move whose turn ended departs; one a restart cut short is settled. */
  const settle = Effect.fn("ThreadHandoff.settle")(
    function* (threadId: ThreadId) {
      // Every ended turn settles its thread; read history only when a move is pending.
      const shell = yield* threads.getThreadRecords(threadId, []);
      if (shell.thread.handoff === undefined) {
        recovering.delete(threadId);
        return;
      }
      if (shell.thread.handoff.state === "pending") {
        const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const handoff = records.thread.handoff;
        if (handoff?.state !== "pending") return;
        const live = records.runs.some(
          (run) =>
            run.status === "running" ||
            run.status === "starting" ||
            run.status === "waiting" ||
            run.status === "preparing",
        );
        // The turn-end event can settle this thread before its run leaves the
        // live states in the projection; the tick retries registered moves, so
        // a pending move must register here or it waits for a turn that may
        // never come.
        if (live) {
          recovering.set(threadId, { handoffId: handoff.handoffId });
          return;
        }
        // Someone wrote after the user accepted, steered into the turn or queued
        // after it: new instructions win. That is the user, or an agent the
        // user works through, such as an orchestrator.
        const asked =
          (handoff.acceptedAt === undefined
            ? undefined
            : Option.getOrUndefined(DateTime.make(handoff.acceptedAt))) ??
          records.runs.at(-1)?.requestedAt;
        const writtenSince = records.messages.some(
          (message) =>
            asked !== undefined &&
            DateTime.isGreaterThan(message.createdAt, asked) &&
            // An auto-accepted move was never the user's tap to undo: coordination an
            // agent sends this thread while the asking turn runs is part of the asking,
            // not new instructions. A message the user themself wrote still keeps it here.
            (handoff.autoAccepted !== true || message.createdBy === "user"),
        );
        if (writtenSince || records.runs.some((run) => run.status === "queued")) {
          yield* setHandoff(threadId, "pending", null, "cancel-by-user", handoff.handoffId);
          if (recovering.get(threadId)?.handoffId === handoff.handoffId)
            recovering.delete(threadId);
          return;
        }
        if (yield* subagentsStillWork(threadId)) {
          const {
            acceptedAt: _a,
            autoAccepted: _aa,
            projectId: _p,
            continuationPrompt: _c,
            ...failed
          } = handoff;
          yield* failMove(
            threadId,
            "pending",
            {
              ...failed,
              state: "failed",
              lastError: SUBAGENTS_STILL_WORK,
            },
            handoff.autoAccepted === true,
          );
          if (recovering.get(threadId)?.handoffId === handoff.handoffId)
            recovering.delete(threadId);
          return;
        }
        const { acceptedAt: _accepted, ...moving } = handoff;
        yield* setHandoff(threadId, "pending", { ...moving, state: "departing" }, "departing");
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        yield* depart(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const hostResourcesOption = yield* Effect.serviceOption(HostResources.HostResources);
  const placement = yield* Effect.serviceOption(RunPlacement.RunPlacement);

  const placeRun: RunPlacement.PlaceRun = Effect.fn("ThreadHandoff.placeRun")(
    function* (threadId, runId, message, origin, _retry) {
      const stay = (reason: string, refused?: Record<string, string>, affinity?: string) =>
        Effect.logInfo("ThreadHandoff.placement local", {
          threadId,
          runId,
          origin,
          reason,
          refused,
          ...(affinity === undefined ? {} : { affinity }),
        }).pipe(Effect.as(false));
      if (Option.isNone(serverSettings) || Option.isNone(scheduler))
        return yield* stay("scheduler_unavailable");
      const thread = yield* projections.getThread(threadId);
      if (thread.handoff?.state === "departing" || thread.handoff?.state === "departed")
        return true;
      const settings = yield* serverSettings.value.getSettings;
      if (!settings.handoffAutoAccept) return yield* stay("auto_accept_disabled");
      if (
        thread.handoff !== undefined &&
        !(
          thread.handoff.state === "failed" &&
          thread.handoff.placementRunId &&
          thread.handoff.placementRunId !== runId
        )
      )
        return yield* stay("existing_handoff");
      if (settings.balanceNeverMoveThreadIds.includes(threadId)) return yield* stay("never_move");
      if (thread.pinnedAt != null) return yield* stay("pinned");
      if (thread.settledOverride === "active") return yield* stay("active_override");
      const firstRun = yield* projections.getRun(threadId, runId);
      const delegated = thread.lineage.parentThreadId != null || thread.delegatedFrom != null;
      const firstTurnUnbound =
        (delegated || firstRun?.delegatedTaskId != null) &&
        (yield* RunPlacement.isFirstTurnUnbound(projections, threadId, firstRun));
      if (thread.archivedAt !== null || thread.snoozedUntil != null)
        return yield* stay("bound_thread", undefined, "inactive_thread");
      if (thread.workflowRun != null || thread.lineage.workflowStep)
        return yield* stay("bound_thread", undefined, "workflow");
      if (thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin))
        return yield* stay("bound_thread", undefined, "peer_access_fence");
      if (!firstTurnUnbound && delegated)
        return yield* stay("bound_thread", undefined, "parent_thread");
      const now = yield* Clock.currentTimeMillis;
      if (isMovedThreadId(threadId) && now - DateTime.toEpochMillis(thread.createdAt) < 30 * 60_000)
        return yield* stay("handoff_cooldown");
      if (message.role !== "user" || !message.text.trim()) return yield* stay("missing_prompt");
      if (message.text.length > 120_000) return yield* stay("prompt_limit");
      if (message.attachments.length) return yield* stay("prompt_attachment");
      if (message.context) return yield* stay("prompt_context");
      if (message.delegatedCompletion) return yield* stay("delegated_completion");
      if (message.idleCompaction) return yield* stay("idle_compaction");
      if (message.workflowScript) return yield* stay("workflow_script");
      if (message.scheduledTaskId) return yield* stay("scheduled_task");
      if (isBufferedProviderNotification(message)) return yield* stay("provider_buffer");
      const run = firstRun;
      if (run?.restartContinuationOfRunId) return yield* stay("restart_continuation");
      if (message.notification && !completedCommandSummary(message))
        return yield* stay(`notification_${message.notification.source.kind}`);
      if (
        run?.status !== "starting" ||
        run.startedAt !== null ||
        run.userMessageId !== message.id ||
        run.providerInstanceId !== thread.modelSelection.instanceId ||
        run.manualContinuationOfRunId ||
        run.usageLimitContinuationOfRunId ||
        (run.delegatedTaskId && !firstTurnUnbound) ||
        run.delegatedCompletion ||
        run.carriedNotificationMessageIds?.length ||
        run.outputSchema ||
        run.sourcePlanRef ||
        run.freshContext
      )
        return yield* stay("bound_run");
      if (run.contextHandoffId != null)
        return yield* stay("bound_run", undefined, "provider_context_handoff");
      const seatId = run.providerInstanceId;
      const seatGroup = ClusterPlacement.placementSeatGroup(
        settings.providerInstances[seatId]?.seatGroup,
        seatId,
      );
      if (seatGroup === undefined) return yield* stay("seat_group_unknown");
      const workload = {
        kind: "resumed_thread",
        currentHostId: hereId,
        weight: run.ordinal >= 3 ? "heavy" : "light",
        minMemGiB: 1.5,
        seatGroup,
        provider: seatId,
        seatId,
      } as const;
      const snapshots = yield* scheduler.value.clusterSnapshots(scopeFor(thread));
      const refused: Record<string, string> = {};
      const nodes = () =>
        snapshots
          .filter((node) => refused[node.environmentId] === undefined)
          .map((node) => {
            const reserved = reservations.get(node.environmentId) ?? 0;
            if (!reserved) return node;
            return {
              ...node,
              activeRuns: node.activeRuns + reserved,
              ...(node.availableTurnSlots === undefined
                ? {}
                : {
                    availableTurnSlots: Math.max(0, node.availableTurnSlots - reserved),
                  }),
            };
          });
      const choose = (at: number) =>
        ClusterPlacement.chooseHost(workload, nodes(), at, (id, reason) => {
          refused[id] = reason;
        });
      const first = choose(yield* Clock.currentTimeMillis);
      if (first.kind !== "place" || first.environmentId === hereId)
        return yield* stay(snapshots.length <= 1 ? "no_peer_snapshot" : first.reason, refused);
      const shell = yield* projections.getThreadShell(threadId);
      if (
        !shell ||
        shell.pendingRuntimeRequest ||
        shell.pendingBackgroundTasks?.length ||
        shell.runningSubagentCount ||
        shell.pendingGuestMessageCount ||
        shell.goal
      )
        return yield* stay("host_local_work");
      if ((yield* projections.getThreadJobHolds(threadId)).length)
        return yield* stay("host_local_work", undefined, "background_job");
      const project = yield* projects.getById(thread.projectId);
      if (Option.isNone(project) || project.value.trackedFolders?.length)
        return yield* stay("host_local_project");
      const cwd = thread.worktreePath ?? project.value.workspaceRoot;
      const scratch = yield* managedFolders.isScratchProject(thread.projectId);
      const history = yield* readHistory(threadId, true);
      const data = placementHistory(
        history.messages,
        scratch ? undefined : cwd,
        runId,
        message.text,
      );
      if (typeof data === "string") return yield* stay(data);
      if (!scratch) {
        const blocker = yield* git.placementBlocker(cwd);
        if (blocker) return yield* stay(blocker);
      }
      while (true) {
        const decision = choose(yield* Clock.currentTimeMillis);
        if (decision.kind !== "place" || decision.environmentId === hereId)
          return yield* stay(decision.reason, refused);
        const target = decision.environmentId;
        const guarded = snapshots.find((node) => node.environmentId === target)?.placementReceipts;
        const revision = guarded
          ? yield* placementRevision(thread, runId, history.messages)
          : undefined;
        reservations.set(target, (reservations.get(target) ?? 0) + 1);
        const result = yield* startMove(
          {
            threadId,
            environmentId: target,
            placementRunId: runId,
            ...(revision ? { placementRevision: revision } : {}),
            continuationPrompt: message.text,
          },
          true,
        ).pipe(
          Effect.onError(() => releaseReservation(target)),
          Effect.result,
        );
        if (result._tag === "Failure") {
          refused[target] = result.failure.message;
          if (
            result.failure.reason === "project_required" ||
            result.failure.message === "read_only_link"
          )
            continue;
          return yield* stay(result.failure.reason, refused);
        }
        yield* Effect.logInfo("ThreadHandoff.placement reserved", {
          threadId,
          origin,
          localLoad: snapshots.find((node) => node.environmentId === hereId)?.loadAverage,
          targetLoad: snapshots.find((node) => node.environmentId === target)?.loadAverage,
          runId,
          target,
          reason: decision.reason,
          refused,
        });
        return true;
      }
    },
    (effect, threadId, runId, _message, origin) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning("ThreadHandoff.placement unavailable", {
            threadId,
            runId,
            origin,
            reason: error._tag,
            ...(error._tag === "HandoffGitStepError" ? { step: error.step } : {}),
          }).pipe(Effect.as(false)),
        ),
      ),
  );
  if (Option.isSome(placement) && Option.isSome(scheduler))
    yield* Deferred.succeed(placement.value, placeRun);

  // Only ready queues need a nudge. Promotion uses the same outbox as an immediate
  // turn and rechecks holds and active work under the thread command lock.
  let balancing = false;

  /**
   * A ready human head must not wait out an automatic turn-end check: the
   * check is advisory (it re-pushes after the human turn), so it yields via
   * the durable interrupt path. Human-started runs and required wakes
   * (delegated completions, not turn-end-check pushes) never yield.
   */
  const HUMAN_PRIORITY_RUN_STATUSES = [
    ...ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
    "queued",
  ] as const;

  const preemptAutomaticCheckForHumanHead = Effect.fn("ThreadHandoff.humanPriority")(function* (
    threadId: ThreadId,
  ) {
    // Query only active/queued runs through the status index; reading all messages on every
    // active thread saturates the SQLite reader pool and triggers MIN(ordinal) turn-item scans.
    const records = yield* threads
      .getThreadRecords(threadId, ["runs"], { runStatuses: HUMAN_PRIORITY_RUN_STATUSES })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return;
    const active = records.runs.find(
      (run) =>
        run.userMessageId?.startsWith("message:turn-end-check:") === true &&
        ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
    );
    if (active === undefined) return;
    const head = records.runs
      .filter((run) => run.status === "queued" && run.queueHoldReason === undefined)
      .sort((a, b) => a.ordinal - b.ordinal)[0];
    if (head?.userMessageId === undefined) return;
    const headMessage = yield* threads
      .getThreadRecords(threadId, ["messages"], { messageIds: [head.userMessageId] })
      .pipe(Effect.orElseSucceed(() => null));
    if (
      headMessage?.messages.find((message) => message.id === head.userMessageId)?.createdBy !==
      "user"
    ) {
      return;
    }
    yield* threads
      .dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`command:system:human-priority:${active.id}`),
        threadId,
        runId: active.id,
        reason: "Human turn waiting; automatic check yields.",
      })
      .pipe(Effect.ignoreCause({ log: true }));
  });

  const balance = Effect.fn("ThreadHandoff.balance")(function* () {
    // Promotion is not a handoff: queued runs must be nudged toward a start
    // whatever the auto-accept setting says, or they strand until an
    // unrelated settle event and newer messages overtake them.
    if (balancing) return;
    balancing = true;
    yield* Effect.all([
      projections.getRecoveryThreadIds("queued-runs"),
      // Runtime includes threads with an active run, which queued-runs
      // excludes; the human-priority check below classifies precisely.
      projections.getRecoveryThreadIds("runtime"),
    ]).pipe(
      Effect.map(([queued, runtime]) => [...new Set([...queued, ...runtime])]),
      Effect.flatMap((ids) =>
        Effect.forEach(
          ids,
          (id) =>
            preemptAutomaticCheckForHumanHead(id).pipe(
              Effect.andThen(threads.startQueuedRuns(id).pipe(Effect.ignoreCause({ log: true }))),
            ),
          // Stay below READER_POOL_SIZE (4) so background sweeps never starve interactive reads.
          { concurrency: 2, discard: true },
        ),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(
        Effect.sync(() => {
          balancing = false;
        }),
      ),
    );
  });

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        const snapshot = yield* projections.getPendingHandoffSnapshot().pipe(Effect.option);
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        yield* Effect.forEach(
          Option.getOrUndefined(snapshot)?.threadIds ?? [],
          (threadId) => settle(threadId).pipe(Effect.forkIn(handoffs)),
          { discard: true },
        );
        yield* Stream.tick("30 seconds").pipe(
          Stream.runForEach(() => balance()),
          Effect.forkIn(handoffs),
        );
        if (Option.isSome(hostResourcesOption)) {
          yield* hostResourcesOption.value.pressure.pipe(
            Stream.runForEach(() => balance().pipe(Effect.ignoreCause({ log: true }))),
            Effect.forkIn(handoffs),
          );
        }
        // Turns that ended from the snapshot on, during that sweep included, still settle,
        // and run completions also trigger event-driven rebalancing.
        const ended = Option.match(snapshot, {
          onNone: () => threads.streamReactorEvents("lifecycle"),
          onSome: ({ snapshotSequence }) =>
            threads.streamReactorEvents("lifecycle", snapshotSequence),
        });
        yield* ended.pipe(
          Stream.filter(
            (event) =>
              (event.type === "run.updated" &&
                ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                  event.payload.status,
                )) ||
              // The sweep above skips archived threads, so their moves resume once unarchived.
              event.type === "thread.unarchived",
          ),
          Stream.map((event) => ({
            threadId: event.threadId,
            runEnded: event.type === "run.updated",
          })),
          Stream.merge(
            Stream.tick("30 seconds").pipe(
              Stream.flatMap(() =>
                Stream.fromIterable([...recovering.keys()]).pipe(
                  Stream.map((threadId) => ({ threadId, runEnded: false })),
                ),
              ),
            ),
          ),
          // Each thread settles on its own fiber: one stalled move must not hold up the others.
          Stream.runForEach(({ threadId, runEnded }) =>
            settle(threadId).pipe(
              Effect.andThen(
                runEnded ? balance().pipe(Effect.ignoreCause({ log: true })) : Effect.void,
              ),
              Effect.forkIn(handoffs),
            ),
          ),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadHandoff.of({
    answerPull,
    options,
    propose,
    start,
    cancel,
    adopt,
    start_,
    settle,
    balance,
  });
});

export const layer = Layer.effect(ThreadHandoff, make);
