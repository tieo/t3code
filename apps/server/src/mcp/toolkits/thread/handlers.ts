import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import {
  CommandId,
  MessageId,
  type RuntimeRequestId,
  type RunId,
  ThreadId,
  driverSupportsCompactWindow,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2Command,
  ThreadAttentionVote,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import { configureSeatRefusal } from "@t3tools/shared/modelChain";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertLiveCaller,
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { isSnoozeSignal, jobWakesThread } from "../../../orchestration-v2/ThreadSnooze.ts";
import * as ThreadTending from "../../../orchestration-v2/ThreadTending.ts";
import { ThreadToolkit } from "./tools.ts";

/** Whether the instance's driver applies a thread's compaction window; null for an unknown instance. */
const compactWindowSupported = Effect.fn("mcp.compactWindowSupported")(function* (
  instanceId: string,
) {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
  return driver === undefined ? null : driverSupportsCompactWindow(driver);
});
const ATTENTION_SUMMARY_MAX_CHARS = 400;

export function validateAttentionDeclaration(input: {
  readonly vote: typeof ThreadAttentionVote.Type;
  readonly summary?: string | undefined;
  readonly hasPendingUserInputCard: boolean;
}):
  | { readonly ok: true; readonly summary?: string }
  | { readonly ok: false; readonly message: string } {
  if (input.vote === "nothing") return { ok: true };
  const normalized = input.summary?.replace(/\s+/gu, " ").trim() ?? "";
  if (normalized.length > ATTENTION_SUMMARY_MAX_CHARS) {
    return {
      ok: false,
      message: `\`summary\` must be ${ATTENTION_SUMMARY_MAX_CHARS} characters or fewer (1-2 plain standalone sentences).`,
    };
  }
  if (input.vote === "input") {
    if (!normalized && !input.hasPendingUserInputCard) {
      return {
        ok: false,
        message:
          "vote 'input' requires a plain standalone `summary` stating the exact question or action needed from the user (prefer `ask_decision` for decisions). If waiting on another session or reporting status, vote 'nothing'.",
      };
    }
    return normalized ? { ok: true, summary: normalized } : { ok: true };
  }
  if (!normalized) {
    return {
      ok: false,
      message:
        "vote 'result' requires a plain standalone `summary` stating what new answer, change, or deliverable is ready for the user to inspect. If this turn only answered an agent, relayed status, or waits on another session, vote 'nothing'.",
    };
  }
  return { ok: true, summary: normalized };
}

function cutQueuedText(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
// List pages averaged ~36k against a 20-item page of 1,000-char texts, so the whole result —
// not just the item count — is bounded, at the same 20k default line as `t3_thread_read`.
const DEFAULT_QUEUE_MAX_BYTES = 20_000;
const QUEUE_PAGE_NOTE =
  "This page reached the `maxBytes` bound, so some queued messages were left out. Continue with `cursor=nextCursor`, or raise `maxBytes`.";

export function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
  position: number,
  textOffset = 0,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const remaining = Array.from(message.text).slice(textOffset).join("");
  const cut = cutQueuedText(remaining, limit);
  return {
    queuedRunId: run.id,
    position,
    messageId: message.id,
    ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    queuedAt: DateTime.formatIso(run.requestedAt),
    ...(run.queueHeld === undefined ? {} : { queueHeld: run.queueHeld }),
    ...(run.queueHoldReason === undefined ? {} : { queueHoldReason: run.queueHoldReason }),
    source: message.creationSource,
    createdBy: message.createdBy,
    ...cut,
    ...(cut.truncated ? { nextTextOffset: textOffset + Array.from(cut.text).length } : {}),
  };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value;
  }
  const stripped = key.slice(1, -1);
  return questionIds.has(stripped) ? stripped : undefined;
}

/**
 * Some MCP tool-call harnesses (such as Antigravity/Gemini) wrap non-identifier object keys
 * like `"0"` or full-sentence question IDs in literal double quotes (`"\"0\""`).
 * When a key does not match a pending question ID directly, unwrap one pair of quotes if doing so
 * unambiguously matches a question ID not already answered directly.
 */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"], {
    turnItemRequestIds: [input.requestId],
  });
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const checkModelPick = Effect.fn("thread.checkModelPick")(function* (
  current: ModelSelection,
  modelSelection: ModelSelection,
) {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  yield* refuseAgentModePick({
    callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
    picked: modelSelection.options,
    descriptors: providerOptionDescriptors(
      providers.find((provider) => provider.instanceId === modelSelection.instanceId),
    ),
    held: current.instanceId === modelSelection.instanceId ? current.options : undefined,
  });
});

const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

// The tool is hidden while the setting is off. A call that still arrives is refused here too.
const threadGroupsOn = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.threadGroups === true
      ? Effect.void
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Thread groups is off on this machine. The user can turn it on in its Settings → Labs.",
          }),
        ),
  ),
);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus:
          task.lastRunStatus === "succeeded" && (task.lastRunQueued || task.lastRunInProgress)
            ? "running"
            : task.lastRunStatus,
        ...(task.lastRunQueued ? { lastRunQueued: true } : {}),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_move_seat: writesThread((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (
        scope.thread !== undefined ||
        scope.client === undefined ||
        scope.client.linked === true
      ) {
        return yield* unavailable();
      }
      const {
        threads,
        projection: { thread },
      } = yield* readThread(input.threadId);
      if (input.queueRecovery !== undefined) {
        if (input.fromInstanceId !== undefined) return yield* unavailable();
        const { runId, expectedModelSelection, clientRequestId } = input.queueRecovery;
        yield* checkModelPick(expectedModelSelection, input.modelSelection);
        const result = yield* threads
          .dispatch({
            type: "queued-run.recover-external",
            threadId: thread.id,
            runId,
            commandId: CommandId.make(
              `command:external-queue-recovery:${thread.id.length}:${thread.id}:${clientRequestId}`,
            ),
            expectedModelSelection,
            modelSelection: input.modelSelection,
          })
          .pipe(Effect.mapError(dispatchFailure));
        const started = result.storedEvents.find(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === runId &&
            event.payload.status === "starting" &&
            modelSelectionsEqual(event.payload.modelSelection, input.modelSelection),
        )?.event;
        if (started?.type !== "run.updated") {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queue start receipt is missing.",
          });
        }
        return {
          sequence: result.sequence,
          recovery: {
            runId,
            messageId: started.payload.userMessageId,
            modelSelection: started.payload.modelSelection,
            replayed: result.replayed === true,
          },
        };
      }
      if (
        thread.modelSelection.instanceId !== input.fromInstanceId ||
        input.modelSelection.instanceId === input.fromInstanceId ||
        thread.pendingModelSelection != null
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The seat move no longer applies.",
        });
      }
      yield* checkModelPick(thread.modelSelection, input.modelSelection);
      const result = yield* threads
        .dispatch({
          type: "provider.switch",
          threadId: thread.id,
          commandId: yield* newCommandId(),
          modelSelection: input.modelSelection,
          expectedModelSelection: thread.modelSelection,
          externalRecovery: true,
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined && input.compactWindowTokens === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          threadId: thread.id,
          compactWindowTokens: thread.compactWindowTokens ?? null,
          compactWindowSupported: yield* compactWindowSupported(thread.modelSelection.instanceId),
          modelSelection: thread.modelSelection,
          pendingModelSelection: thread.pendingModelSelection ?? null,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const { modelSelection, compactWindowTokens } = input;
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        const targetInstanceId = modelSelection?.instanceId ?? thread.modelSelection.instanceId;
        if (
          typeof compactWindowTokens === "number" &&
          (yield* compactWindowSupported(targetInstanceId)) === false
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${targetInstanceId} has no compaction window T3 can set; it compacts at its own point.`,
          });
        }
        const updateWindow = Effect.fnUntraced(function* () {
          return yield* threads
            .dispatch({
              type: "thread.metadata.update",
              threadId: thread.id,
              commandId: yield* newCommandId(),
              compactWindowTokens,
            })
            .pipe(Effect.mapError(dispatchFailure));
        });
        if (modelSelection === undefined) {
          const result = yield* updateWindow();
          return {
            sequence: result.sequence,
            status: "applied" as const,
            modelSelection: thread.modelSelection,
            pendingModelSelection: thread.pendingModelSelection ?? null,
            compactWindowTokens: compactWindowTokens ?? null,
            compactWindowSupported: yield* compactWindowSupported(thread.modelSelection.instanceId),
            message: "Compaction window saved.",
          };
        }
        const registry = yield* ProviderRegistry.ProviderRegistry;
        yield* OrchestrationMcp.refuseSignedOut(registry, modelSelection.instanceId);
        const providers = yield* registry.getProviders;
        // An explicit configure must not move a thread across seat groups or onto a
        // model its seat does not offer; the chain walks refuse the same crossings.
        const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
          Effect.orElseSucceed(() => null),
        );
        if (settings !== null) {
          const refusal = configureSeatRefusal({
            fromInstanceId: thread.modelSelection.instanceId,
            toInstanceId: modelSelection.instanceId,
            toModel: modelSelection.model,
            seatGroupOf: (instanceId) =>
              settings.providerInstances[instanceId as keyof typeof settings.providerInstances]
                ?.seatGroup,
            targetModels: providers.find(
              (provider) => provider.instanceId === modelSelection.instanceId,
            )?.models,
          });
          if (refusal !== null) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: refusal,
            });
          }
        }
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        const result = yield* threads
          .dispatch({ type, threadId: thread.id, commandId: yield* newCommandId(), modelSelection })
          .pipe(Effect.mapError(dispatchFailure));
        const windowResult = compactWindowTokens === undefined ? undefined : yield* updateWindow();
        const updatedEvent = (result.storedEvents ?? []).findLast(
          (stored) =>
            stored.event.type === "thread.model-selection-updated" ||
            stored.event.type === "thread.provider-switched",
        )?.event;
        const updatedThread =
          updatedEvent?.type === "thread.model-selection-updated" ||
          updatedEvent?.type === "thread.provider-switched"
            ? updatedEvent.payload
            : undefined;
        const pendingModelSelection = updatedThread?.pendingModelSelection ?? null;
        const activeModelSelection = updatedThread?.modelSelection ?? modelSelection;
        const pending = pendingModelSelection !== null;
        const clearedPending =
          !pending &&
          thread.pendingModelSelection != null &&
          modelSelectionsEqual(thread.modelSelection, activeModelSelection);
        return {
          sequence: windowResult?.sequence ?? result.sequence,
          compactWindowTokens:
            compactWindowTokens === undefined
              ? (thread.compactWindowTokens ?? null)
              : compactWindowTokens,
          compactWindowSupported: yield* compactWindowSupported(activeModelSelection.instanceId),
          status: pending ? ("pending" as const) : ("applied" as const),
          modelSelection: activeModelSelection,
          pendingModelSelection,
          message: pending
            ? "Model selection is pending while the thread is busy and will apply before the next turn."
            : clearedPending
              ? "Pending model selection cleared; keeping current selection."
              : "Model selection applied.",
        };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.afterForwarding(
    McpToolAccess.either(
      (input) => input.action !== "respond",
      McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          if (input.action === "list") {
            const { projection } = yield* readThread(input.threadId, ["runtimeRequests"], {
              runtimeRequestStatuses: ["pending"],
            });
            return {
              requestIds: projection.runtimeRequests
                .filter((request) => request.kind === "user_input" && request.status === "pending")
                .map((request) => request.id),
            };
          }
          const requestId = yield* required(input.requestId, "requestId");
          const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
          return { requestId, questions: item.questions };
        }),
      ),
      writesThread((input) =>
        Effect.gen(function* () {
          const requestId = yield* required(input.requestId, "requestId");
          const answers = yield* required(input.answers, "answers");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const answeredBy = McpInvocationContext.callerThread(scope);
          const { threads, projection, item } = yield* readQuestion({
            threadId: input.threadId,
            requestId,
          });
          const questionIds = new Set(item.questions.map((question) => question.id));
          const { sequence, storedEvents } = yield* threads
            .dispatch({
              type: "runtime-request.respond",
              threadId: projection.thread.id,
              commandId: yield* newCommandId(),
              requestId,
              answers: normalizeAnswerKeys(answers, questionIds),
              createdBy: "agent",
              creationSource: "mcp",
              ...(answeredBy === undefined ? {} : { answeredBy }),
            })
            .pipe(Effect.mapError(dispatchFailure));
          if (scope.client?.linked !== true) return { sequence };
          const events = storedEvents.map(({ event }) => event);
          const run = events.find((event) => event.type === "run.created")?.payload;
          const message = events
            .filter((event) => event.type === "message.updated")
            .find(({ payload }) => payload.id === run?.userMessageId)?.payload;
          if (run === undefined || message === undefined) return { sequence };
          return {
            sequence,
            started: { runId: run.id, status: run.status, message: message.text },
          };
        }),
      ),
    ),
    // The answer started its run on the other machine. Only this side can record it as a task.
    ({ threadId, requestId }, environmentId, answered) =>
      Effect.gen(function* () {
        if (
          !("started" in answered) ||
          answered.started === undefined ||
          threadId === undefined ||
          requestId === undefined
        )
          return answered;
        const { runId, status, message } = answered.started;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        const { taskId } = yield* remote.followUp(
          scope,
          environmentId,
          { message, answeredRequestId: requestId },
          {
            threadId,
            messageId: MessageId.make(`async-answer:${requestId}`),
            runId,
            status,
            delivery: status === "queued" ? "queued" : "started",
          },
        );
        return { sequence: answered.sequence, ...(taskId === undefined ? {} : { taskId }) };
      }),
  ),
  t3_thread_attention: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const context = yield* readCaller();
      yield* assertLiveCaller(context);
      const { caller, threads } = context;
      if (!caller?.activeRunId) return yield* unavailable();
      const runId = caller.activeRunId;
      const validated = validateAttentionDeclaration({
        vote: input.vote,
        summary: input.summary,
        hasPendingUserInputCard: caller.pendingRuntimeRequest?.kind === "user_input",
      });
      if (!validated.ok) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: validated.message,
        });
      }
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          threadId: caller.id,
          commandId: yield* newCommandId(),
          attentionDeclaration: {
            runId,
            vote: input.vote,
            ...(validated.summary === undefined ? {} : { summary: validated.summary }),
          },
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { runId };
    }),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        const maxBytes = Math.min(input.maxBytes ?? DEFAULT_QUEUE_MAX_BYTES, 200_000);
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const sliced = runs.slice(cursor, cursor + (input.limit ?? 20));
          // Reserve the whole envelope, note included, so a cut page still fits the bound.
          let bytes = jsonBytes({ items: [], nextCursor: null, note: QUEUE_PAGE_NOTE });
          const items: Array<NonNullable<ReturnType<typeof queueEntry>>> = [];
          let consumed = 0;
          let cut = false;
          for (const [index, run] of sliced.entries()) {
            const entry = queueEntry(projection, run.id, 1000, cursor + index + 1);
            if (entry === undefined) {
              consumed++;
              continue;
            }
            const entryBytes = jsonBytes(entry) + 1;
            if (items.length > 0 && bytes + entryBytes > maxBytes) {
              cut = true;
              break;
            }
            items.push(entry);
            bytes += entryBytes;
            consumed++;
          }
          const nextCursor = cursor + consumed;
          return cut
            ? { items, nextCursor, note: QUEUE_PAGE_NOTE }
            : { items, nextCursor: nextCursor < runs.length ? nextCursor : null };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        const rank = queuedRunsInDeliveryOrder(projection).findIndex(
          (run) => run.id === queuedRunId,
        );
        const textOffset = input.textOffset ?? 0;
        let entry: ReturnType<typeof queueEntry> = queueEntry(
          projection,
          queuedRunId,
          16000,
          rank + 1,
          textOffset,
        );
        if (entry === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          });
        }
        // Bytes, not chars: 16,000 CJK chars are ~48kB. Halving keeps a single-entry page bounded
        // while `nextTextOffset` still walks the rest of the text without gaps.
        while (jsonBytes(entry) > maxBytes) {
          const characters = Array.from(entry.text);
          if (characters.length <= 1) break;
          const shown = Math.max(1, Math.floor(characters.length / 2));
          Object.assign(entry, {
            text: characters.slice(0, shown).join(""),
            truncated: true,
            nextTextOffset: textOffset + shown,
          });
        }
        return entry;
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        if (input.action === "stop_retrying") {
          const { threads, projection } = yield* readThread(input.threadId);
          const result = yield* threads
            .stopQueueRetry({ threadId: projection.thread.id, commandId: yield* newCommandId() })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence };
        }
        if (input.action === "cancel_all") {
          const { threads, projection: shell } = yield* readThread(input.threadId, ["runs"], {
            runStatuses: ["queued"],
          });
          const messages = yield* threads
            .getMessagesById(
              shell.thread.id,
              shell.runs.map((run) => run.userMessageId),
            )
            .pipe(Effect.mapError(unavailable));
          const queued = queuedRunsInDeliveryOrder({
            runs: shell.runs,
            messages: [...messages.values()],
          });
          let sequence = 0;
          for (const run of queued) {
            const result = yield* threads
              .dispatch({
                type: "queued-run.cancel",
                commandId: yield* newCommandId(),
                threadId: shell.thread.id,
                runId: run.id,
              })
              .pipe(Effect.mapError(dispatchFailure));
            sequence = result.sequence;
          }
          return { sequence, cancelled: queued.length };
        }
        if (input.action === "resume") {
          return yield* dispatch(input.threadId, (common) => ({
            ...common,
            type: "queue.resume",
          }));
        }
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads
              .dispatch({ ...command, keepContextLinks: true })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const { targetRunId } = input;
            if (targetRunId === undefined) {
              const { threads, projection } = yield* readThread(input.threadId);
              const steered = yield* threads
                .steerQueuedRun({
                  threadId: projection.thread.id,
                  commandId: yield* newCommandId(),
                  queuedRunId: runId,
                })
                .pipe(Effect.mapError(dispatchFailure));
              if (steered) return { delivery: "steered" as const };
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "The thread has no running turn that can take this message now, so it stays queued.",
              });
            }
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_tend: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const tending = yield* ThreadTending.ThreadTending;
        return yield* tending
          .run(input)
          .pipe(
            Effect.mapError((error) =>
              error._tag === "ThreadTendingError" || error._tag === "JobsError"
                ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
                : dispatchFailure(error),
            ),
          );
      }),
  ),
  t3_thread_organize: McpToolAccess.writesThreads(
    (input) => input.threadIds ?? [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const organizeOne = Effect.fn("mcp.threadOrganizeOne")(function* (
          targetId: ThreadId | undefined,
        ) {
          const { threads, projection, caller } = yield* readThread(targetId);
          const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
          const byOwnAgent = caller?.id === projection.thread.id;
          if (input.action === "settle" || (input.action === "archive" && byOwnAgent)) {
            return yield* threads
              .closeThread({
                ...common,
                action: input.action,
                byOwnAgent,
                ...(input.escalationRef === undefined
                  ? {}
                  : { escalationRef: input.escalationRef }),
              })
              .pipe(Effect.mapError(dispatchFailure));
          }
          if (input.action === "delete" && caller?.id === projection.thread.id) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A thread cannot delete itself from inside it. Delete it with `t3 thread delete` from another session.",
            });
          }
          let command: OrchestrationV2Command;
          switch (input.action) {
            case "snooze":
              const shell = yield* threads
                .getThreadShell(projection.thread.id)
                .pipe(Effect.mapError(dispatchFailure));
              if (shell === null) return yield* unavailable();
              if (
                shell.pendingRuntimeRequest !== null ||
                (shell.pendingGuestMessageCount ?? 0) > 0
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message:
                    "Thread has a pending request for the user; snooze refused so the question stays visible.",
                });
              }
              const snoozeReason = input.snoozeReason?.trim();
              if (!snoozeReason) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Snooze requires snoozeReason naming the external wait.",
                });
              }
              if (
                /\bwaiting\s+(?:for|on)\s+(?:(?:the\s+)?user|you)(?=$|[,.;:!?]|\s+(?:to|until|for|on|before|while)\b)/i.test(
                  snoozeReason,
                ) ||
                /\b(?:user(?:'s)?|your|his|her|their)\s+(?:decision|approval|answer|response|sign-?in|sign-?off|upload|review(?!\s+tests?\b)|purchase|confirmation)\b/i.test(
                  snoozeReason,
                ) ||
                /\b(?:decision|approval|answer|response)\s+from\s+(?:the\s+)?(?:you|user)\b/i.test(
                  snoozeReason,
                ) ||
                /\b(?:until\s+you|user\s+to)\s+(?:decide|approve|answer|respond|review|upload|confirm|lift|pay|sign\s*in)\b/i.test(
                  snoozeReason,
                )
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Raise a card for the user with ask_decision or t3_thread_attention.",
                });
              }
              const signalSnooze = isSnoozeSignal(snoozeReason);
              const deadline = Date.parse(input.snoozedUntil ?? "");
              if (snoozeReason.startsWith("signal:") && !signalSnooze) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Use an exact snooze signal name from the tool description.",
                });
              }
              if (
                !signalSnooze &&
                (!Number.isFinite(deadline) || deadline >= Date.parse(INDEFINITE_SNOOZE_UNTIL))
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message:
                    "Snooze requires snoozedUntil naming a finite checkpoint for the external wait.",
                });
              }
              if (
                input.escalationRef === undefined &&
                (shell.activeRunId !== null ||
                  (shell.status === "failed" && shell.lastErrorClass !== "usage_limit"))
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message:
                    "Thread has agent-solvable work (an active run or a failed status); snooze refused so the work stays visible. Pass escalationRef naming its owner to snooze anyway.",
                });
              }
              if (!signalSnooze) {
                const jobs = yield* threads
                  .getThreadJobHolds(projection.thread.id)
                  .pipe(Effect.mapError(dispatchFailure));
                const completed = shell.latestRunCompletedAt;
                const signal = jobs.some((job) =>
                  jobWakesThread(job, completed == null ? null : DateTime.toEpochMillis(completed)),
                )
                  ? "signal:job"
                  : shell.pendingBackgroundTasks?.some(isPullRequestWatchTask)
                    ? "signal:pr-watch"
                    : null;
                if (signal !== null) {
                  return yield* new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: `An existing wake owns this wait. Use snoozeReason "${signal}".`,
                  });
                }
              }
              command = {
                ...common,
                type: "thread.snooze",
                snoozedUntil: signalSnooze
                  ? INDEFINITE_SNOOZE_UNTIL
                  : DateTime.formatIso(DateTime.makeUnsafe(deadline)),
                snoozeReason,
              };
              break;
            case "unsnooze":
            case "unsettle":
              command = { ...common, type: `thread.${input.action}`, reason: "user" };
              break;
            case "mark_unread":
              command = { ...common, type: "thread.mark-unread" };
              break;
            case "pin": {
              // Always send a key, as the client does: the reducer ignores it for a
              // thread that is already pinned, and a projection read before this
              // command can be stale if an unpin commits in between.
              const orderKey = yield* topOfPinnedRunKey(threads);
              command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
              break;
            }
            default:
              command = { ...common, type: `thread.${input.action}` };
          }
          const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence };
        });
        if (input.threadIds === undefined) return yield* organizeOne(input.threadId);
        // Refusing a shared clock expiry across multiple threads prevents bulk re-snooze sweeps
        // from parking unrelated threads on one uniform timestamp instead of per-event ETAs.
        if (
          input.action === "snooze" &&
          input.threadIds.length > 1 &&
          !isSnoozeSignal(input.snoozeReason?.trim())
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Bulk snooze with one shared snoozedUntil is refused. Snooze each thread individually with a checkpoint tied to its own event ETA, or use a signal: reason for a signal wake.",
          });
        }
        const results: Array<{
          threadId: ThreadId;
          ok: boolean;
          sequence?: number;
          error?: string;
        }> = [];
        for (const threadId of input.threadIds) {
          const outcome = yield* Effect.result(organizeOne(threadId));
          if (outcome._tag === "Success") {
            const sequence = (outcome.success as { sequence?: number }).sequence;
            results.push(
              sequence === undefined ? { threadId, ok: true } : { threadId, ok: true, sequence },
            );
          } else {
            // Formatting one failure must never fail the whole bulk call.
            const message = yield* Effect.try({
              try: () => {
                const failure = (outcome as { failure?: { message?: unknown } }).failure;
                return typeof failure?.message === "string" ? failure.message : "organize failed";
              },
              catch: () =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: "organize failed" }),
            }).pipe(Effect.catch((failure) => Effect.succeed(failure.message)));
            results.push({ threadId, ok: false, error: message });
          }
        }
        return { results };
      }),
  ),
  t3_thread_group: writesThread((input) =>
    Effect.gen(function* () {
      yield* threadGroupsOn;
      const { threads, projection } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      const current = projection.thread.group ?? null;
      if (input.action === "group" && !input.group) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "group requires `group` with an id and name.",
        });
      }
      // Repeating a call, or renaming the thread's own group, is safe. Moving is the user's call.
      if (input.action === "group" && current !== null && current.id !== input.group?.id) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Thread is already in the group "${current.name}" (${current.id}). Use ungroup first to move it.`,
        });
      }
      const icon =
        input.group?.icon ?? (current?.id === input.group?.id ? current?.icon : undefined);
      const result = yield* threads
        .dispatch(
          input.action === "group" && input.group
            ? {
                ...common,
                type: "thread.group.set",
                group: { ...input.group, ...(icon ? { icon } : {}) },
                expectedGroup: current,
              }
            : { ...common, type: "thread.group.set", group: null },
        )
        .pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
