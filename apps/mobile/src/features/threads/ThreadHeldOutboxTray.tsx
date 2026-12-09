import { threadModelSelection } from "@t3tools/client-runtime/state/composer-model-pick";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  makeQueuedRunsAtom,
  queuedRunEditBlockedReason,
} from "@t3tools/client-runtime/queued-run-edit";
import {
  deriveHeldQueueSummaryFromRuns,
  heldQueueSendingThreadKeysAtom,
  heldQueueThreadKey,
  resolveHeldQueuePresentation,
  splitQueuedRuns,
  type HeldQueueReasonIcon,
  type HeldQueueTone,
} from "@t3tools/client-runtime/state/held-queue";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveResumableRunId,
  deriveThreadStructureRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  beginQueuedRunEdit,
  endQueuedRunEdit,
  useQueuedRunEdit,
} from "../../state/queued-run-edit";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { QueuedRunSender } from "./ThreadQueueControl";
import { buildCancelQueuedRunCommand } from "./threadQueueControlPresentation";

const EMPTY_QUEUE_WORKFLOW_ATOM = Atom.make(null).pipe(
  Atom.withLabel("mobile-held-outbox:empty-workflow"),
);

const EMPTY_PENDING_REQUESTS_ATOM = Atom.make(null).pipe(
  Atom.withLabel("mobile-held-outbox:empty-requests"),
);

export function heldQueueReasonSymbol(icon: HeldQueueReasonIcon): AppSymbolName {
  switch (icon) {
    case "rotate-ccw":
      return "arrow.clockwise";
    case "circle-stop":
      return "stop.circle";
    case "triangle-alert":
      return "exclamationmark.triangle";
    case "gauge":
      return "gauge.with.needle";
    case "loader":
      return "arrow.clockwise";
    case "inbox":
      return "tray";
  }
}

export function heldQueueToneClasses(tone: HeldQueueTone) {
  switch (tone) {
    case "error":
      return {
        surface: "border-danger-foreground/40 bg-danger",
        text: "text-danger-foreground",
        iconTint: "accent-danger-foreground",
        pill: "bg-danger-foreground",
        pillText: "text-screen",
        badgeBg: "bg-danger-foreground/15",
      };
    case "info":
      return {
        surface: "border-update-foreground/40 bg-update",
        text: "text-update-foreground",
        iconTint: "accent-update-foreground",
        pill: "bg-update-foreground",
        pillText: "text-screen",
        badgeBg: "bg-update-foreground/15",
      };
    case "warning":
      return {
        surface: "border-warning-foreground/40 bg-warning",
        text: "text-warning-foreground",
        iconTint: "accent-warning-foreground",
        pill: "bg-warning-foreground",
        pillText: "text-screen",
        badgeBg: "bg-warning-foreground/15",
      };
  }
}

function formatRunClock(dateTime: DateTime.Utc): string {
  const date = new Date(DateTime.toEpochMillis(dateTime));
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function queuedDisplayText(text: string): string {
  return isAttachmentOnlyBootstrapPrompt(text)
    ? ""
    : assistantCitationsToPlainText(
        composerFileLinksToPlainText(
          replaceComposerContextReferences(text, (reference) => reference.label),
        ),
      ).trim();
}

export function useThreadHasHeldQueue(
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
): boolean {
  const workflow = useAtomValue(
    target === null
      ? EMPTY_QUEUE_WORKFLOW_ATOM
      : environmentThreadDetails.queueWorkflowAtom(target),
  );
  if (!workflow) return false;
  return workflow.queuedRuns.some(({ run }) => run.queueHeld === true);
}

export function useThreadUnheldQueuedCount(
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null,
): number {
  const workflow = useAtomValue(
    target === null
      ? EMPTY_QUEUE_WORKFLOW_ATOM
      : environmentThreadDetails.queueWorkflowAtom(target),
  );
  if (!workflow) return 0;
  let count = 0;
  for (const entry of workflow.queuedRuns) {
    if (entry.run.queueHeld !== true) count += 1;
  }
  return count;
}

export function ThreadHeldOutboxTray(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly usageLimitResetAt?: string | null;
  readonly canOperateThread: boolean;
  readonly workspaceMissing: boolean;
  readonly onResumeAll?: (() => Promise<void>) | null;
  readonly onSwitchModel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const target = { environmentId: props.environmentId, threadId: props.threadId };
  const threadKey = scopedThreadKey(props.environmentId, props.threadId);
  const sendingKey = heldQueueThreadKey(props.environmentId, props.threadId);
  const workflow = useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
  const projection = useAtomValue(environmentThreadDetails.quietThreadAtom(target))?.projection;
  const pendingRequests = useAtomValue(
    props.canOperateThread
      ? environmentThreadDetails.pendingRequestsAtom(target)
      : EMPTY_PENDING_REQUESTS_ATOM,
  );
  const sendingThreadKeys = useAtomValue(heldQueueSendingThreadKeysAtom);
  const setSendingThreadKeys = useAtomSet(heldQueueSendingThreadKeysAtom);
  const editing = useQueuedRunEdit(threadKey);
  const resumeQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const cancelRun = useAtomCommand(threadEnvironment.cancelQueuedRun, "remove queued message");
  const stopRetry = useAtomCommand(threadEnvironment.stopThreadQueueRetry, "stop retrying");
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  const setThreadSending = (key: string, active: boolean) => {
    setSendingThreadKeys((current) => {
      if (current.has(key) === active) return current;
      const next = new Set(current);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears optimistic sending flag on unmount or thread switch
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setSendingThreadKeys((current) => {
        if (!current.has(sendingKey)) return current;
        const next = new Set(current);
        next.delete(sendingKey);
        return next;
      });
    };
  }, [sendingKey, setSendingThreadKeys]);

  const { heldRuns } = splitQueuedRuns(workflow?.queuedRuns ?? []);
  const runtime = projection ? deriveThreadStructureRuntime(projection) : null;
  const resumableRunId = projection ? deriveResumableRunId(projection, runtime) : null;
  const usageLimitResetAt =
    props.usageLimitResetAt ??
    runtime?.usageLimitResetAt ??
    projection?.thread.limitRecovery?.resetAt ??
    null;
  const summary = deriveHeldQueueSummaryFromRuns({
    heldRuns,
    usageLimitResetAt,
  });

  if (summary === null || heldRuns.length === 0) return null;

  const isSending = sendingThreadKeys.has(sendingKey);
  const presentation = resolveHeldQueuePresentation({
    summary,
    isSending,
    nowMs,
    resolve: m,
  });
  const tone = heldQueueToneClasses(presentation.tone);
  const editBlockedReason = queuedRunEditBlockedReason(
    { openQuestionCount: pendingRequests?.userInputs.length ?? 0 },
    m,
  );
  const controlsDisabled =
    !props.canOperateThread || props.workspaceMissing || isSending || busyRunId !== null;
  const canSendAll = !controlsDisabled && (props.onResumeAll !== null || resumableRunId === null);
  const canSendOne =
    !controlsDisabled &&
    workflow?.canSendNow === true &&
    !(summary.reason === "usageLimit" && resumableRunId !== null);

  const handleSend = async (runId?: RunId) => {
    if (runId !== undefined ? !canSendOne : !canSendAll) return;
    if (busyRef.current) return;
    const activeKey = sendingKey;
    const isSendAll = runId === undefined;
    busyRef.current = true;
    if (isSendAll) setThreadSending(activeKey, true);
    else setBusyRunId(runId);
    void Haptics.selectionAsync();
    const runAction = async () => {
      if (isSendAll && props.onResumeAll) {
        await props.onResumeAll();
        return;
      }
      const result = await resumeQueue({
        ...target,
        input: isSendAll ? { threadId: props.threadId } : { threadId: props.threadId, runId },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          m(msg("Could not send held messages")),
          errorDisplayMessage(error, m) ?? m(msg("Try again.")),
        );
      }
    };
    await runAction().finally(() => {
      if (mountedRef.current) {
        busyRef.current = false;
        setBusyRunId(null);
      }
      if (isSendAll) setThreadSending(activeKey, false);
    });
  };

  const handleRemove = async (runId: RunId) => {
    if (!props.canOperateThread || isSending || busyRef.current) return;
    busyRef.current = true;
    setBusyRunId(runId);
    void Haptics.selectionAsync();
    await cancelRun(buildCancelQueuedRunCommand({ ...target, runId })).finally(() => {
      if (mountedRef.current) {
        busyRef.current = false;
        setBusyRunId(null);
      }
    });
  };

  const handleStopRetrying = async () => {
    if (!props.canOperateThread || busyRef.current) return;
    busyRef.current = true;
    void Haptics.selectionAsync();
    await stopRetry({ ...target, input: { threadId: props.threadId } }).finally(() => {
      if (mountedRef.current) busyRef.current = false;
    });
  };

  const retryClock =
    summary.retryAt == null ? null : formatRunClock(DateTime.makeUnsafe(summary.retryAt));

  const handleEdit = (entry: (typeof heldRuns)[number]) => {
    if (!props.canOperateThread || isSending || editBlockedReason !== null) return;
    if (entry.context?.guest !== undefined) return;
    void Haptics.selectionAsync();
    const shownThread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target))
      ?.projection.thread;
    beginQueuedRunEdit(
      threadKey,
      {
        runId: entry.run.id,
        messageId: entry.messageId,
        originalText: entry.text,
        modelSelection: entry.message?.followsThreadSelection
          ? (shownThread?.modelSelection ?? entry.run.modelSelection)
          : entry.run.modelSelection,
        ...(shownThread ? { modelPickBasis: threadModelSelection(shownThread) } : {}),
        followsThreadSelection: entry.message?.followsThreadSelection === true,
        existingAttachments: entry.attachments,
        ...(entry.context ? { context: entry.context } : {}),
      },
      makeQueuedRunsAtom({
        threadId: props.threadId,
        snapshot: threadEnvironment.snapshotAtom(props.environmentId),
        detailStatus: environmentThreadDetails.statusAtom(target),
        runs: Atom.make(
          (get) => get(environmentThreadDetails.quietThreadAtom(target))?.projection.runs ?? null,
        ),
      }),
    );
  };

  return (
    <View className="px-3 pb-2">
      <View className={cn("overflow-hidden rounded-2xl border border-dashed", tone.surface)}>
        <View className="flex-row items-center gap-2 px-3 py-2">
          <SymbolView
            name={heldQueueReasonSymbol(presentation.icon)}
            size={13}
            tintColorClassName={tone.iconTint}
            type="monochrome"
            weight="semibold"
          />
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            <Text className={cn("text-xs font-t3-bold", tone.text)} numberOfLines={1}>
              {gt({ context: "label for held unsent messages tray" })`Outbox`}
            </Text>
            <View className={cn("rounded-full px-1.5 py-0.5", tone.badgeBg)}>
              <Text className={cn("text-2xs font-t3-bold tabular-nums", tone.text)}>
                {presentation.count}
              </Text>
            </View>
            <Text
              className="min-w-0 flex-1 text-2xs text-foreground-muted"
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {presentation.waitAge
                ? `${presentation.reasonShort} · ${presentation.waitAge}`
                : presentation.reasonShort}
            </Text>
          </View>
          {presentation.showSecondarySend && props.canOperateThread && !props.workspaceMissing ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                presentation.isMulti
                  ? gt({ context: "verb, send all held outbox messages" })`Send all`
                  : gt({ context: "verb, send single held outbox message" })`Send`
              }
              disabled={!canSendAll}
              onPress={() => void handleSend()}
              className="rounded-full px-2 py-1 active:opacity-60 disabled:opacity-40"
            >
              <Text className="text-2xs font-t3-medium text-foreground-muted">
                {presentation.isMulti
                  ? gt({ context: "verb, send all held outbox messages" })`Send all`
                  : gt({ context: "verb, send single held outbox message" })`Send`}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={presentation.primaryLabel}
            disabled={
              presentation.primaryKind === "switchModel"
                ? !props.canOperateThread || isSending
                : !canSendAll
            }
            onPress={() => {
              if (presentation.primaryKind === "switchModel") {
                props.onSwitchModel();
              } else {
                void handleSend();
              }
            }}
            className={cn(
              "min-h-7 flex-row items-center justify-center rounded-full px-3 active:opacity-75 disabled:opacity-45",
              tone.pill,
            )}
          >
            <Text className={cn("text-xs font-t3-semibold", tone.pillText)}>
              {presentation.primaryLabel}
            </Text>
          </Pressable>
        </View>
        {retryClock !== null ? (
          <View className="flex-row items-center gap-1.5 px-3 pb-2">
            <SymbolView
              name="arrow.clockwise"
              size={11}
              tintColorClassName="text-foreground-muted"
              type="monochrome"
            />
            <Text
              className="min-w-0 flex-1 text-2xs tabular-nums text-foreground-muted"
              accessibilityLabel={gt`Sends again automatically at ${{ time: retryClock }}`}
              numberOfLines={1}
            >
              {retryClock}
            </Text>
            {props.canOperateThread ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt({
                  context: "verb, turn off the automatic retry of held outbox messages",
                })`Stop retrying`}
                disabled={isSending || busyRunId !== null}
                onPress={() => void handleStopRetrying()}
                className="rounded-full px-2 py-1 active:opacity-60 disabled:opacity-40"
              >
                <Text className="text-2xs font-t3-medium text-foreground-muted">
                  {gt({
                    context: "verb, turn off the automatic retry of held outbox messages",
                  })`Stop retrying`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={{ maxHeight: 220 }}
        >
          {heldRuns.map((entry) => {
            const isEditingRow = editing?.runId === entry.run.id;
            const trimmedText = queuedDisplayText(entry.text);
            const displayText =
              trimmedText.length > 0
                ? trimmedText
                : entry.attachments.length > 0
                  ? gt`Attachments`
                  : gt`Queued message`;
            const canEditRow =
              props.canOperateThread &&
              !isSending &&
              editBlockedReason === null &&
              entry.context?.guest === undefined;
            const clock = formatRunClock(entry.run.requestedAt);

            return (
              <View
                key={entry.run.id}
                className={cn(
                  "border-t border-dashed border-border px-3 py-2",
                  isEditingRow ? "bg-subtle/60" : undefined,
                )}
              >
                {entry.message ? (
                  <QueuedRunSender environmentId={props.environmentId} message={entry.message} />
                ) : null}
                <Text
                  className={cn(
                    "text-sm",
                    isEditingRow ? "text-foreground-muted" : "text-foreground",
                  )}
                  numberOfLines={2}
                >
                  {entry.context?.guest !== undefined ? (
                    <Text className="font-t3-medium text-adaptive-fuchsia-600-300">
                      {`${entry.context.guest.name}  `}
                    </Text>
                  ) : null}
                  {displayText}
                </Text>

                <View className="mt-1 flex-row items-center justify-between gap-2">
                  <View className="flex-row items-center gap-2">
                    {clock.length > 0 ? (
                      <Text className="text-2xs tabular-nums text-foreground-tertiary">
                        {clock}
                      </Text>
                    ) : null}
                    {entry.attachments.length > 0 ? (
                      <Text className="text-2xs tabular-nums text-foreground-muted">
                        {entry.attachments.length === 1
                          ? gt`1 attachment`
                          : gt`${{ count: entry.attachments.length }} attachments`}
                      </Text>
                    ) : null}
                  </View>

                  <View className="flex-row items-center gap-3">
                    {isSending ? (
                      <Text className={cn("text-2xs font-t3-medium", tone.text)}>
                        {gt({ context: "held outbox row state while sending" })`Pending`}
                      </Text>
                    ) : isEditingRow ? (
                      <>
                        <Text className="text-2xs font-t3-semibold text-primary">
                          {gt({
                            context: "status badge on the queued message being edited",
                          })`Editing`}
                        </Text>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Cancel editing queued message`}
                          hitSlop={6}
                          onPress={() => endQueuedRunEdit(threadKey)}
                          className="active:opacity-60"
                        >
                          <Text className="text-2xs font-t3-medium text-foreground-muted">
                            {gt`Cancel`}
                          </Text>
                        </Pressable>
                      </>
                    ) : (
                      <>
                        {heldRuns.length > 1 &&
                        props.canOperateThread &&
                        !props.workspaceMissing ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt`Send this held message`}
                            hitSlop={6}
                            disabled={!canSendOne}
                            onPress={() => void handleSend(entry.run.id)}
                            className="active:opacity-60 disabled:opacity-40"
                          >
                            <Text className="text-2xs font-t3-medium text-foreground-muted">
                              {gt({ context: "verb, send single held outbox message" })`Send`}
                            </Text>
                          </Pressable>
                        ) : null}
                        {canEditRow ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt({ context: "verb, menu action" })`Edit`}
                            hitSlop={6}
                            disabled={busyRunId !== null}
                            onPress={() => handleEdit(entry)}
                            className="active:opacity-60 disabled:opacity-40"
                          >
                            <Text className="text-2xs font-t3-medium text-foreground-muted">
                              {gt({ context: "verb, menu action" })`Edit`}
                            </Text>
                          </Pressable>
                        ) : null}
                        {props.canOperateThread ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt({ context: "verb, menu action" })`Remove`}
                            hitSlop={6}
                            disabled={busyRunId !== null}
                            onPress={() => void handleRemove(entry.run.id)}
                            className="active:opacity-60 disabled:opacity-40"
                          >
                            <Text className="text-2xs font-t3-medium text-danger-foreground">
                              {gt({ context: "verb, menu action" })`Remove`}
                            </Text>
                          </Pressable>
                        ) : null}
                      </>
                    )}
                  </View>
                </View>
              </View>
            );
          })}
        </ScrollView>
      </View>
    </View>
  );
}
