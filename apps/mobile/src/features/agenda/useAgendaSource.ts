import { RegistryContext } from "@effect/atom-react";
import type { AgendaRow } from "@t3tools/client-runtime/state/agenda";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { useContext, useRef, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";

/** The whole message a row was derived from, read on demand when its fold opens. */
export function useAgendaSource(row: AgendaRow) {
  const registry = useContext(RegistryContext);
  const [text, setText] = useState<string | null | undefined>();
  const controller = useRef<AbortController | null>(null);
  const toggle = () => {
    if (text !== undefined) {
      controller.current?.abort();
      setText(undefined);
      return;
    }
    const { environmentId, requestId, requestThreadId: threadId, messageId, sourceRevision } = row;
    if (
      !row.available ||
      !requestId ||
      !threadId ||
      !messageId ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    ) {
      setText(null);
      return;
    }
    const current = new AbortController();
    controller.current = current;
    setText("");
    void runAtomCommand(
      registry,
      serverEnvironment.agendaSource,
      { environmentId, input: { requestId, threadId, messageId, sourceRevision } },
      { signal: current.signal },
    ).then((result) => {
      if (!current.signal.aborted) setText(result._tag === "Success" ? result.value || null : null);
    });
  };
  return { text, toggle };
}
