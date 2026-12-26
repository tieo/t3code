import {
  agendaAnsweredEntryView,
  emptyAgendaAnsweredList,
  loadingAgendaAnswered,
  settleAgendaAnswered,
  type AgendaAnsweredList,
} from "@t3tools/client-runtime/state/agenda-answered";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Button } from "../ui/button";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

/** The decisions already answered, newest first; an entry opens its thread. */
export function AgendaAnswered({
  environmentId,
  back,
  openThread,
}: {
  environmentId: EnvironmentId;
  back: () => void;
  openThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const read = useAtomCommand(serverEnvironment.agendaAnswered);
  const [{ list, phase }, setView] = useState(loadingAgendaAnswered);
  const header = useRef<HTMLButtonElement>(null);

  const readFrom = (from: AgendaAnsweredList) =>
    read({ environmentId, input: from.next ? { before: from.next } : {} });
  const loadMore = () => {
    setView({ list, phase: "loading" });
    void readFrom(list).then((result) => setView(settleAgendaAnswered(list, result)));
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the first page from the server for this environment; the request is the outside system
  useEffect(() => {
    let current = true;
    void read({ environmentId, input: {} }).then((result) => {
      if (current) setView(settleAgendaAnswered(emptyAgendaAnsweredList, result));
    });
    header.current?.focus();
    return () => {
      current = false;
    };
  }, [read, environmentId]);

  return (
    <section
      data-agenda-answered=""
      aria-label={gt`Answered`}
      aria-busy={phase === "loading"}
      className="absolute inset-0 z-10 flex min-h-0 flex-col bg-background"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.stopPropagation();
          back();
        }
      }}
    >
      <header className="flex items-center gap-2 border-b p-2">
        <Button ref={header} variant="ghost" size="icon-sm" aria-label={gt`Back`} onClick={back}>
          <ArrowLeftIcon />
        </Button>
        <h2 className="font-medium">{gt`Answered`}</h2>
      </header>
      {phase === "loading" ? <progress className="h-1 w-full" /> : null}
      {phase === "failed" ? (
        <div role="alert" className="flex items-center gap-2 p-3 text-sm">
          <span className="min-w-0 flex-1">{gt`The answered decisions could not be read`}</span>
          <Button size="xs" variant="outline" onClick={() => loadMore()}>
            {gt`Retry`}
          </Button>
        </div>
      ) : null}
      <ul className="min-h-0 flex-1 overflow-y-auto">
        {list.items.map((item) => {
          const view = agendaAnsweredEntryView(item);
          return (
            <li key={view.id} className="border-b">
              <button
                type="button"
                data-agenda-answered-entry=""
                className="flex w-full min-w-0 flex-col gap-1 px-3 py-2 text-left hover:bg-muted"
                onClick={() => openThread(view.threadId)}
              >
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">
                    {view.title ?? gt`Untitled`}
                  </span>
                  <time
                    className="shrink-0 text-xs text-muted-foreground"
                    dateTime={view.answeredAt}
                  >
                    {formatRelativeTimeLabel(view.answeredAt, m)}
                  </time>
                </span>
                {view.questions.map((question) => (
                  <span key={question.id} className="flex min-w-0 gap-2 text-sm">
                    {view.questions.length > 1 ? (
                      <span className="tabular-nums text-muted-foreground">{question.number}</span>
                    ) : null}
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                      {question.subject}
                    </span>
                    <span className="max-w-[50%] shrink-0 truncate">
                      {question.picked ?? (question.answered ? gt`Answered` : gt`Open`)}
                    </span>
                  </span>
                ))}
              </button>
            </li>
          );
        })}
        {phase === "idle" && list.items.length === 0 ? (
          <li className="p-3 text-sm text-muted-foreground">{gt`No answered decisions`}</li>
        ) : null}
        {list.next ? (
          <li className="p-2">
            <Button
              className="w-full"
              variant="ghost"
              disabled={phase === "loading"}
              onClick={() => loadMore()}
            >
              {gt`Show more`}
            </Button>
          </li>
        ) : null}
      </ul>
    </section>
  );
}
