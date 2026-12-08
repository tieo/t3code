import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/state/thread-outbox";
import { sendApprovalFeedback } from "@t3tools/client-runtime/state/thread-requests";
import { CommandId, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { onThreadUndo } from "~/hooks/showThreadUndoNotice";
import { useThreadActions } from "~/hooks/useThreadActions";
import { m } from "~/i18n/messages";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ZenEffect, ZenOutcome, ZenToast } from "./zenMachine";
import { isZenOutboxStorageKey } from "./zenOutbox";
import { dispatchZen, setZenRunner } from "./zenStore";

type Result = AtomCommandResult<unknown, unknown>;

const errorText = (result: Parameters<typeof squashAtomCommandFailure>[0]) =>
  thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred."));

/**
 * How a send ended. Interrupted, lost with the socket or timed out, it may have landed; an outbox
 * entry also counts a failure its outbox retries as one that may have landed.
 */
function outcomeOf(result: Result, outbox: boolean): ZenOutcome {
  if (result._tag !== "Failure") return "ok";
  if (isAtomCommandInterrupted(result) || isAtomCommandOutcomeUnknown(result)) return "unknown";
  if (outbox && shouldRetryThreadOutboxDelivery(squashAtomCommandFailure(result))) return "unknown";
  return "refused";
}

// One timer for the earliest time the machine asked to look again; later asks wait for it.
let wakeAt: number | null = null;
let wakeTimer: number | undefined;
function wake(at: number) {
  if (wakeAt !== null && wakeAt <= at) return;
  window.clearTimeout(wakeTimer);
  wakeAt = at;
  wakeTimer = window.setTimeout(
    () => {
      wakeAt = null;
      dispatchZen({ type: "tick" });
    },
    Math.max(0, at - Date.now()),
  );
}

/** Runs what Zen's machine returns: sends, toasts and the thread's message box, whatever screen is open. */
export function ZenEffects() {
  const connected = useConnectedEnvironmentIds();
  const respondToInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const visit = useOrchestrationCommand(threadEnvironment.visit, { reportFailure: false });
  const markUnread = useOrchestrationCommand(threadEnvironment.markUnread, {
    reportFailure: false,
  });
  const closeOpenItem = useAtomCommand(serverEnvironment.closeOpenItem, { reportFailure: false });
  const reopenOpenItem = useAtomCommand(serverEnvironment.reopenOpenItem, {
    reportFailure: false,
  });
  const { snoozeThread, pinThread, unpinThread } = useThreadActions();
  const navigate = useNavigate();

  const openThreadAction = (threadRef: ScopedThreadRef) => ({
    children: m(msg("Open the thread")),
    onClick: () =>
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) }),
  });

  /** A failed send of the user's, unless it was only interrupted. */
  const reportFailure = (
    title: string,
    result: Result,
    threadRef: ScopedThreadRef,
    action?: { children: string; onClick: () => void },
  ) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: errorText(result),
        ...(action === undefined ? {} : { actionProps: action }),
        data: { threadRef },
      }),
    );
  };

  const showToast = (toast: ZenToast) => {
    switch (toast.kind) {
      case "lost":
        toastManager.add({
          type: "error",
          title: m(msg("An answer given offline could not be sent")),
          description: m(msg("Another window sent its own answer first.")),
        });
        return;
      case "store-failed":
        console.error("Zen could not store its outbox on this device; it is kept in this window.");
        toastManager.add({
          type: "warning",
          title: m(msg("This device could not store what waits to be sent")),
          description: m(
            msg("It stays in this window and goes out from here. Keep the window open."),
          ),
        });
        return;
      case "unchanged":
        toastManager.add({
          type: "error",
          title: m(msg("Could not change what waits to be sent")),
          description: m(msg("This device cannot store changes right now. Try again in a moment.")),
        });
        return;
      case "unsent":
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              toast.entry === "answer"
                ? m(msg("An answer given offline could not be sent"))
                : m(msg("A message written offline could not be sent")),
            description: toast.message ?? m(msg("An error occurred.")),
            ...(toast.kept ? { actionProps: openThreadAction(toast.thread) } : {}),
            data: { threadRef: toast.thread },
          }),
        );
        return;
      case "pins-moved":
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Pinned notes were not sent")),
            description: m(msg("Their request ended. They are in the thread's message box.")),
            actionProps: openThreadAction(toast.thread),
            data: { threadRef: toast.thread },
          }),
        );
        return;
    }
  };

  const run = useEffectEvent(async (effect: ZenEffect) => {
    const settle = (commandId: string, result: Result, outbox: boolean, notesSent?: boolean) =>
      dispatchZen({
        type: "settled",
        commandId,
        outcome: outcomeOf(result, outbox),
        message: result._tag === "Failure" ? errorText(result) : null,
        ...(notesSent === undefined ? {} : { notesSent }),
      });
    switch (effect.type) {
      case "respond": {
        const result = await respondToInput({
          environmentId: effect.thread.environmentId,
          input: {
            commandId: effect.commandId,
            threadId: effect.thread.threadId,
            requestId: effect.requestId,
            answers: effect.answers,
            // The outbox retries with the same command id; a lost socket fails this try fast.
            ...(effect.outbox ? { resendAfterSocketLoss: false } : {}),
          },
        });
        if (!effect.outbox)
          reportFailure(m(msg("Failed to submit user input.")), result, effect.thread);
        settle(effect.commandId, result, effect.outbox);
        return;
      }
      case "decide": {
        const result = await respondToApproval({
          environmentId: effect.thread.environmentId,
          input: {
            commandId: effect.commandId,
            threadId: effect.thread.threadId,
            requestId: effect.requestId,
            decision: effect.decision,
          },
        });
        reportFailure(m(msg("Failed to submit approval decision.")), result, effect.thread);
        settle(effect.commandId, result, false);
        return;
      }
      case "feedback": {
        let last: Result | undefined;
        const sent = await sendApprovalFeedback(
          effect.approval,
          effect.text,
          async (requestId, decision, feedback) => {
            last = await respondToApproval({
              environmentId: effect.thread.environmentId,
              input: {
                commandId: effect.commandId,
                threadId: effect.thread.threadId,
                requestId,
                decision,
                ...(feedback === undefined ? {} : { feedback }),
              },
            });
            return last;
          },
        );
        if (!sent && last === undefined) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: m(msg("Failed to submit approval decision.")),
              data: { threadRef: effect.thread },
            }),
          );
          dispatchZen({ type: "settled", commandId: effect.commandId, outcome: "refused" });
          return;
        }
        if (last !== undefined) {
          reportFailure(m(msg("Failed to submit approval decision.")), last, effect.thread);
          settle(effect.commandId, last, false);
        }
        return;
      }
      case "message": {
        const result = await startTurn({
          environmentId: effect.thread.environmentId,
          input: {
            commandId: effect.commandId,
            threadId: effect.thread.threadId,
            message: {
              messageId: effect.messageId,
              role: "user",
              text: effect.message.text,
              attachments: [],
            },
            runtimeMode: effect.message.runtimeMode,
            interactionMode: effect.message.interactionMode,
            dispatchMode: "auto",
            createdAt: new Date().toISOString(),
            ...(effect.outbox ? { resendAfterSocketLoss: false } : {}),
          },
        });
        const notesKey = effect.notesKey;
        if (notesKey !== null)
          reportFailure(m(msg("Failed to send the pinned notes")), result, effect.thread, {
            children: m(msg("Send again")),
            onClick: () => dispatchZen({ type: "send-notes", key: notesKey }),
          });
        else if (!effect.outbox)
          reportFailure(m(msg("Failed to send the message")), result, effect.thread);
        settle(effect.commandId, result, effect.outbox);
        return;
      }
      case "snooze": {
        const result = await snoozeThread(effect.thread, effect.until, {
          commandId: effect.commandId,
        });
        settle(effect.commandId, result, true);
        return;
      }
      case "read": {
        const threadRef = effect.thread;
        // Each step goes under a command id made from the entry's, so a send that goes again is
        // recognized by the machine for every step that already landed.
        const stepId = (step: string) => CommandId.make(`${effect.commandId}:${step}`);
        // Pinned notes go out first, so notes that fail keep the item open with its pins.
        if (effect.notes !== null) {
          const result = await startTurn({
            environmentId: threadRef.environmentId,
            input: {
              commandId: stepId("notes"),
              threadId: threadRef.threadId,
              message: {
                messageId: effect.notes.messageId,
                role: "user",
                text: effect.notes.text,
                attachments: [],
              },
              runtimeMode: effect.notes.runtimeMode,
              interactionMode: effect.notes.interactionMode,
              dispatchMode: "auto",
              createdAt: new Date().toISOString(),
              resendAfterSocketLoss: false,
            },
          });
          if (result._tag === "Failure") {
            settle(effect.commandId, result, true, false);
            return;
          }
        }
        const steps: Array<() => Promise<Result>> = [];
        if (effect.keep) steps.push(() => pinThread(threadRef, { commandId: effect.commandId }));
        const readAt = effect.readAt;
        if (readAt !== null)
          steps.push(() =>
            visit({
              environmentId: threadRef.environmentId,
              input: {
                commandId: stepId("visit"),
                threadId: threadRef.threadId,
                visitedAt: readAt,
              },
            }),
          );
        for (const openItem of effect.openItems)
          steps.push(() =>
            closeOpenItem({
              environmentId: openItem.environmentId,
              input: { itemId: openItem.itemId, resolution: "done" },
            }),
          );
        for (const step of steps) {
          const result = await step();
          if (result._tag === "Failure") {
            settle(effect.commandId, result, true, effect.notes !== null);
            return;
          }
        }
        dispatchZen({ type: "settled", commandId: effect.commandId, outcome: "ok" });
        return;
      }
      case "reopen": {
        const threadRef = effect.item.thread;
        if (effect.keep) await unpinThread(threadRef);
        if (effect.item.kind === "reply") {
          const result = await markUnread({
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId },
          });
          reportFailure(m(msg("Failed to mark the thread unread")), result, threadRef);
        }
        for (const openItem of effect.item.openItems) {
          const result = await reopenOpenItem({
            environmentId: openItem.environmentId,
            input: { itemId: openItem.itemId },
          });
          reportFailure(m(msg("Failed to reopen the request")), result, threadRef);
        }
        return;
      }
      case "composer": {
        const threadRef = scopeThreadRef(effect.thread.environmentId, effect.thread.threadId);
        const before = readComposerDraftPrompt(threadRef)?.trim() ?? "";
        useComposerDraftStore
          .getState()
          .setPrompt(threadRef, before.length > 0 ? `${before}\n\n${effect.text}` : effect.text);
        return;
      }
      case "toast":
        showToast(effect.toast);
        return;
      case "wake":
        wake(effect.at);
        return;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Zen's machine hands its sends and toasts to this runner, whatever screen is open
  useEffect(() => setZenRunner((effect) => void run(effect)), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- what waits to be sent goes out as each machine connects
  useEffect(
    () => dispatchZen({ type: "connected", environmentIds: new Set(connected) }),
    [connected],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- other windows of this device share the outbox through storage
  useEffect(() => {
    const listener = (event: StorageEvent) => {
      if (isZenOutboxStorageKey(event.key)) dispatchZen({ type: "storage" });
    };
    window.addEventListener("storage", listener);
    return () => window.removeEventListener("storage", listener);
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an undone snooze brings its item back, though the server's list may never have dropped it
  useEffect(() => onThreadUndo((thread) => dispatchZen({ type: "thread-undone", thread })), []);

  return null;
}
