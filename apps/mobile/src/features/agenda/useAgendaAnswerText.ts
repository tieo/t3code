import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useContext, useEffect, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { agendaFailureWords } from "./agendaServerActionsLive";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

export type AgendaAnswerTextState =
  | { readonly phase: "loading" }
  | { readonly phase: "ready"; readonly text: string; readonly truncated: boolean }
  | { readonly phase: "failed"; readonly reason: string };

/**
 * The whole message that answers an answer row, fetched when the row opens: the page carries
 * only its quote. `retry` reads it again after a failure.
 */
export function useAgendaAnswerText(
  environmentId: string,
  quote: { readonly threadId: string; readonly messageId: string } | null,
) {
  const registry = useContext(RegistryContext);
  const [settled, setSettled] = useState<{
    readonly key: string;
    readonly state: AgendaAnswerTextState;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const threadId = quote?.threadId ?? null;
  const messageId = quote?.messageId ?? null;
  const readKey = `${threadId}:${messageId}:${attempt}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the answer's text from the server when the row opens, and again on Retry
  useEffect(() => {
    if (threadId === null || messageId === null) return;
    const controller = new AbortController();
    void runAtomCommand(
      registry,
      serverEnvironment.agendaAnswerText,
      {
        environmentId: EnvironmentId.make(environmentId),
        input: { threadId: ThreadId.make(threadId), messageId: MessageId.make(messageId) },
      },
      { signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted) return;
      setSettled({
        key: readKey,
        state:
          result._tag === "Success"
            ? { phase: "ready", text: result.value.text, truncated: result.value.truncated }
            : { phase: "failed", reason: agendaFailureWords(result.cause) },
      });
    });
    return () => controller.abort();
  }, [registry, environmentId, threadId, messageId, readKey]);
  const state: AgendaAnswerTextState =
    settled?.key === readKey ? settled.state : { phase: "loading" };
  return { state, retry: () => setAttempt(attempt + 1) };
}
