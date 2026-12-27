import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export const FORK_UNAVAILABLE = msg("Cannot fork from the last response.");

/** History can load after navigation or another edit. Only consume the original command. */
export type ForkLatest = (consumeCommand: () => boolean) => Promise<void>;

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;

export function resolveComposerDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  /** False while the active turn cannot take steering input, such as an explicit /compact. */
  readonly canSteer?: boolean;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  if (input.canSteer === false) return "queue";
  const defaultAction = input.activeTurnDefault ?? "steer";
  if (input.alternateModifier) return defaultAction === "queue" ? "steer" : "queue";
  return defaultAction;
}

// Automatic compaction takes steers only where the provider says a steer leaves it running.
export function compactionBlocksSteering(input: {
  readonly compactCommandIsActive: boolean;
  readonly compactionRunning: boolean;
  readonly steersDuringCompaction: boolean;
  readonly run: { readonly userMessageId: string } | undefined;
  readonly messages:
    | ReadonlyArray<{
        readonly id: string;
        readonly text: string;
        readonly attachments?: ReadonlyArray<unknown>;
      }>
    | undefined;
}): boolean {
  if (input.compactCommandIsActive) return true;
  if (!input.compactionRunning) return false;
  if (!input.steersDuringCompaction) return true;
  if (input.run === undefined) return false;
  const message = input.messages?.find((message) => message.id === input.run?.userMessageId);
  return (
    (message?.attachments?.length ?? 0) === 0 &&
    /^\/compact(?:\s|$)/i.test(message?.text.trim() ?? "")
  );
}

export function alternateComposerDispatchAction(
  activeTurnDefault?: ActiveTurnComposerAction,
): ActiveTurnComposerAction {
  return resolveComposerDispatchMode({
    running: true,
    alternateModifier: true,
    ...(activeTurnDefault === undefined ? {} : { activeTurnDefault }),
  }) as ActiveTurnComposerAction;
}

/** The composer runs these drafts itself, so they never queue for or steer a running turn. */
export function composerRunsDraftLocally(input: {
  readonly text: string;
  /** The text a send reads commands from, when it strips more than `text`. */
  readonly commandText?: string;
  readonly holdsOnlyText: boolean;
  readonly sideChat: boolean;
  readonly usageLimits: boolean;
  readonly codexFeedback: boolean;
  readonly freshSession: boolean;
  readonly fork: boolean;
}): boolean {
  if (input.sideChat && parseSideChatCommand(input.text) !== null) return true;
  if (!input.holdsOnlyText) return false;
  const commandText = input.commandText ?? input.text;
  return (
    (input.usageLimits && isUsageLimitsCommand(input.text)) ||
    (input.codexFeedback && parseCodexFeedbackCommand(commandText) !== null) ||
    (input.fork && isForkComposerCommand(commandText)) ||
    (input.freshSession && isClearComposerCommand(commandText))
  );
}

/**
 * A thread needs its backup when its runtime is wedged or seat/network-blocked:
 * a send there would sit unsent behind a run that cannot take it. Busy alone is
 * not enough; steering and queueing handle a merely busy thread.
 */
export function threadNeedsBackup(
  shell: EnvironmentThreadShell | null | undefined,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
) {
  const runtime = shell?.runtime;
  if (runtime?.status === "starting" && shell) {
    // Match EffectWorker's outer start timeout. Activity time can include an earlier
    // turn continued by a wake, so use only this run or a shell that stopped changing.
    const started =
      shell.latestRun?.runId === runtime.activeRunId
        ? (shell.latestRun.startedAt ?? runtime.updatedAt)
        : runtime.updatedAt;
    return now - Date.parse(started) >= 150_000;
  }
  return (
    runtime?.status === "failed" &&
    runtime.providerInstanceId === shell?.modelSelection.instanceId &&
    (runtime.lastErrorClass === "seat_unavailable" ||
      runtime.lastErrorClass === "network" ||
      runtime.lastErrorClass === "transport_error" ||
      (runtime.lastErrorClass === "usage_limit" &&
        runtime.usageLimitResetAt != null &&
        Date.parse(runtime.usageLimitResetAt) > now))
  );
}

export const HELD_MAIL_HEADER = msg(
  "Held mail for the linked thread: hold it and forward it there. Do not answer it.",
);

/**
 * Pick the declared backup inbox for a message whose own thread cannot take it.
 * The inbox must list itself back, be readable and idle enough to hold mail,
 * and live on another environment. The caller deposits the returned text as a
 * held (explicitly queued) message there; it must never start a turn that
 * answers it, and the original send stays queued for its own thread so the
 * message forwards there on reconnect.
 */
export function backupComposerMessage(input: {
  readonly source: ScopedThreadRef;
  readonly text: string;
  readonly inboxes: readonly ScopedThreadRef[] | undefined;
  readonly read: (ref: ScopedThreadRef) => {
    readonly inboxes: readonly ScopedThreadRef[] | undefined;
    readonly shell: EnvironmentThreadShell | null;
    readonly label: string;
  } | null;
  readonly now?: number;
}) {
  if (!input.text.trim() || input.text.trimStart().startsWith("/")) return null;
  for (const ref of input.inboxes ?? []) {
    if (ref.environmentId === input.source.environmentId) continue;
    const target = input.read(ref);
    const shell = target?.shell;
    if (
      !shell ||
      threadNeedsBackup(shell, input.now) ||
      shell.archivedAt !== null ||
      shell.handoff !== null ||
      shell.hasPendingApprovals ||
      shell.hasPendingUserInput ||
      shell.environmentId !== ref.environmentId ||
      shell.id !== ref.threadId ||
      !target.inboxes?.some(
        (entry) => entry.environmentId === ref.environmentId && entry.threadId === ref.threadId,
      )
    )
      continue;
    return {
      ref,
      shell,
      destination: `${target.label} / ${shell.title}`,
      text: `${HELD_MAIL_HEADER}\n\n${formatThreadLink(input.source)}\n\n${input.text}`,
    };
  }
  return null;
}
