import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { onThreadUndo } from "~/hooks/showThreadUndoNotice";
import { topOfPinnedRunOrderKey } from "~/hooks/useThreadActions";
import { m } from "~/i18n/messages";
import { useServerConfigs } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  zenDrafts,
  zenHandOff,
  type ZenEffect,
  type ZenSendResult,
  type ZenSendStep,
  type ZenToast,
} from "./zenMachine";
import { openZenDraftStore } from "./zenDraftStore";
import { openZenOutboxStore } from "./zenOutboxStore";
import { dispatchZen, setZenRunner, useZenStore } from "./zenStore";

type Result = AtomCommandResult<unknown, unknown>;

/** A command's result as Zen's machine reads it; what it means is the machine's to decide. */
function resultOf(result: Result): ZenSendResult {
  if (result._tag !== "Failure") return { kind: "ok" };
  const error = squashAtomCommandFailure(result);
  return {
    kind: "failure",
    error,
    interrupted: isAtomCommandInterrupted(result),
    outcomeUnknown: isAtomCommandOutcomeUnknown(result),
    message: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
  };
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

const store = typeof window === "undefined" ? null : openZenOutboxStore();
const drafts = typeof window === "undefined" ? null : openZenDraftStore();
const STORE_BOUND_MS = 10_000;

// Changes reach the store one at a time, in the order the machine made them. Once one is refused,
// those already waiting behind it are refused too, so none lands ahead of it.
let storeQueue: Promise<void> = Promise.resolve();
let storeWaiting = 0;
let storeBroken = false;

function runStore(effect: Extract<ZenEffect, { type: "store" }>) {
  if (store === null) return;
  const outbox = store;
  storeWaiting += 1;
  storeQueue = storeQueue.then(async () => {
    try {
      if (storeBroken) {
        dispatchZen({ type: "store-failed", write: effect.write });
        return;
      }
      // A change that never ends counts as refused; its ops hold where they find what they
      // expect, so the retry of one that ran late after all changes nothing twice.
      const { entries, results, gone } = await Promise.race([
        outbox.transact(effect.ops),
        new Promise<never>((_, reject) =>
          window.setTimeout(() => reject(new Error("timed out")), STORE_BOUND_MS),
        ),
      ]);
      dispatchZen({ type: "stored", write: effect.write, entries, gone, results });
    } catch (error) {
      console.error("Zen could not store a change to its outbox.", error);
      storeBroken = true;
      dispatchZen({ type: "store-failed", write: effect.write });
    } finally {
      storeWaiting -= 1;
      if (storeWaiting === 0) storeBroken = false;
    }
  });
}

/** Runs what Zen's machine returns: commands, the shared outbox, toasts and the message box. */
export function ZenEffects() {
  const connected = useConnectedEnvironmentIds();
  const configs = useServerConfigs();
  // Each command goes as its own call; outbox steps repeat under their command ids.
  const options = { reportFailure: false } as const;
  const respondToInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, options);
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, options);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, options);
  const visit = useOrchestrationCommand(threadEnvironment.visit, options);
  const markUnread = useOrchestrationCommand(threadEnvironment.markUnread, options);
  const pin = useOrchestrationCommand(threadEnvironment.pin, options);
  const unpin = useOrchestrationCommand(threadEnvironment.unpin, options);
  const snooze = useOrchestrationCommand(threadEnvironment.snooze, options);
  const unsnooze = useOrchestrationCommand(threadEnvironment.unsnooze, options);
  const closeOpenItem = useAtomCommand(serverEnvironment.closeOpenItem, options);
  const reopenOpenItem = useAtomCommand(serverEnvironment.reopenOpenItem, options);
  const navigate = useNavigate();

  const openThreadAction = (threadRef: ScopedThreadRef) => ({
    children: m(msg("Open the thread")),
    onClick: () =>
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) }),
  });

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
      case "send-failed": {
        const notesKey = toast.notesKey;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              toast.what === "answer"
                ? m(msg("Failed to submit user input."))
                : toast.what === "decision"
                  ? m(msg("Failed to submit approval decision."))
                  : toast.what === "notes"
                    ? m(msg("Failed to send the pinned notes"))
                    : m(msg("Failed to send the message")),
            ...(toast.message === null ? {} : { description: toast.message }),
            ...(notesKey === null
              ? {}
              : {
                  actionProps: {
                    children: m(msg("Send again")),
                    onClick: () => dispatchZen({ type: "send-notes", key: notesKey }),
                  },
                }),
            data: { threadRef: toast.thread },
          }),
        );
        return;
      }
      case "undo-failed":
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not undo")),
            description: toast.message ?? m(msg("An error occurred.")),
            actionProps: openThreadAction(toast.thread),
            data: { threadRef: toast.thread },
          }),
        );
        return;
    }
  };

  /** One command; its result goes back to the machine as it came. */
  const send = async (step: ZenSendStep): Promise<Result> => {
    switch (step.kind) {
      case "respond":
        return respondToInput({
          environmentId: step.thread.environmentId,
          input: {
            commandId: step.commandId,
            threadId: step.thread.threadId,
            requestId: step.requestId,
            answers: step.answers,
            // The machine repeats it under the same command id; a lost socket fails this try fast.
            resendAfterSocketLoss: false,
          },
        });
      case "decide":
        return respondToApproval({
          environmentId: step.thread.environmentId,
          input: {
            commandId: step.commandId,
            threadId: step.thread.threadId,
            requestId: step.requestId,
            decision: step.decision,
            ...(step.feedback === null ? {} : { feedback: step.feedback }),
          },
        });
      case "message":
        return startTurn({
          environmentId: step.thread.environmentId,
          input: {
            commandId: step.commandId,
            threadId: step.thread.threadId,
            message: {
              messageId: step.messageId,
              role: "user",
              text: step.message.text,
              attachments: [],
            },
            runtimeMode: step.message.runtimeMode,
            interactionMode: step.message.interactionMode,
            dispatchMode: "auto",
            createdAt: new Date().toISOString(),
            resendAfterSocketLoss: false,
          },
        });
      case "snooze":
        return snooze({
          environmentId: step.thread.environmentId,
          input: {
            threadId: step.thread.threadId,
            snoozedUntil: step.until,
            commandId: step.commandId,
          },
        });
      case "unsnooze":
        ThreadUndo.invalidate("snooze", scopedThreadKey(step.thread));
        return unsnooze({
          environmentId: step.thread.environmentId,
          input: { threadId: step.thread.threadId, reason: "user" },
        });
      case "pin": {
        // Pinning clears a snooze and a settle, so their older undos would fight it.
        const key = scopedThreadKey(step.thread);
        for (const action of ["pin", "settle", "snooze"] as const)
          ThreadUndo.invalidate(action, key);
        const orderKey = topOfPinnedRunOrderKey();
        return pin({
          environmentId: step.thread.environmentId,
          input: {
            threadId: step.thread.threadId,
            commandId: step.commandId,
            ...(orderKey === undefined ? {} : { orderKey }),
          },
        });
      }
      case "unpin":
        return unpin({
          environmentId: step.thread.environmentId,
          input: { threadId: step.thread.threadId },
        });
      case "visit":
        return visit({
          environmentId: step.thread.environmentId,
          input: {
            commandId: step.commandId,
            threadId: step.thread.threadId,
            visitedAt: step.visitedAt,
          },
        });
      case "unread":
        return markUnread({
          environmentId: step.thread.environmentId,
          input: { threadId: step.thread.threadId },
        });
      case "close-item":
        return closeOpenItem({
          environmentId: step.environmentId,
          input: { itemId: step.itemId, resolution: "done" },
        });
      case "reopen-item":
        return reopenOpenItem({
          environmentId: step.environmentId,
          input: { itemId: step.itemId },
        });
    }
  };

  const run = useEffectEvent(async (effect: ZenEffect) => {
    switch (effect.type) {
      case "send":
        dispatchZen({ type: "sent", id: effect.id, result: resultOf(await send(effect.step)) });
        return;
      case "store":
        runStore(effect);
        return;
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

  const read = useEffectEvent(async () => {
    if (store === null) return;
    try {
      dispatchZen({ type: "stored", write: null, ...(await store.read()) });
    } catch (error) {
      console.error("Zen could not read its outbox.", error);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Zen's machine hands its sends and toasts to this runner, whatever screen is open
  useEffect(() => setZenRunner((effect) => void run(effect)), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- what waits goes out once its machine is connected and this window knows its config
  useEffect(
    () =>
      dispatchZen({
        type: "connected",
        environmentIds: new Set(connected),
        ready: new Set(connected.filter((environmentId) => configs.has(environmentId))),
      }),
    [connected, configs],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- every window of this browser shares the outbox; another's change is read as it lands
  useEffect(() => {
    void read();
    return store?.onChange(() => void read());
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a page closing with changes it has not stored hands them on, and the next page to open stores them
  useEffect(() => {
    if (store === null) return;
    const adopt = () => {
      for (const ops of store.takeHandOffs()) dispatchZen({ type: "adopt", ops });
    };
    const hide = () => store.handOff(zenHandOff(useZenStore.getState().machine));
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) adopt();
    };
    adopt();
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    const stop = store.onHandOff(adopt);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      stop();
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- what this tab typed and pinned outlives a reload in the tab's own storage
  useEffect(() => {
    if (drafts === null) return;
    const saved = drafts.read();
    if (saved !== null) dispatchZen({ type: "drafts", saved });
    let last = useZenStore.getState().machine;
    const stop = useZenStore.subscribe(({ machine }) => {
      const same = (key: "dock" | "pins" | "drafts" | "commands") => machine[key] === last[key];
      if (same("dock") && same("pins") && same("drafts") && same("commands")) return;
      last = machine;
      drafts.save(zenDrafts(machine));
    });
    window.addEventListener("pagehide", drafts.flush);
    return () => {
      stop();
      window.removeEventListener("pagehide", drafts.flush);
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an undone snooze brings its item back, though the server's list may never have dropped it
  useEffect(() => onThreadUndo((thread) => dispatchZen({ type: "thread-undone", thread })), []);

  return null;
}
