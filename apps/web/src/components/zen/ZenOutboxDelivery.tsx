import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useEffect, useRef } from "react";

import { readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { zenRequestMark } from "./zen.logic";
import {
  attemptZenOutbox,
  forgetZenOutbox,
  isZenOutboxSentElsewhere,
  useZenOutbox,
  zenOutboxSendingStaleAt,
  zenOutboxWaits,
  type ZenOutboxEntry,
} from "./zenOutbox";
import { markZenHandled } from "./zenStore";

/** Sends what Zen queued while a machine was offline, as soon as that machine is connected. */
export function ZenOutboxDelivery() {
  const entries = useZenOutbox((state) => state.entries);
  const connected = useConnectedEnvironmentIds();
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const navigate = useNavigate();
  const inFlight = useRef(new Set<string>());
  // Entries this window sends again after a pause, so a failing send never loops at once.
  const retrying = useRef(new Set<string>());
  const attempts = useRef(new Map<string, number>());

  const deliver = async (entry: ZenOutboxEntry) => {
    const mark =
      entry.kind === "answer" ? zenRequestMark(entry.environmentId, entry.requestId) : null;
    const threadKey = `${entry.environmentId}:${entry.threadId}`;
    // Its request going is this answer landing, not an answer from elsewhere.
    if (mark !== null) markZenHandled(mark, threadKey, true);
    // From here it may land whatever happens next, so it can never be taken back.
    attemptZenOutbox(entry.id, entry.commandId);
    const result =
      entry.kind === "answer"
        ? await respond({
            environmentId: entry.environmentId,
            input: {
              commandId: entry.commandId,
              threadId: entry.threadId,
              requestId: entry.requestId,
              answers: entry.answers,
              // This outbox retries with the same command id; a lost socket fails this try fast.
              resendAfterSocketLoss: false,
            },
          })
        : await startTurn({
            environmentId: entry.environmentId,
            input: {
              commandId: entry.commandId,
              threadId: entry.threadId,
              message: {
                messageId: entry.messageId,
                role: "user",
                text: entry.text,
                attachments: [],
              },
              runtimeMode: entry.runtimeMode,
              interactionMode: entry.interactionMode,
              dispatchMode: "auto",
              createdAt: new Date().toISOString(),
              resendAfterSocketLoss: false,
            },
          });
    if (result._tag !== "Failure") {
      attempts.current.delete(entry.id);
      forgetZenOutbox(entry.id, entry.commandId);
      return;
    }
    // Interrupted, lost with the socket or timed out: it may have landed, so it stays on its way
    // and goes again under its same command id, which the machine answers from its receipt.
    const error = squashAtomCommandFailure(result);
    if (
      isAtomCommandInterrupted(result) ||
      isAtomCommandOutcomeUnknown(result) ||
      shouldRetryThreadOutboxDelivery(error)
    ) {
      const attempt = (attempts.current.get(entry.id) ?? 0) + 1;
      attempts.current.set(entry.id, attempt);
      retrying.current.add(entry.id);
      window.setTimeout(() => {
        retrying.current.delete(entry.id);
        // A fresh copy of the outbox runs delivery again for what still waits.
        useZenOutbox.setState((state) => ({ entries: { ...state.entries } }));
      }, threadOutboxRetryDelayMs(attempt));
      return;
    }
    // The machine refused it, as when the question was answered elsewhere: it can never go out.
    // Typed text moves to its thread's message box, so nothing the user wrote is lost.
    attempts.current.delete(entry.id);
    if (mark !== null) markZenHandled(mark, threadKey, false);
    const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
    const kept = entry.text !== undefined;
    if (entry.text !== undefined) {
      const before = readComposerDraftPrompt(threadRef)?.trim() ?? "";
      useComposerDraftStore
        .getState()
        .setPrompt(threadRef, before.length > 0 ? `${before}\n\n${entry.text}` : entry.text);
    }
    forgetZenOutbox(entry.id, entry.commandId);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          entry.kind === "answer"
            ? m(msg("An answer given offline could not be sent"))
            : m(msg("A message written offline could not be sent")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        ...(kept
          ? {
              actionProps: {
                children: m(msg("Open the thread")),
                onClick: () =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(threadRef),
                  }),
              },
            }
          : {}),
        data: { threadRef },
      }),
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends queued answers to each machine as it connects, whatever screen is open
  useEffect(() => {
    let timer: number | undefined;
    const run = (all: Readonly<Record<string, ZenOutboxEntry>>) => {
      const now = Date.now();
      let recheckAt: number | null = null;
      for (const entry of Object.values(all)) {
        if (!connected.includes(entry.environmentId)) continue;
        if (inFlight.current.has(entry.id) || retrying.current.has(entry.id)) continue;
        // Notes go once their answer has; the answer's going changes the outbox and runs this again.
        if (zenOutboxWaits(all, entry)) continue;
        // Another window is sending it; it comes back here only once that send goes stale.
        if (isZenOutboxSentElsewhere(entry, now)) {
          const staleAt = zenOutboxSendingStaleAt(entry)!;
          recheckAt = recheckAt === null ? staleAt : Math.min(recheckAt, staleAt);
          continue;
        }
        inFlight.current.add(entry.id);
        void deliver(entry).finally(() => inFlight.current.delete(entry.id));
      }
      if (recheckAt !== null)
        timer = window.setTimeout(() => run(useZenOutbox.getState().entries), recheckAt - now);
    };
    run(entries);
    return () => window.clearTimeout(timer);
  }, [entries, connected, deliver]);

  return null;
}
