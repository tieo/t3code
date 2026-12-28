import { type M, msg } from "gt-react-native";
import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
  type ProjectId as ProjectIdType,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  ModelSelection,
  type ModelSelection as ModelSelectionType,
} from "@t3tools/contracts/modelSelection";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ProviderInteractionMode,
  RuntimeMode,
  type ProviderInteractionMode as ProviderInteractionModeType,
  type RuntimeMode as RuntimeModeType,
} from "@t3tools/contracts/providerPolicy";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import {
  shouldRetryThreadOutboxDelivery,
  type ThreadOutboxDeliveryAction,
} from "@t3tools/client-runtime/state/thread-outbox";
import * as Schema from "effect/Schema";
import { normalizeQueuedCodexEffort } from "@t3tools/shared/model";

export {
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
  type ThreadOutboxDeliveryAction,
} from "@t3tools/client-runtime/state/thread-outbox";

import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import { DraftComposerAttachmentSchema } from "../lib/composer-image-schema";
import { withImplicitFastModeSelection } from "../lib/providerOptions";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { DraftComposerAttachment } from "../lib/composerImages";
import { scopedThreadKey } from "../lib/scopedEntities";

// v4 file-backed writes require native baselines with embedded readers and storage guards.
const THREAD_OUTBOX_SCHEMA_VERSION = 4;

const QueuedThreadCreationSchema = Schema.Struct({
  projectId: ProjectId,
  projectTitle: Schema.optional(Schema.String),
  projectCwd: Schema.optional(Schema.String),
  workspaceMode: Schema.Literals(["local", "worktree"]),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  pullRequestReference: Schema.optional(Schema.String),
  repositories: Schema.optional(Schema.Array(Schema.String)),
  startsFromRepositoryDefaults: Schema.optional(Schema.Boolean),
  group: Schema.optional(ThreadGroup),
});

export const QueuedThreadMessageSchema = Schema.Struct({
  schemaVersion: Schema.Literals([1, 2, 3, THREAD_OUTBOX_SCHEMA_VERSION]),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  restoreToDraft: Schema.optional(Schema.Boolean),
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(DraftComposerAttachmentSchema),
  modelSelection: Schema.optional(ModelSelection),
  modelPickBasis: Schema.optional(ModelSelection),
  dispatchMode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  compactBeforeSend: Schema.optional(Schema.Boolean),
  freshContext: Schema.optional(Schema.Boolean),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  creation: Schema.optional(QueuedThreadCreationSchema),
  sourceDraftKey: Schema.optional(Schema.String),
  heldBackup: Schema.optional(
    Schema.Struct({
      environmentId: EnvironmentId,
      threadId: ThreadId,
      messageId: MessageId,
    }),
  ),
  createdAt: IsoDateTime,
});

const decodeStoredQueuedThreadMessage = Schema.decodeUnknownSync(QueuedThreadMessageSchema);
const encodeStoredQueuedThreadMessage = Schema.encodeUnknownSync(QueuedThreadMessageSchema);

export interface QueuedThreadCreation {
  readonly projectId: ProjectIdType;
  readonly projectTitle?: string;
  readonly projectCwd?: string;
  readonly workspaceMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin?: boolean;
  readonly pullRequestReference?: string;
  /** Tracked repositories the new worktree takes, by path; absent leaves the choice to the server. */
  readonly repositories?: ReadonlyArray<string>;
  /** The project folder is no Git repository, so a new worktree needs no base branch. */
  readonly startsFromRepositoryDefaults?: boolean;
  /** The group the new thread joins, as the draft stored it. */
  readonly group?: ThreadGroup;
}

export interface QueuedThreadMessage {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly commandId: CommandId;
  readonly text: string;
  readonly restoreToDraft?: boolean;
  readonly context?: OrchestrationMessageContext;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly modelSelection?: ModelSelectionType;
  /** The thread's model the composer showed `modelSelection` over; a later move elsewhere wins. */
  readonly modelPickBasis?: ModelSelectionType;
  readonly runtimeMode?: RuntimeModeType;
  readonly interactionMode?: ProviderInteractionModeType;
  /** Captured at enqueue because draining may occur long after the tap. */
  readonly dispatchMode?: ComposerDispatchMode;
  /** Sends "When you return"'s `/compact` ahead of the message, which queues behind it. */
  readonly compactBeforeSend?: boolean;
  /** Starts a new provider session (`/clear`). */
  readonly freshContext?: boolean;
  readonly creation?: QueuedThreadCreation;
  /** The new-task draft this was sent from, so a relaunch can drop a copy the kill left on disk. */
  readonly sourceDraftKey?: string;
  /** Held copy in another environment's backup inbox; cancelled on delivery or removal. */
  readonly heldBackup?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
  };
  readonly createdAt: string;
}

export interface ThreadSettingsSnapshot {
  readonly modelSelection: ModelSelectionType;
  readonly runtimeMode: RuntimeModeType;
  readonly interactionMode: ProviderInteractionModeType;
}

// Providers without a Build/Plan toggle always run in build mode.
function resolveProviderInteractionMode(
  provider: Pick<ServerProvider, "showInteractionModeToggle"> | undefined,
  interactionMode: ProviderInteractionModeType,
): ProviderInteractionModeType {
  return provider?.showInteractionModeToggle === false
    ? DEFAULT_PROVIDER_INTERACTION_MODE
    : interactionMode;
}

function storedPickBasis(
  message: Pick<QueuedThreadMessage, "modelPickBasis">,
  pick: ModelSelectionType,
) {
  // A message saved without a basis predates it, so it counts as picked over its own model.
  return { pick, thread: message.modelPickBasis ?? pick };
}

/**
 * The thread model a new message's pick holds over: the model the user saw, moved on by each
 * earlier held message in that thread whose pick the server will apply when it arrives first.
 */
export function queuedMessagePickBasis(
  earlierHeld: ReadonlyArray<QueuedThreadMessage>,
  seenThreadModel: ModelSelectionType,
  providers: Parameters<typeof resolveQueuedThreadSettings>[2] = [],
): ModelSelectionType {
  let thread = seenThreadModel;
  for (const message of earlierHeld) {
    const sent = queuedTurnModelPick(message, providers);
    if (
      sent &&
      (draftModelPickMatchesThread(sent.modelPickBasis, thread) ||
        draftModelPickMatchesThread(sent.modelSelection, thread))
    ) {
      thread = sent.modelSelection;
    }
  }
  return thread;
}

/** The composer settings a queued message brings back when it returns to the draft. */
export function queuedMessageDraftPick(
  message: Pick<QueuedThreadMessage, "modelSelection" | "modelPickBasis">,
) {
  const pick = message.modelSelection;
  return pick === undefined
    ? {}
    : { modelSelection: pick, modelPickBasis: storedPickBasis(message, pick) };
}

export function resolveQueuedThreadSettings(
  message: QueuedThreadMessage,
  thread: ThreadSettingsSnapshot,
  providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "showInteractionModeToggle"> & {
      readonly driver?: ServerProvider["driver"];
      readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
    }
  > = [],
): ThreadSettingsSnapshot {
  const selection = message.modelSelection ?? thread.modelSelection;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return {
    modelSelection:
      provider?.driver === "codex"
        ? normalizeQueuedCodexEffort(
            selection,
            provider.models.find((model) => model.slug === selection.model)?.capabilities,
          )
        : withImplicitFastModeSelection(selection, providers),
    runtimeMode: message.runtimeMode ?? thread.runtimeMode,
    interactionMode: resolveProviderInteractionMode(
      provider,
      message.interactionMode ?? thread.interactionMode,
    ),
  };
}

/**
 * The pick a delivered turn carries, with the thread model it was made over. The server applies it
 * only while the thread is still on that model, so a seat move or another change since wins.
 */
export function queuedTurnModelPick(
  message: QueuedThreadMessage,
  providers: Parameters<typeof resolveQueuedThreadSettings>[2] = [],
):
  | { readonly modelSelection: ModelSelectionType; readonly modelPickBasis: ModelSelectionType }
  | undefined {
  const pick = message.modelSelection;
  if (pick === undefined) return undefined;
  return {
    modelSelection: withImplicitFastModeSelection(pick, providers),
    modelPickBasis: storedPickBasis(message, pick).thread,
  };
}

export function modelSelectionsEqual(left: ModelSelectionType, right: ModelSelectionType): boolean {
  return (
    left.instanceId === right.instanceId &&
    left.model === right.model &&
    JSON.stringify(left.options ?? null) === JSON.stringify(right.options ?? null)
  );
}

export function encodeQueuedThreadMessage(message: QueuedThreadMessage): unknown {
  return encodeStoredQueuedThreadMessage({
    schemaVersion: THREAD_OUTBOX_SCHEMA_VERSION,
    ...message,
  });
}

export function decodeQueuedThreadMessage(value: unknown): QueuedThreadMessage {
  const { schemaVersion: _, ...message } = decodeStoredQueuedThreadMessage(value);
  return message;
}

export function groupQueuedThreadMessages(
  messages: ReadonlyArray<QueuedThreadMessage>,
): Record<string, ReadonlyArray<QueuedThreadMessage>> {
  const deduplicated = new Map<MessageId, QueuedThreadMessage>();
  for (const message of messages) {
    deduplicated.set(message.messageId, message);
  }

  const grouped: Record<string, Array<QueuedThreadMessage>> = {};
  for (const message of deduplicated.values()) {
    const threadKey = scopedThreadKey(message.environmentId, message.threadId);
    (grouped[threadKey] ??= []).push(message);
  }
  for (const queue of Object.values(grouped)) {
    queue.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
  return grouped;
}

export function flattenQueuedThreadMessages(
  queues: Record<string, ReadonlyArray<QueuedThreadMessage>>,
): ReadonlyArray<QueuedThreadMessage> {
  return Object.values(queues).flat();
}

export type ThreadOutboxDispatchStep =
  | { readonly step: "wait" }
  | { readonly step: "remove" }
  | { readonly step: "retry" }
  | { readonly step: "restore"; readonly reason: (m: M) => string }
  | { readonly step: "send" };

export function resolveThreadOutboxDispatchStep(input: {
  readonly deliveryAction: ThreadOutboxDeliveryAction;
  readonly fileAttachments: ReadonlyArray<{ readonly name: string; readonly sizeBytes: number }>;
  readonly serverConfig: { readonly maxFileUploadBytes: number | undefined } | null;
}): ThreadOutboxDispatchStep {
  if (input.deliveryAction !== "send") {
    return { step: input.deliveryAction };
  }
  if (input.serverConfig === null) {
    return { step: "retry" };
  }
  if (input.fileAttachments.length === 0) {
    return { step: "send" };
  }
  const maxBytes = input.serverConfig.maxFileUploadBytes;
  if (maxBytes === undefined) {
    return {
      step: "restore",
      reason: (m) => m(msg("This server does not support file attachments.")),
    };
  }
  const effectiveMaxBytes = clampFileAttachmentUploadBytes(maxBytes);
  const oversized = input.fileAttachments.find(
    (attachment) => attachment.sizeBytes > effectiveMaxBytes,
  );
  return oversized
    ? {
        step: "restore",
        reason: (m) => fileAttachmentTooLargeMessage(oversized.name, effectiveMaxBytes, m),
      }
    : { step: "send" };
}

export function isQueuedThreadCreationSendable(message: QueuedThreadMessage): boolean {
  if (!message.creation) {
    return false;
  }
  const hasContent = message.text.trim().length > 0 || message.attachments.length > 0;
  if (!hasContent || message.modelSelection === undefined) {
    return false;
  }
  return (
    message.creation.workspaceMode !== "worktree" ||
    Boolean(message.creation.branch) ||
    message.creation.startsFromRepositoryDefaults === true
  );
}

export type ThreadOutboxCommandStage = "settings-sync" | "start-turn";
export type ThreadOutboxFailureAction = "retry" | "restore";

export function resolveThreadOutboxFailureAction(input: {
  readonly stage: ThreadOutboxCommandStage;
  readonly error: unknown;
  readonly interrupted: boolean;
}): ThreadOutboxFailureAction {
  // A rejected command ID is answered from its stored receipt, so only transport failures can heal.
  return input.interrupted || shouldRetryThreadOutboxDelivery(input.error) ? "retry" : "restore";
}

export type AcknowledgedThreadMessage = QueuedThreadMessage & {
  /** The server sequence that committed the message; older servers do not report it. */
  readonly sequence?: number;
};
