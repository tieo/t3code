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
import { mSource, msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { onThreadUndo } from "~/hooks/showThreadUndoNotice";
import { topOfPinnedRunOrderKey } from "~/hooks/useThreadActions";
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
  zenThreadInfo,
  type ZenEffect,
  type ZenSendResult,
  type ZenSendStep,
  type ZenThreadInfo,
  type ZenToast,
} from "./zenMachine";
import { useZenNow, useZenQueue } from "./useZenQueue";
import { openZenDraftStore } from "./zenDraftStore";
import { openZenOutboxStore } from "./zenOutboxStore";
import { dispatchZen, setZenRunner, useZenStore, ZEN_OFFLINE } from "./zenStore";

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
    message: thrownErrorMessage(error, mSource) ?? mSource(msg("An error occurred.")),
  };
}

// Every time the machine asked to look again is kept; one timer waits for the earliest of them.
const wakeTimes: number[] = [];
let wakeTimer: number | undefined;
let wakeTimerAt: number | null = null;
function wake(at: number) {
  if (!wakeTimes.includes(at)) wakeTimes.push(at);
  armWake();
}
function armWake() {
  const next = wakeTimes.length === 0 ? null : Math.min(...wakeTimes);
  if (next === wakeTimerAt) return;
  window.clearTimeout(wakeTimer);
  wakeTimerAt = next;
  if (next === null) return;
  wakeTimer = window.setTimeout(
    () => {
      wakeTimerAt = null;
      const now = Date.now();
      if (now < next) {
        armWake();
        return;
      }
      for (let index = wakeTimes.length - 1; index >= 0; index--)
        if (wakeTimes[index]! <= now) wakeTimes.splice(index, 1);
      dispatchZen({ type: "tick" });
      armWake();
    },
    Math.max(0, next - Date.now()),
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
    let timedOut = false;
    try {
      if (storeBroken) {
        dispatchZen({ type: "store-failed", write: effect.write, uncertain: false });
        return;
      }
      // A change that never ends counts as refused; its ops hold where they find what they
      // expect, so the retry of one that ran late after all changes nothing twice.
      let bound: number | undefined;
      const { entries, results, gone, receipts } = await Promise.race([
        outbox.transact(effect.ops),
        new Promise<never>((_, reject) => {
          bound = window.setTimeout(() => {
            timedOut = true;
            reject(new Error("timed out"));
          }, STORE_BOUND_MS);
        }),
      ]).finally(() => window.clearTimeout(bound));
      dispatchZen({ type: "stored", write: effect.write, entries, gone, receipts, results });
    } catch (error) {
      console.error("Zen could not store a change to its outbox.", error);
      storeBroken = true;
      dispatchZen({
        type: "store-failed",
        write: effect.write,
        uncertain: timedOut,
      });
    } finally {
      storeWaiting -= 1;
      if (storeWaiting === 0) storeBroken = false;
    }
  });
}

async function readStore() {
  if (store === null) return;
  let bound: number | undefined;
  try {
    const result = await Promise.race([
      store.read(),
      new Promise<never>((_, reject) => {
        bound = window.setTimeout(() => reject(new Error("timed out")), STORE_BOUND_MS);
      }),
    ]).finally(() => window.clearTimeout(bound));
    dispatchZen({ type: "stored", write: null, ...result });
  } catch (error) {
    console.error("Zen could not read its outbox.", error);
    dispatchZen({ type: "store-read-failed" });
  }
}

/** Runs what Zen's machine returns: commands, the shared outbox, toasts and the message box. */
export function ZenEffects() {
  const m = useMessages();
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
            description: toast.expired
              ? m(msg("It waited more than a day."))
              : (toast.message ?? m(msg("An error occurred."))),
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
            // A lost socket fails this try fast: the machine counts it as maybe landed, and from
            // the outbox it goes again under the same command id.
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
            resendAfterSocketLoss: false,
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
            // The machine sends it again under the same command id once a lost socket fails it.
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
          input: {
            commandId: step.commandId,
            threadId: step.thread.threadId,
            reason: "user",
          },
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
          input: { commandId: step.commandId, threadId: step.thread.threadId },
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
          input: { commandId: step.commandId, threadId: step.thread.threadId },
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
      case "read-store":
        void readStore();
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
    void readStore();
    return store?.onChange(() => void readStore());
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a page closing with changes it has not stored hands them on, and the next page to open stores them
  useEffect(() => {
    if (store === null || !ZEN_OFFLINE) return;
    const adopt = () => {
      for (const ops of store.takeHandOffs()) dispatchZen({ type: "adopt", ops });
    };
    // A page kept in the back-forward cache may show again: it takes its hand-off back, unless
    // another page took it meanwhile, which then finishes what it held.
    let handed: string | null = null;
    const hide = () => {
      handed = store.handOff(zenHandOff(useZenStore.getState().machine));
    };
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      if (handed !== null && !store.takeBack(handed)) dispatchZen({ type: "handed-off" });
      handed = null;
      adopt();
      // The store may have changed while the page was frozen, unheard.
      void readStore();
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- what this tab typed and pinned outlives a reload in the tab's own storage, but a duplicated tab drops the copied drafts
  useEffect(() => {
    if (drafts === null) return;
    let cancelled = false;
    void drafts.claim().then((saved) => {
      if (cancelled) return;
      if (saved !== null) dispatchZen({ type: "drafts", saved });
      drafts.save(zenDrafts(useZenStore.getState().machine));
    });
    let last = useZenStore.getState().machine;
    const stop = useZenStore.subscribe(({ machine }) => {
      const same = (key: "dock" | "pins" | "drafts" | "commands") => machine[key] === last[key];
      if (same("dock") && same("pins") && same("drafts") && same("commands")) return;
      last = machine;
      drafts.save(zenDrafts(machine));
    });
    const onHide = () => drafts.release();
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) drafts.reacquire();
    };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", onShow);
    return () => {
      cancelled = true;
      stop();
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
      drafts.release();
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an undone snooze brings its item back, though the server's list may never have dropped it
  useEffect(() => onThreadUndo((thread) => dispatchZen({ type: "thread-undone", thread })), []);

  return <ZenQueueSync />;
}

interface ZenQueueSnapshot {
  readonly items: ReturnType<typeof useZenQueue>["items"];
  readonly threads: ReadonlyMap<string, ZenThreadInfo>;
}

function sameZenQueueInput(a: ZenQueueSnapshot | null, b: ZenQueueSnapshot): boolean {
  if (a === null) return false;
  if (a.items.length !== b.items.length || a.threads.size !== b.threads.size) return false;
  for (let i = 0; i < a.items.length; i++) {
    const left = a.items[i]!;
    const right = b.items[i]!;
    if (
      left.key !== right.key ||
      left.kind !== right.kind ||
      left.revision !== right.revision ||
      left.requestId !== right.requestId ||
      left.since !== right.since ||
      left.repliedWithoutAnswer !== right.repliedWithoutAnswer ||
      left.openItems.length !== right.openItems.length
    )
      return false;
    for (let j = 0; j < left.openItems.length; j++) {
      const l = left.openItems[j]!;
      const r = right.openItems[j]!;
      if (l.itemId !== r.itemId || l.lastProgressAt !== r.lastProgressAt) return false;
    }
  }
  for (const [key, left] of a.threads) {
    const right = b.threads.get(key);
    if (
      right === undefined ||
      left.runtimeMode !== right.runtimeMode ||
      left.interactionMode !== right.interactionMode ||
      left.waiting !== right.waiting ||
      left.snoozed !== right.snoozed ||
      left.pinned !== right.pinned ||
      left.canSnooze !== right.canSnooze
    )
      return false;
  }
  return true;
}

/** Keeps Zen's machine up to date with the live queue from the root, even after leaving Zen. */
function ZenQueueSync() {
  const queue = useZenQueue();
  const now = useZenNow();
  const threads = new Map<string, ZenThreadInfo>();
  for (const [key, shell] of queue.threads) threads.set(key, zenThreadInfo(shell, now));
  const next: ZenQueueSnapshot = { items: queue.items, threads };
  const last = useRef<ZenQueueSnapshot | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the queue comes from the thread shells' store; the machine hears each change once, before paint
  useLayoutEffect(() => {
    if (sameZenQueueInput(last.current, next)) return;
    last.current = next;
    dispatchZen({ type: "queue", items: next.items, threads: next.threads });
  });
  return null;
}
