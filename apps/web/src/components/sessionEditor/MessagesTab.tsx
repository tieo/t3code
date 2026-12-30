import { ArrowDownLeft, ArrowUpRight, PencilIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useGT } from "gt-react";

import { useAtomCommand } from "../../state/use-atom-command";
import { messagesList } from "../../state/sessionEditor";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MessageDirection, ThreadMessageEntry } from "@t3tools/contracts/sessionEditorTabs";

type Filter = MessageDirection | "all";

const formatTime = (iso: string) =>
  new Date(iso).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

/**
 * Messages this thread sent to and got from other threads, newest first, paged on scroll.
 * `onShowInLog` receives the message in the thread it was written in; `onOpenThread` opens the other thread.
 */
export function MessagesTab(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly editFor: (message: ThreadMessageEntry) => (() => void) | undefined;
  readonly onShowInLog: (message: ThreadMessageEntry) => void;
  readonly onOpenThread: (message: ThreadMessageEntry) => void;
}) {
  const { environmentId, threadId, onShowInLog, onOpenThread } = props;
  const gt = useGT();
  const list = useAtomCommand(messagesList, { reportFailure: false });
  const [filter, setFilter] = useState<Filter>("all");
  const [rows, setRows] = useState<ReadonlyArray<ThreadMessageEntry>>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "idle" | "failed">("loading");
  const generation = useRef(0);
  const loading = useRef(false);

  const load = async (after: string | null, direction: Filter) => {
    if (after !== null && loading.current) return;
    loading.current = true;
    const mine = ++generation.current;
    setState("loading");
    const result = await list({
      environmentId,
      input: {
        threadId,
        limit: 40,
        ...(after === null ? {} : { cursor: after }),
        ...(direction === "all" ? {} : { direction }),
      },
    });
    if (mine !== generation.current) return;
    loading.current = false;
    if (result._tag !== "Success") {
      setState("failed");
      return;
    }
    setRows((current) =>
      after === null ? result.value.messages : [...current, ...result.value.messages],
    );
    setCursor(result.value.nextCursor);
    setState("idle");
  };

  const initialLoad = useEffectEvent((direction: Filter) => load(null, direction));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server answer for this thread
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the effect starts the load that fills the list
    void initialLoad(filter);
  }, [filter]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex gap-1 border-b px-2 py-1.5" role="group" aria-label={gt`Messages`}>
        {(["all", "sent", "received"] as const).map((kind) => (
          <Button
            key={kind}
            size="xs"
            variant={filter === kind ? "secondary" : "ghost"}
            aria-pressed={kind === filter}
            onClick={() => {
              if (kind !== filter) {
                generation.current++;
                setCursor(null);
                setRows([]);
                setFilter(kind);
              }
            }}
          >
            {kind === "sent" ? <ArrowUpRight /> : kind === "received" ? <ArrowDownLeft /> : null}
            {kind === "all" ? gt`All` : kind === "sent" ? gt`Sent` : gt`Received`}
          </Button>
        ))}
      </div>
      <div
        className="min-h-0 flex-1 overflow-y-auto"
        data-testid="messages-list"
        onScroll={(event) => {
          const el = event.currentTarget;
          if (
            cursor !== null &&
            state === "idle" &&
            el.scrollHeight - el.scrollTop - el.clientHeight < 200
          )
            void load(cursor, filter);
        }}
      >
        {rows.map((message) => {
          const gone = message.otherThreadTitle === null;
          const edit = props.editFor(message);
          return (
            <div
              key={`${message.direction}:${message.messageId}`}
              className="border-b px-3 py-2 text-sm"
            >
              <div className="flex items-center gap-2">
                {message.direction === "sent" ? (
                  <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ArrowDownLeft className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate text-left font-medium hover:underline"
                  disabled={!message.otherThreadId}
                  onClick={() => onOpenThread(message)}
                >
                  {message.otherThreadTitle ?? message.otherThreadId}
                </button>
                {gone || message.linkedEnvironmentId !== undefined ? (
                  <span className="shrink-0 rounded bg-muted px-1.5 text-2xs text-muted-foreground">{gt`unknown`}</span>
                ) : null}
                {edit ? (
                  <Button variant="ghost" size="icon-xs" aria-label={gt`Edit`} onClick={edit}>
                    <PencilIcon />
                  </Button>
                ) : null}
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {formatTime(message.at)}
                </span>
              </div>
              <button
                type="button"
                className="mt-0.5 line-clamp-2 w-full text-left text-xs text-muted-foreground"
                onClick={() => onShowInLog(message)}
              >
                {message.firstWords}
              </button>
            </div>
          );
        })}
        {state === "loading" ? (
          <div className="flex justify-center p-3">
            <Spinner />
          </div>
        ) : null}
        {state === "failed" ? (
          <div className="flex items-center gap-2 p-3 text-sm text-muted-foreground">
            {gt`Messages could not be read`}
            <Button
              size="xs"
              variant="outline"
              onClick={() => void load(cursor, filter)}
            >{gt`Retry`}</Button>
          </div>
        ) : null}
        {state === "idle" && cursor ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => void load(cursor, filter)}
          >{gt`Load more`}</Button>
        ) : null}
        {state === "idle" && rows.length === 0 ? (
          <div className="p-4 text-sm text-muted-foreground">{gt`No messages`}</div>
        ) : null}
      </div>
    </div>
  );
}
