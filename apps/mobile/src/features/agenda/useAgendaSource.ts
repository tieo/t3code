import { RegistryContext } from "@effect/atom-react";
import type { AgendaRow } from "@t3tools/client-runtime/state/agenda";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type ContextType, useContext, useEffect, useRef, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";

function canReadAgendaSource(row: AgendaRow) {
  return (
    row.available &&
    Boolean(row.messageId) &&
    ((Boolean(row.requestId) && Boolean(row.requestThreadId)) || Boolean(row.threadId)) &&
    readEnvironmentScope(row.environmentId, AuthOrchestrationReadScope)
  );
}

function fetchAgendaSourceText(
  registry: ContextType<typeof RegistryContext>,
  row: Pick<
    AgendaRow,
    "environmentId" | "requestId" | "requestThreadId" | "threadId" | "messageId" | "sourceRevision"
  >,
  signal: AbortSignal,
) {
  if (row.requestId && row.requestThreadId && row.messageId) {
    return runAtomCommand(
      registry,
      serverEnvironment.agendaSource,
      {
        environmentId: row.environmentId,
        input: {
          requestId: row.requestId,
          threadId: row.requestThreadId,
          messageId: row.messageId,
          sourceRevision: row.sourceRevision,
        },
      },
      { signal },
    ).then((result) => (result._tag === "Success" ? result.value || null : null));
  }
  if (row.threadId && row.messageId) {
    return runAtomCommand(
      registry,
      serverEnvironment.agendaAnswerText,
      {
        environmentId: row.environmentId,
        input: { threadId: row.threadId, messageId: row.messageId },
      },
      { signal },
    ).then((result) => (result._tag === "Success" ? result.value.text || null : null));
  }
  return Promise.resolve(null);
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
  const {
    environmentId,
    requestId,
    requestThreadId,
    threadId: rowThreadId,
    messageId,
    sourceRevision,
  } = row;
  const available = row.available;

  const load = () => {
    controller.current?.abort();
    if (
      !available ||
      !messageId ||
      ((!requestId || !requestThreadId) && !rowThreadId) ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    ) {
      setText(null);
      return;
    }
    const current = new AbortController();
    controller.current = current;
    setText("");
    void fetchAgendaSourceText(
      registry,
      {
        environmentId,
        requestId,
        requestThreadId,
        threadId: rowThreadId,
        messageId,
        sourceRevision,
      },
      current.signal,
    ).then((value) => {
      if (!current.signal.aborted) setText(value);
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the source message from the server once on mount when opened without inline context
  useEffect(() => {
    if (!initialOpen || autoOpened.current || dismissed.current) return;
    autoOpened.current = true;
    if (
      !available ||
      !messageId ||
      ((!requestId || !requestThreadId) && !rowThreadId) ||
      !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
    ) {
      return;
    }
    const current = new AbortController();
    controller.current = current;
    let settled = false;
    void fetchAgendaSourceText(
      registry,
      {
        environmentId,
        requestId,
        requestThreadId,
        threadId: rowThreadId,
        messageId,
        sourceRevision,
      },
      current.signal,
    ).then((value) => {
      settled = true;
      if (!current.signal.aborted) setText(value);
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
    requestThreadId,
    rowThreadId,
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
