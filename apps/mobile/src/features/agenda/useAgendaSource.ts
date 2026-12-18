import { RegistryContext } from "@effect/atom-react";
import type { AgendaRow } from "@t3tools/client-runtime/state/agenda";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { useContext, useEffect, useRef, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";

function canReadAgendaSource(row: AgendaRow) {
  return (
    row.available &&
    Boolean(row.requestId) &&
    Boolean(row.requestThreadId) &&
    Boolean(row.messageId) &&
    readEnvironmentScope(row.environmentId, AuthOrchestrationReadScope)
  );
}

/** The whole message a row was derived from, read on demand when its fold opens. */
export function useAgendaSource(row: AgendaRow, options?: { readonly initialOpen?: boolean }) {
  const registry = useContext(RegistryContext);
  const initialOpen = options?.initialOpen === true;
  const [text, setText] = useState<string | null | undefined>(() =>
    initialOpen ? (canReadAgendaSource(row) ? "" : null) : undefined,
  );
  const controller = useRef<AbortController | null>(null);
  const autoOpened = useRef(false);
  const dismissed = useRef(false);
  const { environmentId, requestId, requestThreadId: threadId, messageId, sourceRevision } = row;
  const available = row.available;

  const load = () => {
    controller.current?.abort();
    if (
      !available ||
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the source message from the server once on mount when opened without inline context
  useEffect(() => {
    if (!initialOpen || autoOpened.current || dismissed.current) return;
    autoOpened.current = true;
    if (
      !available ||
      !requestId ||
      !threadId ||
      !messageId ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    ) {
      return;
    }
    const current = new AbortController();
    controller.current = current;
    let settled = false;
    void runAtomCommand(
      registry,
      serverEnvironment.agendaSource,
      { environmentId, input: { requestId, threadId, messageId, sourceRevision } },
      { signal: current.signal },
    ).then((result) => {
      settled = true;
      if (!current.signal.aborted) setText(result._tag === "Success" ? result.value || null : null);
    });
    return () => {
      current.abort();
      if (!settled && !dismissed.current) autoOpened.current = false;
    };
  }, [
    initialOpen,
    registry,
    available,
    environmentId,
    requestId,
    threadId,
    messageId,
    sourceRevision,
  ]);

  const toggle = () => {
    if (text !== undefined) {
      dismissed.current = true;
      controller.current?.abort();
      setText(undefined);
      return;
    }
    load();
  };
  return { text, toggle, retry: load };
}
