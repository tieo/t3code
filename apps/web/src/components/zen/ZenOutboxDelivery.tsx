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
import { msg } from "gt-react";
import { useEffect, useRef } from "react";

import { m } from "~/i18n/messages";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { queueZenOutbox, removeZenOutbox, useZenOutbox, type ZenOutboxEntry } from "./zenOutbox";
import { markZenHandled } from "./zenStore";

/** Sends what Zen queued while a machine was offline, as soon as that machine is connected. */
export function ZenOutboxDelivery() {
  const entries = useZenOutbox((state) => state.entries);
  const connected = useConnectedEnvironmentIds();
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const inFlight = useRef(new Set<string>());
  const attempts = useRef(new Map<string, number>());

  const deliver = async (entry: ZenOutboxEntry) => {
    const result =
      entry.kind === "answer"
        ? await respond({
            environmentId: entry.environmentId,
            input: { threadId: entry.threadId, requestId: entry.requestId, answers: entry.answers },
          })
        : await startTurn({
            environmentId: entry.environmentId,
            input: {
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
            },
          });
    if (result._tag !== "Failure") {
      attempts.current.delete(entry.id);
      removeZenOutbox(entry.id);
      // Answered here, so Zen moves on instead of reporting it answered elsewhere.
      if (entry.kind === "answer") markZenHandled(entry.itemKey, true);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    if (shouldRetryThreadOutboxDelivery(error)) {
      const attempt = (attempts.current.get(entry.id) ?? 0) + 1;
      attempts.current.set(entry.id, attempt);
      // Putting the entry back as a new object runs delivery again; a removed entry stays removed.
      window.setTimeout(() => {
        const current = useZenOutbox.getState().entries[entry.id];
        if (current) queueZenOutbox({ ...current });
      }, threadOutboxRetryDelayMs(attempt));
      return;
    }
    // The machine refused it, as when the question was answered elsewhere: it can never go out.
    attempts.current.delete(entry.id);
    removeZenOutbox(entry.id);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title:
          entry.kind === "answer"
            ? m(msg("An answer given offline could not be sent"))
            : m(msg("A message written offline could not be sent")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        data: { threadRef: scopeThreadRef(entry.environmentId, entry.threadId) },
      }),
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends queued answers to each machine as it connects, whatever screen is open
  useEffect(() => {
    for (const entry of Object.values(entries)) {
      if (!connected.includes(entry.environmentId) || inFlight.current.has(entry.id)) continue;
      inFlight.current.add(entry.id);
      void deliver(entry).finally(() => inFlight.current.delete(entry.id));
    }
  }, [entries, connected, deliver]);

  return null;
}
