import { RegistryContext } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { useContext, useEffect, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { agendaFailureWords } from "./agendaServerActionsLive";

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
  const [state, setState] = useState<AgendaAnswerTextState>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  const threadId = quote?.threadId ?? null;
  const messageId = quote?.messageId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the answer's text from the server when the row opens, and again on Retry
  useEffect(() => {
    if (threadId === null || messageId === null) return;
    const controller = new AbortController();
    setState({ phase: "loading" });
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
      setState(
        result._tag === "Success"
          ? { phase: "ready", text: result.value.text, truncated: result.value.truncated }
          : { phase: "failed", reason: agendaFailureWords(result.cause) },
      );
    });
    return () => controller.abort();
  }, [registry, environmentId, threadId, messageId, attempt]);
  return { state, retry: () => setAttempt(attempt + 1) };
}
