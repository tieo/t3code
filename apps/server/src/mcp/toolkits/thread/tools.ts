import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ScheduledTaskId,
  TrimmedNonEmptyString,
  RuntimeRequestId,
  IsoDateTime,
  ThreadId,
  NodeId,
  RunId,
  ThreadCompactWindowTokens,
  NonNegativeInt,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2UserInputQuestion,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DispatchCommandResult,
  ThreadAttentionVote,
  OrchestrationV2RunStatus,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  OrchestratorMcpQueueRecoveryReceipt,
  OrchestratorMcpQueueRecoveryRequest,
  ThreadTendingInput,
  ThreadTendingResult,
  clampedPositiveInt,
} from "@t3tools/contracts/orchestratorMcp";
import {
  RuntimeMode,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  OrchestrationSearchThreadsInput,
  OrchestrationThreadSearchMatch,
} from "@t3tools/contracts/threadSearch";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTending from "../../../orchestration-v2/ThreadTending.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  OrchestratorMcpQueueCancelAllResult,
  OrchestratorMcpQueueEntry,
  OrchestratorMcpQueueList,
} from "@t3tools/contracts/orchestratorMcp";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze, settle, archive, delete, or mark a thread unread. Omit `threadId` for this thread, `snoozedUntil` to never wake. Snoozing requires `snoozeReason` naming the external wait (a quota reset, a running job, a user decision) and `snoozedUntil` naming the checkpoint tied to that event's ETA; omit `snoozedUntil` only with a `signal:` reason, which wakes on the signal itself. A snooze without a reason or checkpoint is refused. This thread settles or archives at turn end; a failed turn or queued message cancels it. `delete` permanently removes the named thread and its history (archive only hides it); a thread cannot delete itself from inside it. `threadIds` (up to 100) applies the action to many threads in one call instead of `threadId`, answering per-thread results so one refusal does not stop the rest. Settling requires deployed evidence (merged pull request, work verified on the default branch, or a recorded deployed revision); `escalationRef` names the thread or board item that owns the remaining ship/deploy step, or whose reviewer checked the source evidence for this thread; it waives partial/branch-only refusals and unverified OPTIONAL details outside the requested scope, never an explicit not-done or unverified requested work. Snoozing a thread with an active agent run or a failed status is refused as agent-solvable work unless `escalationRef` names its owner.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    threadIds: Schema.optional(Schema.Array(ThreadId).check(Schema.isMaxLength(100))),
    action: Schema.Literals([
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "settle",
      "unsettle",
      "archive",
      "unarchive",
      "delete",
      "mark_unread",
    ]),
    snoozedUntil: Schema.optional(IsoDateTime),
    snoozeReason: Schema.optional(Schema.String),
    escalationRef: Schema.optional(Schema.String),
  }),
  success: Schema.Union([
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
    Schema.Struct({ archivesWhenTurnEnds: Schema.Literal(true) }),
    Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          threadId: ThreadId,
          ok: Schema.Boolean,
          sequence: Schema.optional(NonNegativeInt),
          error: Schema.optional(Schema.String),
        }),
      ),
    }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const ThreadTendTool = Tool.make("t3_thread_tend", {
  description:
    "Apply guarded thread automation. Observe returns the exact thread generation, run, and snooze identity. Copy the observation into expected for unsnooze, resume, or settle. Resume also needs the terminal jobId and endedAt from t3_job_list. Settle requires the existing settlement evidence gate.",
  parameters: ThreadTendingInput,
  success: ThreadTendingResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadTending.ThreadTending,
  ],
})
  .annotate(Tool.Title, "Apply guarded thread automation")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
// Its own tool, so a machine with Labs → Thread groups off advertises nothing about groups.
const ThreadGroupTool = Tool.make("t3_thread_group", {
  ...commandTool,
  description:
    'Put a thread in a group, or take it out. Omit `threadId` for this thread. `group` needs `group` {id, name, icon?}: threads that share an id form one group across projects and machines. Reuse a group by passing its id, name and icon exactly as `t3_thread_list` shows them, or use a new UUID and a short topic name. For a new group, set `icon` {kind: "lucide", name, color}: the Lucide name that best fits the work (any name on lucide.dev, such as credit-card, flask-conical or rocket) and a color other groups do not use. Changing a group\'s name or icon updates one thread: apply it to every member. To organize loose threads, list with `allProjects` and group only threads that have no group. A thread in another group needs `ungroup` first.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals(["group", "ungroup"]),
    group: Schema.optional(ThreadGroup),
  }),
})
  .annotate(Tool.Title, "Group a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileThreadGroupsOff);

const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Manage a thread's queued messages. Omit `threadId` for this thread. list: send order, each entry with its `position` (1 = next to run), paged by `cursor` and `limit`. `maxBytes` (default 20000, max 200000) bounds the whole list/read result; a cut page says how to continue (`nextCursor`, or `nextTextOffset` with `textOffset`). read: up to 16,000 chars of one. edit: replace its `text`; attachments stay. cancel. cancel_all: cancel every queued message (for a runaway held backlog); needs no `queuedRunId`. reorder: before `beforeRunId` (null: end). promote_to_steer: steer active `targetRunId` with it now. stop_retrying: after a provider failure, keep the queue held, no auto-retry; needs no `queuedRunId`. resume: release a queue held after a provider failure and start its stored turns in order, without duplicating them; needs no `queuedRunId`. Writes fail after it leaves the queue.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "cancel_all",
      "reorder",
      "promote_to_steer",
      "stop_retrying",
      "resume",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)).annotateKey({ advertiseNull: true }),
    targetRunId: Schema.optional(RunId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
    maxBytes: Schema.optional(clampedPositiveInt(200_000)),
    textOffset: Schema.optional(NonNegativeInt),
  }),
  success: Schema.Union([
    OrchestratorMcpQueueList,
    OrchestratorMcpQueueEntry,
    OrchestratorMcpQueueCancelAllResult,
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ delivery: Schema.Literal("steered") }),
  ]),
}).annotate(Tool.Destructive, true);

const PendingRequestTool = Tool.make("t3_pending_request", {
  ...commandTool,
  description:
    "Pending user questions in a thread. Omit `threadId` for this thread. list: their ids; approvals are not listed. read: one by `requestId`. respond: answer provider questions with `answers`. Only the user can answer ask_decision or approve permissions.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  success: Schema.Union([
    Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) }),
    Schema.Struct({
      requestId: RuntimeRequestId,
      questions: Schema.Array(OrchestrationV2UserInputQuestion),
    }),
    Schema.Struct({
      ...OrchestrationV2DispatchCommandResult.fields,
      /** For a linked caller: the run the answer started or queued, unless a running turn took it. */
      started: Schema.optional(
        Schema.Struct({
          runId: RunId,
          status: OrchestrationV2RunStatus,
          message: Schema.String,
        }),
      ),
      /** The follow-up task recorded here for that run. */
      taskId: Schema.optional(NodeId),
    }),
  ]),
  dependencies: [...commandTool.dependencies, RemoteDelegation.RemoteDelegation],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  compactWindowTokens: Schema.optional(Schema.NullOr(ThreadCompactWindowTokens)),
  /** Whether the thread's provider applies the window; null when the provider is unknown. */
  compactWindowSupported: Schema.optional(Schema.NullOr(Schema.Boolean)),
  pendingModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const threadConfigureWriteResult = Schema.Struct({
  sequence: NonNegativeInt,
  status: Schema.Literals(["applied", "pending"]),
  modelSelection: ModelSelection,
  compactWindowTokens: Schema.optional(Schema.NullOr(ThreadCompactWindowTokens)),
  compactWindowSupported: Schema.optional(Schema.NullOr(Schema.Boolean)),
  pendingModelSelection: Schema.NullOr(ModelSelection),
  message: Schema.String,
});
// A distinct operation makes an older server refuse a guarded move instead of ignoring its guard.
const ThreadMoveSeatTool = Tool.make("t3_thread_move_seat", {
  ...commandTool,
  description:
    "Move an idle thread from its observed seat, or start its exact quota-held queue head on a configured target under external recovery.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: ThreadId,
    fromInstanceId: Schema.optionalKey(ProviderInstanceId),
    modelSelection: OrchestratorMcpModelSelection,
    queueRecovery: Schema.optionalKey(OrchestratorMcpQueueRecoveryRequest),
  }),
  success: Schema.Struct({
    sequence: NonNegativeInt,
    recovery: Schema.optionalKey(OrchestratorMcpQueueRecoveryReceipt),
  }),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const ThreadConfigureTool = Tool.make("t3_thread_configure", {
  ...commandTool,
  description:
    "Read a thread's provider, model, pending selection, and modes, or set its `modelSelection`, or `compactWindowTokens` (context size it compacts at; null: provider default). Omit `threadId` for this thread. If busy, the change stays pending until free before the next turn. Permission modes stay. Values from `orchestrator_capabilities`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    compactWindowTokens: Schema.optional(Schema.NullOr(ThreadCompactWindowTokens)),
  }),
  success: Schema.Union([
    threadConfiguration,
    threadConfigureWriteResult,
    OrchestrationV2DispatchCommandResult,
  ]),
  dependencies: [
    ...commandTool.dependencies,
    ProviderRegistry.ProviderRegistry,
    ServerSettings.ServerSettingsService,
  ],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
  ...commandTool,
  description:
    "Move context between threads. Omit `threadId` for this thread. fork: copy it from `sourcePoint` (default latest stable run) into a new thread with the same setup; no turn runs yet. merge_back: merge it from `sourcePoint` into a related `targetThreadId` in the same project. status: its context transfers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "merge_back", "status"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    targetThreadId: Schema.optional(ThreadId),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
}).annotate(Tool.Destructive, true);

const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...commandTool,
  description:
    "Search active non-subagent threads by title, branch, PR, project, then messages. `projectId`: one project, else yours, else all outside a thread. Not exhaustive.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    matches: Schema.Array(
      Schema.Struct({
        threadId: OrchestrationThreadSearchMatch.fields.threadId,
        projectId: OrchestrationThreadSearchMatch.fields.projectId,
        title: Schema.String,
        link: Schema.optional(Schema.String),
        source: Schema.Literals(["title", "user", "assistant"]),
        snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
        messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
      }),
    ),
  }),
  dependencies: [...commandTool.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ScheduledTaskRunTool = Tool.make("run_scheduled_task_now", {
  ...commandTool,
  description:
    "Run one scheduled task now. Needs a full-access or default caller. Returns its thread, or null if not started. Success means started, not finished.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    taskId: ScheduledTaskId,
  }),
  success: Schema.Struct({
    taskId: ScheduledTaskId,
    threadId: ScheduledTask.fields.threadId,
    link: Schema.optional(Schema.String),
    lastRunStatus: ScheduledTask.fields.lastRunStatus,
    lastRunQueued: ScheduledTask.fields.lastRunQueued,
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadAttentionTool = Tool.make("t3_thread_attention", {
  ...commandTool,
  description:
    "Declare what this thread now leaves for the human. Prefer the end-of-reply `::t3-attention{...}` marker, which records the same declaration with no extra call; use this tool only when the turn has no reply text. input: the human must answer or act (requires standalone `summary` of the exact question or action; prefer `ask_decision` for decisions). result: a new answer, change, or deliverable for the human to read or inspect (requires standalone `summary` of what changed or is ready). nothing: routine traffic, agent relays, waits on other sessions, or work with nothing for the human now (clears any earlier non-card input/result). A declaration never answers an open request.",
  parameters: Schema.Struct({
    vote: ThreadAttentionVote,
    summary: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({ runId: RunId }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SubmitOutputTool = Tool.make("t3_submit_output", {
  ...commandTool,
  description:
    "Return this turn's result as data, when the message asked for one. `json`: JSON text matching the schema it gave. A rejection says what did not fit; fix it and call again.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200000)) }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadMoveSeatTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  ThreadTendTool,
  ThreadGroupTool,
  PendingRequestTool,
  QueueTool,
  ThreadAttentionTool,
  SubmitOutputTool,
);
