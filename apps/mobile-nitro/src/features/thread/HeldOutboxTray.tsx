import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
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
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  canResumeThread,
  deriveResumableRunId,
  deriveThreadRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerFileLinksToPlainText,
  restoreTrailingTokenSpace,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  beginQueuedRunEdit,
  endQueuedRunEdit,
  removeQueuedRun,
  resumeQueue,
  stopQueueRetry,
  useQueuedRunEdit,
} from "../../state/threadRun.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme, type Theme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { openModelPicker } from "../modelPicker/ModelPicker.tsx";
import { loadComposerDraft } from "./Composer.tsx";

export function heldQueueIconName(icon: HeldQueueReasonIcon): string {
  switch (icon) {
    case "rotate-ccw":
      return "arrow.clockwise";
    case "circle-stop":
      return "stop.fill";
    case "triangle-alert":
      return "exclamationmark.triangle";
    case "gauge":
      return "clock";
    case "loader":
      return "arrow.clockwise";
    case "inbox":
      return "tray.and.arrow.up";
  }
}

export function heldQueueToneColors(theme: Theme, tone: HeldQueueTone) {
  switch (tone) {
    case "error":
      return {
        background: theme.dangerBackground,
        border: theme.dangerBorder,
        accent: theme.danger,
        pillBackground: theme.danger,
        pillForeground: theme.screen,
      };
    case "info":
      return {
        background: theme.card,
        border: theme.working,
        accent: theme.working,
        pillBackground: theme.working,
        pillForeground: theme.screen,
      };
    case "warning":
      return {
        background: theme.warningBackground,
        border: theme.warningBorder,
        accent: theme.warningForeground,
        pillBackground: theme.warningForeground,
        pillForeground: theme.screen,
      };
  }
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

function formatRunClock(dateTime: DateTime.Utc): string {
  const date = new Date(DateTime.toEpochMillis(dateTime));
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function HeldOutboxTray(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly usageLimitResetAt?: string | null;
  readonly canOperate: boolean;
  readonly workspaceMissing: boolean;
  readonly onResumeAll?: (() => Promise<AtomCommandResult<unknown, unknown> | null>) | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const nowMinute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const target = { environmentId: props.environmentId, threadId: props.threadId };
  const sendingKey = heldQueueThreadKey(props.environmentId, props.threadId);
  const thread = useAtomValue(environmentThreadDetails.threadAtom(target));
  const workflow = useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  const sendingThreadKeys = useAtomValue(heldQueueSendingThreadKeysAtom);
  const setSendingThreadKeys = useAtomSet(heldQueueSendingThreadKeysAtom);
  const editing = useQueuedRunEdit(target);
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
  const runtime = thread ? deriveThreadRuntime(thread.projection) : null;
  const resumableRunId = thread ? deriveResumableRunId(thread.projection, runtime) : null;
  const usageLimitResetAt =
    props.usageLimitResetAt ??
    runtime?.usageLimitResetAt ??
    thread?.projection.thread.limitRecovery?.resetAt ??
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
  const colors = heldQueueToneColors(theme, presentation.tone);
  const editBlockedReason = queuedRunEditBlockedReason(
    { openQuestionCount: pendingRequests?.userInputs.length ?? 0 },
    m,
  );
  const controlsDisabled =
    !props.canOperate || props.workspaceMissing || isSending || busyRunId !== null;
  const canSendAll =
    !controlsDisabled &&
    thread !== null &&
    canResumeThread(thread.projection, resumableRunId, true);
  const canSendOne =
    !controlsDisabled &&
    workflow?.canSendNow === true &&
    !(summary.reason === "usageLimit" && resumableRunId !== null);

  const handleSend = async (runId?: RunId) => {
    const isSendAll = runId === undefined;
    if (isSendAll ? !canSendAll : !canSendOne) return;
    if (busyRef.current) return;
    const activeKey = sendingKey;
    busyRef.current = true;
    if (isSendAll) setThreadSending(activeKey, true);
    else setBusyRunId(runId);
    try {
      const result =
        isSendAll && props.onResumeAll
          ? await props.onResumeAll()
          : await resumeQueue(target, runId);
      if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        showAlert(
          mNow(msg("Could not send held messages")),
          errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")),
        );
      }
    } finally {
      if (mountedRef.current) {
        busyRef.current = false;
        setBusyRunId(null);
      }
      if (isSendAll) setThreadSending(activeKey, false);
    }
  };

  const handleRemove = async (runId: RunId) => {
    if (!props.canOperate || isSending || busyRef.current) return;
    busyRef.current = true;
    setBusyRunId(runId);
    try {
      await removeQueuedRun(target, runId);
    } finally {
      if (mountedRef.current) {
        busyRef.current = false;
        setBusyRunId(null);
      }
    }
  };

  const handleStopRetrying = async () => {
    if (!props.canOperate || busyRef.current) return;
    busyRef.current = true;
    try {
      const result = await stopQueueRetry(target);
      if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        showAlert(
          mNow(msg("Could not stop retrying")),
          errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")),
        );
      }
    } finally {
      if (mountedRef.current) busyRef.current = false;
    }
  };

  const retryClock =
    summary.retryAt == null ? null : formatRunClock(DateTime.makeUnsafe(summary.retryAt));

  const handleEdit = (entry: (typeof heldRuns)[number]) => {
    if (!props.canOperate || isSending || editBlockedReason !== null) return;
    if (entry.context?.guest !== undefined) return;
    const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target));
    const followsThreadSelection = entry.message?.followsThreadSelection === true;
    const originalText = restoreTrailingTokenSpace(
      stripAttachmentOnlyBootstrapPrompt(entry.text),
      (text) => [
        ...collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
        ...collectComposerModelMentions(text).filter((mention) =>
          /\s/u.test(text[mention.end] ?? ""),
        ),
      ],
    );
    beginQueuedRunEdit(target, {
      runId: entry.run.id,
      messageId: entry.messageId,
      originalText,
      existingAttachments: entry.attachments,
      followsThreadSelection,
      modelSelection: followsThreadSelection
        ? (thread?.projection.thread.modelSelection ?? entry.run.modelSelection)
        : entry.run.modelSelection,
    });
    loadComposerDraft(target, originalText);
  };

  const reasonSummary = presentation.waitAge
    ? `${presentation.reasonShort} · ${presentation.waitAge}`
    : presentation.reasonShort;

  return (
    <View layout={{ paddingLeft: 12, paddingRight: 12, paddingBottom: 8 }}>
      <View
        style={{
          background: colors.background,
          borderColor: colors.border,
          cornerRadius: 16,
        }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 10,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Icon name={heldQueueIconName(presentation.icon)} size={13} color={colors.accent} />
          <Text fontSize={12} fontWeight="bold" color={colors.accent} numberOfLines={1}>
            {m(msg({ context: "label for held unsent messages tray" })`Outbox`)}
          </Text>
          <Text fontSize={11} fontWeight="bold" color={colors.accent}>
            {String(presentation.count)}
          </Text>
          <Text fontSize={11} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
            {reasonSummary}
          </Text>
          {presentation.showSecondarySend && props.canOperate && !props.workspaceMissing ? (
            <Pressable
              onPress={() => {
                if (canSendAll) void handleSend();
              }}
              layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 4, paddingBottom: 4 }}
              style={{ opacity: canSendAll ? 1 : 0.45 }}
            >
              <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                {presentation.isMulti
                  ? m(msg({ context: "verb, send all held outbox messages" })`Send all`)
                  : m(msg({ context: "verb, send single held outbox message" })`Send`)}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => {
              if (presentation.primaryKind === "switchModel") {
                if (props.canOperate && !isSending) openModelPicker(target);
              } else if (canSendAll) {
                void handleSend();
              }
            }}
            layout={{
              minHeight: 28,
              paddingLeft: 12,
              paddingRight: 12,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{
              background: colors.pillBackground,
              cornerRadius: 14,
              opacity: (
                presentation.primaryKind === "switchModel"
                  ? !props.canOperate || isSending
                  : !canSendAll
              )
                ? 0.45
                : 1,
            }}
          >
            <Text fontSize={12} fontWeight="semibold" color={colors.pillForeground}>
              {presentation.primaryLabel}
            </Text>
          </Pressable>
        </View>
        {retryClock !== null ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: 12,
              paddingRight: 10,
              paddingBottom: 8,
            }}
          >
            <Icon name="arrow.clockwise" size={11} color={theme.muted} />
            <Text fontSize={11} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
              {retryClock}
            </Text>
            {props.canOperate ? (
              <Pressable
                onPress={() => {
                  if (!isSending && busyRunId === null) void handleStopRetrying();
                }}
                layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 4, paddingBottom: 4 }}
                style={{ opacity: isSending || busyRunId !== null ? 0.45 : 1 }}
              >
                <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                  {m(
                    msg({
                      context: "verb, turn off the automatic retry of held outbox messages",
                    })`Stop retrying`,
                  )}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <ScrollView
          contentInsetAdjustmentBehavior="never"
          isNestedScrollingEnabled
          layout={{ flex: undefined, maxHeight: 220 }}
        >
          <ScrollViewContent layout={{ flexDirection: "column" }}>
            {heldRuns.map((entry) => {
              const isEditingRow = editing?.runId === entry.run.id;
              const displayText =
                queuedDisplayText(entry.text) ||
                (entry.attachments.length > 0 ? m(msg("Attachments")) : m(msg("Queued message")));
              const canEditRow =
                props.canOperate &&
                !isSending &&
                editBlockedReason === null &&
                entry.context?.guest === undefined;
              const clock = formatRunClock(entry.run.requestedAt);
              const messagePresentation = entry.message
                ? resolveUserMessagePresentation(entry.message)
                : null;
              const senderLabel =
                messagePresentation?.attribution === "automation"
                  ? m(msg("Automation"))
                  : messagePresentation?.attribution === "agent"
                    ? entry.message?.linkedSender?.title.trim() || m(msg("Agent"))
                    : messagePresentation?.attribution === "t3code"
                      ? m(msg("Sent by T3 Code"))
                      : null;

              return (
                <View key={entry.run.id}>
                  <View layout={{ height: 1 }} style={{ background: theme.separator }} />
                  <View
                    layout={{
                      paddingLeft: 12,
                      paddingRight: 12,
                      paddingTop: 8,
                      paddingBottom: 8,
                      gap: 4,
                    }}
                    style={isEditingRow ? { background: theme.subtle } : undefined}
                  >
                    {senderLabel !== null ? (
                      <Text fontSize={11} fontWeight="medium" color={theme.muted} numberOfLines={1}>
                        {senderLabel}
                      </Text>
                    ) : null}
                    <Text
                      fontSize={13}
                      color={isEditingRow ? theme.muted : theme.foreground}
                      numberOfLines={2}
                    >
                      {entry.context?.guest !== undefined
                        ? `${entry.context.guest.name}  ${displayText}`
                        : displayText}
                    </Text>

                    <View
                      layout={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        {clock.length > 0 ? (
                          <Text fontSize={11} color={theme.tertiary}>
                            {clock}
                          </Text>
                        ) : null}
                        {entry.attachments.length > 0 ? (
                          <Text fontSize={11} color={theme.muted}>
                            {entry.attachments.length === 1
                              ? m(msg("1 attachment"))
                              : m(msg`${{ count: entry.attachments.length }} attachments`)}
                          </Text>
                        ) : null}
                      </View>

                      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                        {isSending ? (
                          <Text fontSize={11} fontWeight="medium" color={colors.accent}>
                            {m(msg({ context: "held outbox row state while sending" })`Pending`)}
                          </Text>
                        ) : isEditingRow ? (
                          <>
                            <Text fontSize={11} fontWeight="semibold" color={theme.primaryText}>
                              {m(
                                msg({
                                  context: "status badge on the queued message being edited",
                                })`Editing`,
                              )}
                            </Text>
                            <Pressable onPress={() => endQueuedRunEdit(target)}>
                              <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                                {m(msg("Cancel"))}
                              </Text>
                            </Pressable>
                          </>
                        ) : (
                          <>
                            {heldRuns.length > 1 && props.canOperate && !props.workspaceMissing ? (
                              <Pressable
                                onPress={() => {
                                  if (canSendOne) void handleSend(entry.run.id);
                                }}
                                style={{ opacity: canSendOne ? 1 : 0.45 }}
                              >
                                <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                                  {m(
                                    msg({ context: "verb, send single held outbox message" })`Send`,
                                  )}
                                </Text>
                              </Pressable>
                            ) : null}
                            {canEditRow ? (
                              <Pressable
                                onPress={() => {
                                  if (busyRunId === null) handleEdit(entry);
                                }}
                                style={{ opacity: busyRunId !== null ? 0.45 : 1 }}
                              >
                                <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                                  {m(msg({ context: "verb, menu action" })`Edit`)}
                                </Text>
                              </Pressable>
                            ) : null}
                            {props.canOperate ? (
                              <Pressable
                                onPress={() => {
                                  if (busyRunId === null) void handleRemove(entry.run.id);
                                }}
                                style={{ opacity: busyRunId !== null ? 0.45 : 1 }}
                              >
                                <Text fontSize={11} fontWeight="medium" color={theme.danger}>
                                  {m(msg({ context: "verb, menu action" })`Remove`)}
                                </Text>
                              </Pressable>
                            ) : null}
                          </>
                        )}
                      </View>
                    </View>
                  </View>
                </View>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      </View>
    </View>
  );
}
