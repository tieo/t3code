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

const SEND_REPEAT_STOP_GUARD_MS = 500;
// Wider than the jitter of a double click or double tap, narrower than the button Stop appears in.
const SEND_REPEAT_STOP_GUARD_DISTANCE = 10;

export interface ComposerPress {
  readonly at: number;
  readonly x: number;
  readonly y: number;
  /** The input that pressed, such as mouse, pen or touch. */
  readonly source: string | null;
}

/**
 * Stop takes Send's place once the draft is sent. A press on it repeats the send when the same
 * input lands in the same spot this soon after; any other press was aimed at Stop.
 */
export function stopPressRepeatsSend(send: ComposerPress, stop: ComposerPress): boolean {
  return (
    stop.at - send.at < SEND_REPEAT_STOP_GUARD_MS &&
    stop.source === send.source &&
    Math.hypot(stop.x - send.x, stop.y - send.y) <= SEND_REPEAT_STOP_GUARD_DISTANCE
  );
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
 * True when the thread's runtime is wedged or seat/network-blocked so a send
 * would sit behind a run that cannot take it. Busy alone uses steer/queue.
 */
export function threadNeedsBackup(
  shell: EnvironmentThreadShell | null | undefined,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
) {
  const runtime = shell?.runtime;
  if (runtime?.status === "starting" && shell) {
    // Match EffectWorker's outer start timeout using this run's own start time.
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

/** Prefix on backup copies so anyone opening the inbox sees it is held mail, not a prompt. */
const HELD_MAIL_HEADER =
  "Held mail for the linked thread: hold it and forward it there. Do not answer it.";

/**
 * Falls back to other connected environments' declared backup inboxes when the
 * source environment is unreachable before its config loaded.
 */
export function resolveDeclaredBackupInboxes(
  sourceInboxes: readonly ScopedThreadRef[] | undefined,
  fallbackLists: Iterable<readonly ScopedThreadRef[] | undefined>,
): readonly ScopedThreadRef[] {
  if (sourceInboxes && sourceInboxes.length > 0) return sourceInboxes;
  const seen = new Set<string>();
  const merged: ScopedThreadRef[] = [];
  for (const list of fallbackLists) {
    for (const ref of list ?? []) {
      const key = `${ref.environmentId}:${ref.threadId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(ref);
    }
  }
  return merged;
}

/**
 * Pick a declared, reciprocal backup inbox on another environment to hold a copy
 * while the original thread cannot take the message.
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
