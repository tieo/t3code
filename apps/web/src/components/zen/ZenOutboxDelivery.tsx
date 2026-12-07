import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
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
  queueZenOutbox,
  removeZenOutbox,
  setZenOutboxSending,
  useZenOutbox,
  zenOutboxSendingStaleAt,
  type ZenOutboxEntry,
} from "./zenOutbox";
import { markZenHandled, setZenAnswering } from "./zenStore";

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
  const attempts = useRef(new Map<string, number>());

  const deliver = async (entry: ZenOutboxEntry) => {
    const mark =
      entry.kind === "answer" ? zenRequestMark(entry.environmentId, entry.requestId) : null;
    // Its request going is this answer landing, not an answer from elsewhere.
    if (mark !== null) setZenAnswering(mark, true);
    // On its way it may land whatever happens next, so it can no longer be taken back.
    setZenOutboxSending(entry.id, entry.commandId, true);
    const result =
      entry.kind === "answer"
        ? await respond({
            environmentId: entry.environmentId,
            input: {
              commandId: entry.commandId,
              threadId: entry.threadId,
              requestId: entry.requestId,
              answers: entry.answers,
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
              // This outbox retries with the same command id; a lost socket fails this try fast.
              resendAfterSocketLoss: false,
            },
          });
    if (result._tag !== "Failure") {
      attempts.current.delete(entry.id);
      removeZenOutbox(entry.id, entry.commandId, true);
      if (mark !== null) markZenHandled(mark, true);
      return;
    }
    if (mark !== null) setZenAnswering(mark, false);
    setZenOutboxSending(entry.id, entry.commandId, false);
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    if (shouldRetryThreadOutboxDelivery(error)) {
      const attempt = (attempts.current.get(entry.id) ?? 0) + 1;
      attempts.current.set(entry.id, attempt);
      // Putting the entry back as a new object runs delivery again; a removed entry stays removed.
      window.setTimeout(() => {
        const current = useZenOutbox.getState().entries[entry.id];
        if (current?.commandId === entry.commandId) queueZenOutbox({ ...current });
      }, threadOutboxRetryDelayMs(attempt));
      return;
    }
    // The machine refused it, as when the question was answered elsewhere: it can never go out.
    // Typed text moves to its thread's message box, so nothing the user wrote is lost.
    attempts.current.delete(entry.id);
    const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
    const kept = entry.text !== undefined;
    if (entry.text !== undefined) {
      const before = readComposerDraftPrompt(threadRef)?.trim() ?? "";
      useComposerDraftStore
        .getState()
        .setPrompt(threadRef, before.length > 0 ? `${before}\n\n${entry.text}` : entry.text);
    }
    removeZenOutbox(entry.id, entry.commandId, true);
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
        if (!connected.includes(entry.environmentId) || inFlight.current.has(entry.id)) continue;
        // Another window is sending it; it comes back here only once that send goes stale.
        const staleAt = zenOutboxSendingStaleAt(entry);
        if (staleAt !== null && staleAt > now) {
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
