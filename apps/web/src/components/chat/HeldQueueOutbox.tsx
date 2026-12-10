import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deriveHeldQueueSummaryFromRuns,
  heldQueueSendingThreadKeysAtom,
  heldQueueThreadKey,
  resolveHeldQueuePresentation,
  splitQueuedRuns,
  type HeldQueueReasonIcon,
  type HeldQueueTone,
} from "@t3tools/client-runtime/state/held-queue";
import type { HeldQueueSummary } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { deriveThreadQueueWorkflowState } from "@t3tools/client-runtime/state/thread-workflows";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  type ChatAttachment as ContractChatAttachment,
  type EnvironmentId,
  type KeybindingShortcut,
  type MessageId,
  type RunId,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { trimMessageText } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftRightIcon,
  ArrowUpIcon,
  CalendarClockIcon,
  CircleStopIcon,
  ClockIcon,
  InboxIcon,
  MessagesSquareIcon,
  PencilIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  TimerOffIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { useNowMinute } from "../../hooks/useNowMinute";
import { m } from "../../i18n/messages";
import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatShortTimestamp } from "../../timestampFormat";
import { isImageAttachment, type ChatImageAttachment } from "../../types";
import { cn } from "~/lib/utils";
import { markdownProseDirection } from "~/textDirection";
import { Button, InlineButton } from "../ui/button";
import { Kbd, KbdGroup } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { AssistantCitationChip } from "./AssistantCitationChip";
import { ComposerBanner } from "./ComposerBanner";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { GuestMessageName } from "./guestMessageStyle";
import type { EditQueuedRunRequest } from "./QueuedRunsControl";
import { useScheduledTaskTitle } from "./TimelineUserMessageRow";

const isHeldQueueSendingAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => get(heldQueueSendingThreadKeysAtom).has(key)),
);

export function useIsHeldQueueSending(threadKey: string): boolean {
  return useAtomValue(isHeldQueueSendingAtomFamily(threadKey));
}

function updateSendingThreadKeys(
  current: ReadonlySet<string>,
  threadKey: string,
  sending: boolean,
): ReadonlySet<string> {
  const has = current.has(threadKey);
  if (has === sending) return current;
  const next = new Set(current);
  if (sending) next.add(threadKey);
  else next.delete(threadKey);
  return next;
}

const TONE_ACCENT_CLASS: Record<HeldQueueTone, string> = {
  quiet: "text-muted-foreground",
  warning: "text-warning-foreground",
  error: "text-error-foreground",
};

export function HeldQueueStatusIcon({
  icon,
  className,
}: {
  readonly icon: HeldQueueReasonIcon;
  readonly className?: string;
}) {
  switch (icon) {
    case "rotate-ccw":
      return <RotateCcwIcon aria-hidden className={cn("size-3 shrink-0", className)} />;
    case "circle-stop":
      return <CircleStopIcon aria-hidden className={cn("size-3 shrink-0", className)} />;
    case "triangle-alert":
      return <TriangleAlertIcon aria-hidden className={cn("size-3 shrink-0", className)} />;
    case "clock":
      return <ClockIcon aria-hidden className={cn("size-3 shrink-0", className)} />;
    case "loader":
      return <Spinner size="xs" aria-hidden className={className} />;
    case "inbox":
      return <InboxIcon aria-hidden className={cn("size-3 shrink-0", className)} />;
  }
}

interface HeldQueueOutboxItem {
  readonly key: string;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly previewText: string;
  readonly sentAt: string;
  readonly editable: boolean;
  readonly attachments: ReadonlyArray<ContractChatAttachment>;
  readonly thumbnails: ReadonlyArray<ChatImageAttachment>;
  readonly attribution?: "user" | "agent" | "automation" | "guest" | "t3code" | null;
  readonly guestName?: string | undefined;
  readonly senderLabel?: string | null;
  readonly senderRef?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  } | null;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
}

function OutboxItemText({ text }: { readonly text: string }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const { citation, start, end } of collectAssistantCitations(text)) {
    parts.push(
      text.slice(cursor, start),
      <AssistantCitationChip key={start} citation={citation} />,
    );
    cursor = end;
  }
  parts.push(text.slice(cursor));
  const prose = parts.filter((part) => typeof part === "string").join(" ");
  return (
    <p
      className="m-0 min-w-0 text-sm/snug text-foreground whitespace-pre-wrap wrap-anywhere"
      dir={markdownProseDirection(prose)}
    >
      {parts}
    </p>
  );
}

interface HeldQueueOutboxViewProps {
  readonly summary: HeldQueueSummary;
  readonly items: ReadonlyArray<HeldQueueOutboxItem>;
  readonly isSending: boolean;
  readonly editingRunId: RunId | null;
  readonly busyRunId: RunId | null;
  readonly workspaceMissing?: boolean | undefined;
  readonly canOperateThread?: boolean | undefined;
  readonly canSendAll?: boolean | undefined;
  readonly canSendOne?: boolean | undefined;
  readonly editBlockedReason: string | null;
  readonly steerShortcutKeyParts?: ReadonlyArray<string> | null | undefined;
  readonly steerShortcutLabel?: string | null | undefined;
  readonly editShortcutLabel?: string | null | undefined;
  readonly timestampFormat: TimestampFormat;
  readonly nowMs: number;
  readonly onSendAll: () => void;
  readonly onSwitchModel: () => void;
  readonly onSendOne: (runId: RunId) => void;
  readonly onEditOne: (item: HeldQueueOutboxItem) => void;
  readonly onCancelEdit: () => void;
  readonly onRemoveOne: (runId: RunId) => void;
  /** Turns off the automatic retry the summary's `retryAt` names; the messages stay held. */
  readonly onStopRetrying?: () => void;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly detached?: boolean | undefined;
}

function HeldQueueOutboxView({
  summary,
  items,
  isSending,
  editingRunId,
  busyRunId,
  workspaceMissing = false,
  canOperateThread = true,
  canSendAll = true,
  canSendOne = true,
  editBlockedReason,
  steerShortcutKeyParts = null,
  steerShortcutLabel = null,
  editShortcutLabel = null,
  timestampFormat,
  nowMs,
  onSendAll,
  onSwitchModel,
  onSendOne,
  onEditOne,
  onCancelEdit,
  onRemoveOne,
  onStopRetrying,
  onOpenThread,
  onImageExpand,
  detached = false,
}: HeldQueueOutboxViewProps) {
  const gt = useGT();
  const messages = useMessages();
  if (items.length === 0) return null;

  const formatClock = (iso: string) => formatShortTimestamp(iso, timestampFormat);
  const presentation = resolveHeldQueuePresentation({
    summary,
    isSending,
    nowMs,
    formatClock,
    resolve: messages,
  });
  const accentClass = TONE_ACCENT_CLASS[presentation.tone];
  const isBusy = isSending || busyRunId !== null;
  const showShortcutOnPrimary =
    !presentation.isMulti &&
    presentation.primaryKind === "send" &&
    !presentation.isSending &&
    canSendOne &&
    steerShortcutKeyParts !== null;

  const content = (
    <ComposerBanner.Surface
      variant={presentation.tone === "quiet" ? "default" : presentation.tone}
      dashed
      detached={detached}
      data-held-queue-outbox="true"
      data-held-queue-tone={presentation.tone}
      className={cn(
        "@container/outbox w-full min-w-0 px-3 pt-2.5 sm:px-3.5",
        detached ? "pb-2.5" : "pb-0 after:block after:h-(--chat-composer-attachment-overlap)",
      )}
    >
      <section aria-label={gt({ context: "label for held message outbox tray" })`Outbox`}>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5 @min-[430px]/outbox:flex-row @min-[430px]/outbox:items-center @min-[430px]/outbox:gap-2">
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-foreground">
              <InboxIcon aria-hidden className={cn("size-3.5 shrink-0", accentClass)} />
              <span>
                <T context="title of held message outbox tray">Outbox</T>
              </span>
              <span className={cn("tabular-nums", accentClass)}>{presentation.count}</span>
            </span>
            <span
              aria-hidden
              className="hidden shrink-0 text-muted-foreground/35 @min-[430px]/outbox:inline"
            >
              ·
            </span>
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={cn(
                  "inline-flex min-w-0 shrink items-center gap-1 text-xs font-semibold whitespace-nowrap",
                  accentClass,
                )}
              >
                {presentation.icon !== "inbox" ? (
                  <HeldQueueStatusIcon icon={presentation.icon} />
                ) : null}
                <span className="truncate @max-[430px]/outbox:hidden">
                  {presentation.reasonLabel}
                </span>
                <span className="hidden truncate @max-[430px]/outbox:inline">
                  {presentation.reasonShort}
                </span>
              </span>
              {presentation.waitAge !== null ? (
                <>
                  <span aria-hidden className="shrink-0 text-muted-foreground/35">
                    ·
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums whitespace-nowrap">
                    <ClockIcon aria-hidden className="size-3 shrink-0" />
                    <span>{presentation.waitAge}</span>
                  </span>
                </>
              ) : null}
              {summary.retryAt ? (
                <>
                  <span aria-hidden className="shrink-0 text-muted-foreground/35">
                    ·
                  </span>
                  <SharedTooltipTrigger
                    render={
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums whitespace-nowrap" />
                    }
                    label={gt`Sends again automatically at ${{ time: formatClock(summary.retryAt) }}`}
                  >
                    <RefreshCwIcon aria-hidden className="size-3 shrink-0" />
                    <span>{formatClock(summary.retryAt)}</span>
                  </SharedTooltipTrigger>
                </>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {summary.retryAt && onStopRetrying ? (
              <SharedTooltipTrigger
                render={<span className="flex shrink-0" />}
                label={gt({
                  context: "verb, turn off the automatic retry of held outbox messages",
                })`Stop retrying`}
              >
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-label={gt({
                    context: "verb, turn off the automatic retry of held outbox messages",
                  })`Stop retrying`}
                  disabled={!canOperateThread || isBusy}
                  onClick={onStopRetrying}
                >
                  <TimerOffIcon aria-hidden />
                  {/* A narrow tray keeps the reason readable; the tooltip names the action. */}
                  <span className="@max-[720px]/outbox:hidden">
                    <T context="verb, turn off the automatic retry of held outbox messages">
                      Stop retrying
                    </T>
                  </span>
                </Button>
              </SharedTooltipTrigger>
            ) : null}
            {presentation.showSecondarySend ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={!canOperateThread || workspaceMissing || isBusy || !canSendAll}
                onClick={onSendAll}
              >
                <ArrowUpIcon aria-hidden />
                <span>
                  {presentation.isMulti ? (
                    <T context="verb, send all held outbox messages">Send all</T>
                  ) : (
                    <T context="verb, send single held outbox message">Send</T>
                  )}
                </span>
              </Button>
            ) : null}
            <Button
              size="sm-pill"
              variant="default"
              disabled={
                !canOperateThread ||
                presentation.primaryKind === "sending" ||
                isBusy ||
                (presentation.primaryKind === "send" && (workspaceMissing || !canSendAll))
              }
              onClick={presentation.primaryKind === "switchModel" ? onSwitchModel : onSendAll}
            >
              {presentation.primaryKind === "sending" ? (
                <Spinner size="xs" aria-hidden />
              ) : presentation.primaryKind === "switchModel" ? (
                <ArrowLeftRightIcon aria-hidden />
              ) : (
                <ArrowUpIcon aria-hidden />
              )}
              <span>{presentation.primaryLabel}</span>
              {showShortcutOnPrimary ? (
                <span
                  aria-hidden
                  className="inline-flex opacity-85 pointer-coarse:hidden @max-sm/outbox:hidden"
                >
                  <KbdGroup>
                    {steerShortcutKeyParts.map((part, index) => (
                      <Kbd key={index === steerShortcutKeyParts.length - 1 ? "key" : part}>
                        {part === "Enter" ? "\u21b5" : part}
                      </Kbd>
                    ))}
                  </KbdGroup>
                </span>
              ) : null}
            </Button>
          </div>
        </div>

        <ol
          className="m-0 flex max-h-[min(18rem,34dvh)] list-none flex-col overflow-y-auto pt-0.5 pb-1"
          data-held-queue-list="true"
        >
          {items.map((item, idx) => {
            const isEditing = item.runId === editingRunId && !presentation.isSending;
            const showRowSend = presentation.isMulti && !presentation.isSending && !isEditing;
            const sentClock = formatClock(item.sentAt);
            const actionsNode = presentation.isSending ? (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-medium text-info-foreground">
                <Spinner size="xs" aria-hidden />
                <span>
                  <T context="row status while held message is being sent">Pending</T>
                </span>
              </span>
            ) : isEditing ? (
              <div className="flex items-center gap-1">
                <span className="px-1.5 text-xs font-semibold text-info-foreground">
                  <T context="row status while held message is edited in composer">Editing</T>
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Cancel editing held message`}
                  onClick={onCancelEdit}
                >
                  <T>Cancel</T>
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-0.5">
                {showRowSend ? (
                  <SharedTooltipTrigger
                    render={<span className="flex shrink-0" />}
                    label={
                      idx === 0 && steerShortcutLabel
                        ? gt`Send this message now (${{ shortcut: steerShortcutLabel }})`
                        : gt`Send this message now`
                    }
                  >
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={!canOperateThread || workspaceMissing || isBusy || !canSendOne}
                      onClick={() => onSendOne(item.runId)}
                    >
                      <ArrowUpIcon aria-hidden />
                      <span>
                        <T context="verb, send single held outbox message">Send</T>
                      </span>
                      {idx === 0 && canSendOne && steerShortcutKeyParts ? (
                        <span
                          aria-hidden
                          className="inline-flex pointer-coarse:hidden @max-sm/outbox:hidden"
                        >
                          <KbdGroup>
                            {steerShortcutKeyParts.map((part, index) => (
                              <Kbd key={index === steerShortcutKeyParts.length - 1 ? "key" : part}>
                                {part === "Enter" ? "\u21b5" : part}
                              </Kbd>
                            ))}
                          </KbdGroup>
                        </span>
                      ) : null}
                    </Button>
                  </SharedTooltipTrigger>
                ) : null}
                <SharedTooltipTrigger
                  render={<span className="flex shrink-0" />}
                  label={
                    editBlockedReason ??
                    (idx === items.length - 1 && editShortcutLabel
                      ? gt`Edit in the composer (${{ shortcut: editShortcutLabel }})`
                      : gt`Edit in the composer`)
                  }
                >
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Edit held message`}
                    disabled={
                      !canOperateThread || !item.editable || isBusy || editBlockedReason !== null
                    }
                    onClick={() => onEditOne(item)}
                  >
                    <PencilIcon aria-hidden />
                  </Button>
                </SharedTooltipTrigger>
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Remove held message`}
                      disabled={!canOperateThread || isBusy}
                      onClick={() => onRemoveOne(item.runId)}
                    />
                  }
                  label={
                    <>
                      <T>Remove from outbox</T>
                    </>
                  }
                >
                  <XIcon aria-hidden />
                </SharedTooltipTrigger>
              </div>
            );

            return (
              <li
                key={item.key}
                aria-current={isEditing ? "true" : undefined}
                className={cn(
                  "flex min-w-0 flex-col gap-1.5 border-t border-dashed border-border/70 py-2 first:border-t-0 @sm/outbox:flex-row @sm/outbox:items-start @sm/outbox:justify-between @sm/outbox:gap-3",
                  isEditing && "-mx-2 rounded-lg border-t-transparent bg-primary/10 px-2",
                  presentation.isSending && "opacity-75",
                )}
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  {item.attribution === "t3code" ? (
                    <span className="text-2xs text-muted-foreground/80">
                      <T>Sent by T3 Code</T>
                    </span>
                  ) : null}
                  {item.guestName ? <GuestMessageName name={item.guestName} /> : null}
                  {item.attribution === "agent" ? (
                    <HeldOutboxAgentAttribution
                      senderLabel={item.senderLabel}
                      senderRef={item.senderRef}
                      onOpenThread={onOpenThread}
                    />
                  ) : null}
                  {item.attribution === "automation" ? (
                    <HeldOutboxAutomationAttribution
                      environmentId={item.environmentId}
                      scheduledTaskId={item.scheduledTaskId}
                      senderLabel={item.senderLabel}
                    />
                  ) : null}
                  {item.thumbnails.length > 0 ? (
                    <span className="flex flex-wrap items-center gap-1">
                      {item.thumbnails.map((thumbnail) => (
                        <button
                          key={thumbnail.id}
                          type="button"
                          aria-label={gt`Preview ${{ name: thumbnail.name }}`}
                          disabled={!thumbnail.previewUrl || !onImageExpand}
                          className="size-8 overflow-hidden rounded-md border border-border/70 bg-background enabled:cursor-zoom-in"
                          onPointerDown={(event) => event.preventDefault()}
                          onClick={() => {
                            if (!onImageExpand) return;
                            const preview = buildExpandedImagePreview(
                              item.thumbnails,
                              thumbnail.id,
                            );
                            if (preview) onImageExpand(preview);
                          }}
                        >
                          {thumbnail.previewUrl ? (
                            <img
                              src={thumbnail.previewUrl}
                              alt={thumbnail.name}
                              className="size-full object-cover"
                            />
                          ) : (
                            <span
                              aria-label={thumbnail.name}
                              className="block size-full bg-muted/60"
                            />
                          )}
                        </button>
                      ))}
                    </span>
                  ) : null}
                  {item.previewText ? (
                    <OutboxItemText text={item.previewText} />
                  ) : item.thumbnails.length > 0 ? null : (
                    <p className="m-0 text-sm/snug text-muted-foreground">
                      <T>Queued message</T>
                    </p>
                  )}
                  <div className="flex items-center justify-between gap-2 @sm/outbox:justify-start">
                    <span className="text-xs text-secondary-label tabular-nums">{sentClock}</span>
                    <div className="flex shrink-0 items-center @sm/outbox:hidden">
                      {actionsNode}
                    </div>
                  </div>
                </div>
                <div className="hidden shrink-0 items-center @sm/outbox:flex">{actionsNode}</div>
              </li>
            );
          })}
        </ol>
      </section>
    </ComposerBanner.Surface>
  );

  return detached ? content : <ComposerBanner.Attachment>{content}</ComposerBanner.Attachment>;
}

function HeldOutboxAgentAttribution(props: {
  readonly senderLabel?: string | null | undefined;
  readonly senderRef?:
    | { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }
    | null
    | undefined;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}) {
  const gt = useGT();
  const senderShell = useQuietThreadShell(props.senderRef ?? null);
  const linkedEnv = useEnvironment(props.senderRef?.environmentId ?? null);
  const label =
    senderShell?.title.trim() ||
    props.senderLabel?.trim() ||
    gt({ context: "fallback name of the agent that sent a message" })`Agent`;
  const canOpen = props.senderRef != null && linkedEnv !== null && props.onOpenThread !== undefined;
  return (
    <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground">
      <MessagesSquareIcon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{label}</span>
      {canOpen ? (
        <InlineButton
          tone="muted"
          onClick={() =>
            props.onOpenThread!(props.senderRef!.threadId, props.senderRef!.environmentId)
          }
        >
          <T>Open thread</T>
        </InlineButton>
      ) : null}
    </span>
  );
}

function HeldOutboxAutomationAttribution(props: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly senderLabel?: string | null | undefined;
}) {
  const gt = useGT();
  const taskTitle = useScheduledTaskTitle(
    props.environmentId ?? ("" as EnvironmentId),
    props.environmentId ? props.scheduledTaskId : undefined,
  );
  const label = taskTitle ?? props.senderLabel ?? gt`Automation`;
  return (
    <span className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground">
      <CalendarClockIcon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{label}</span>
      {props.scheduledTaskId && props.environmentId ? (
        <InlineButton
          tone="muted"
          render={
            <Link
              to="/settings/scheduled-tasks"
              search={{
                environmentId: props.environmentId,
                taskId: props.scheduledTaskId,
              }}
            />
          }
        >
          <T>Open automation</T>
        </InlineButton>
      ) : null}
    </span>
  );
}

export function HeldQueueOutbox(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly steerShortcut?: KeybindingShortcut | null;
  readonly editShortcutLabel?: string | null;
  readonly editingRunId: RunId | null;
  readonly canOperateThread?: boolean;
  readonly workspaceMissing?: boolean;
  readonly canSendAll?: boolean;
  readonly resumableRunId?: RunId | null;
  readonly onResumeAll?: () => Promise<boolean>;
  readonly editBlockedReason: string | null;
  readonly timestampFormat: TimestampFormat;
  readonly onEditQueuedRun: (request: EditQueuedRunRequest) => void;
  readonly onCancelEdit: () => void;
  readonly onSwitchModel: () => void;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const messages = useMessages();
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const threadKey = heldQueueThreadKey(props.environmentId, props.threadId);
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const shell = useQuietThreadShell(threadRef);
  const isSending = useIsHeldQueueSending(threadKey);
  const setSendingThreadKeys = useAtomSet(heldQueueSendingThreadKeysAtom);
  const setThreadHeldQueueSending = (key: string, sending: boolean) => {
    setSendingThreadKeys((current) => updateSendingThreadKeys(current, key, sending));
  };
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);

  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue);
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRun);
  const stopRetry = useAtomCommand(threadEnvironment.stopThreadQueueRetry);
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const inFlightRef = useRef(false);
  const sendingResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedThreadKeyRef = useRef<string | null>(threadKey);

  const workflow = projection ? deriveThreadQueueWorkflowState(projection, messages) : null;
  const heldRuns = workflow ? splitQueuedRuns(workflow.queuedRuns).heldRuns : [];

  const heldImageResources = heldRuns.flatMap(({ attachments }) =>
    attachments.flatMap((attachment) =>
      isImageAttachment(attachment)
        ? [{ _tag: "attachment" as const, attachmentId: attachment.id }]
        : [],
    ),
  );
  const heldImageUrls = useAssetUrls(props.environmentId, heldImageResources);
  const queuedImageUrlById = new Map(
    heldImageUrls.flatMap((url, index) => {
      const resource = heldImageResources[index];
      return url && resource ? [[resource.attachmentId, url] as const] : [];
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears optimistic sending flag once server projection drains held runs
  useEffect(() => {
    if (isSending && heldRuns.length === 0) {
      if (sendingResetTimerRef.current !== null) {
        clearTimeout(sendingResetTimerRef.current);
        sendingResetTimerRef.current = null;
      }
      setSendingThreadKeys((current) => updateSendingThreadKeys(current, threadKey, false));
    }
  }, [heldRuns.length, isSending, setSendingThreadKeys, threadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears optimistic sending flag and safety timer on unmount or thread switch
  useEffect(() => {
    mountedThreadKeyRef.current = threadKey;
    return () => {
      if (mountedThreadKeyRef.current === threadKey) {
        mountedThreadKeyRef.current = null;
      }
      if (sendingResetTimerRef.current !== null) {
        clearTimeout(sendingResetTimerRef.current);
        sendingResetTimerRef.current = null;
      }
      setSendingThreadKeys((current) => updateSendingThreadKeys(current, threadKey, false));
    };
  }, [setSendingThreadKeys, threadKey]);

  const usageLimitResetAt =
    shell?.runtime?.usageLimitResetAt ??
    shell?.limitRecovery?.resetAt ??
    projection?.thread.limitRecovery?.resetAt ??
    null;
  const summary = deriveHeldQueueSummaryFromRuns({ heldRuns, usageLimitResetAt });
  if (summary === null || heldRuns.length === 0) return null;

  const canOperateThread = props.canOperateThread ?? true;
  const canSendAll = canOperateThread && (props.canSendAll ?? !props.workspaceMissing);
  const canSendOne =
    canOperateThread &&
    !props.workspaceMissing &&
    workflow?.canSendNow === true &&
    !(summary.reason === "usageLimit" && props.resumableRunId != null);

  const steerShortcutLabel = props.steerShortcut ? formatShortcutLabel(props.steerShortcut) : null;
  const steerShortcutKeyParts = props.steerShortcut
    ? formatShortcutKeyParts(props.steerShortcut)
    : null;

  const handleSendAll = async () => {
    if (!canOperateThread || props.workspaceMissing || !canSendAll || inFlightRef.current) return;
    const activeKey = threadKey;
    inFlightRef.current = true;
    if (sendingResetTimerRef.current !== null) {
      clearTimeout(sendingResetTimerRef.current);
      sendingResetTimerRef.current = null;
    }
    setThreadHeldQueueSending(activeKey, true);
    let succeeded = false;
    const runAction = async () => {
      if (props.onResumeAll) {
        succeeded = await props.onResumeAll();
        return;
      }
      const result = await resume({
        environmentId: props.environmentId,
        input: { threadId: props.threadId },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: m(msg("Could not send held messages")),
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, m) ?? error.message)
                : m(msg("An error occurred.")),
          });
        }
      } else {
        succeeded = true;
      }
    };
    await runAction().finally(() => {
      if (mountedThreadKeyRef.current === activeKey) {
        inFlightRef.current = false;
      }
    });
    if (!succeeded || mountedThreadKeyRef.current !== activeKey) {
      setThreadHeldQueueSending(activeKey, false);
      return;
    }
    sendingResetTimerRef.current = setTimeout(() => {
      sendingResetTimerRef.current = null;
      setThreadHeldQueueSending(activeKey, false);
    }, 1500);
  };

  const handleSendOne = async (runId: RunId) => {
    if (!canSendOne || inFlightRef.current) return;
    const activeKey = threadKey;
    inFlightRef.current = true;
    setBusyRunId(runId);
    const runAction = async () => {
      const result = await resume({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, runId },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: m(msg("Could not send queued message")),
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : m(msg("An error occurred.")),
        });
      }
    };
    await runAction().finally(() => {
      if (mountedThreadKeyRef.current === activeKey) {
        inFlightRef.current = false;
        setBusyRunId(null);
      }
    });
  };

  const handleRemoveOne = async (runId: RunId) => {
    if (!canOperateThread || inFlightRef.current) return;
    const activeKey = threadKey;
    inFlightRef.current = true;
    setBusyRunId(runId);
    const runAction = async () => {
      const result = await cancel({
        environmentId: props.environmentId,
        input: { threadId: props.threadId, runId },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: m(msg("Could not remove held message")),
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : m(msg("An error occurred.")),
        });
      }
    };
    await runAction().finally(() => {
      if (mountedThreadKeyRef.current === activeKey) {
        inFlightRef.current = false;
        setBusyRunId(null);
      }
    });
  };

  const handleStopRetrying = async () => {
    if (!canOperateThread || inFlightRef.current) return;
    const activeKey = threadKey;
    inFlightRef.current = true;
    const result = await stopRetry({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }).finally(() => {
      if (mountedThreadKeyRef.current === activeKey) inFlightRef.current = false;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Could not stop retrying")),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : m(msg("An error occurred.")),
      });
    }
  };

  const items: Array<HeldQueueOutboxItem> = heldRuns.map((entry) => {
    const presentation = entry.message ? resolveUserMessagePresentation(entry.message) : null;
    const attribution = presentation?.attribution ?? null;
    const previewText = isAttachmentOnlyBootstrapPrompt(entry.text)
      ? ""
      : trimMessageText(
          composerFileLinksToPlainText(
            replaceComposerContextReferences(entry.text, (reference) => reference.label),
          ),
        );
    const thumbnails = entry.attachments
      .filter(isImageAttachment)
      .map<ChatImageAttachment>((attachment) => {
        const previewUrl = queuedImageUrlById.get(attachment.id);
        return {
          ...attachment,
          type: "image",
          ...(previewUrl ? { previewUrl } : {}),
        };
      });
    const senderRef =
      entry.message?.linkedSender ??
      (entry.message?.senderThreadId === undefined
        ? null
        : scopeThreadRef(props.environmentId, entry.message.senderThreadId));
    return {
      key: entry.run.id,
      runId: entry.run.id,
      messageId: entry.run.userMessageId,
      text: entry.text,
      previewText,
      sentAt: DateTime.formatIso(entry.message?.createdAt ?? entry.run.requestedAt),
      editable: entry.context?.guest === undefined,
      attachments: entry.attachments,
      thumbnails,
      attribution,
      guestName: presentation?.guestName,
      senderLabel: entry.message?.linkedSender?.title.trim() || null,
      senderRef: attribution === "agent" ? senderRef : null,
      scheduledTaskId: presentation?.scheduledTaskId,
      environmentId: props.environmentId,
    };
  });

  return (
    <HeldQueueOutboxView
      summary={summary}
      items={items}
      isSending={isSending}
      editingRunId={props.editingRunId}
      busyRunId={busyRunId}
      workspaceMissing={props.workspaceMissing}
      canOperateThread={canOperateThread}
      canSendAll={canSendAll}
      canSendOne={canSendOne}
      editBlockedReason={props.editBlockedReason}
      steerShortcutKeyParts={steerShortcutKeyParts}
      steerShortcutLabel={steerShortcutLabel}
      editShortcutLabel={props.editShortcutLabel}
      timestampFormat={props.timestampFormat}
      nowMs={nowMs}
      onSendAll={() => void handleSendAll()}
      onSwitchModel={() => {
        if (canOperateThread) props.onSwitchModel();
      }}
      onSendOne={(runId) => void handleSendOne(runId)}
      onEditOne={(row) => {
        if (!canOperateThread) return;
        props.onEditQueuedRun({
          runId: row.runId,
          messageId: row.messageId,
          text: row.text,
          attachments: row.attachments,
        });
      }}
      onCancelEdit={props.onCancelEdit}
      onRemoveOne={(runId) => void handleRemoveOne(runId)}
      onStopRetrying={() => void handleStopRetrying()}
      onOpenThread={props.onOpenThread}
      onImageExpand={props.onImageExpand}
    />
  );
}
