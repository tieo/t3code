import { reportClientError } from "@t3tools/client-runtime/errorReporting";
import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import { RefreshCwIcon, XIcon } from "lucide-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { CommandId, MessageId } from "@t3tools/contracts";
import { randomUUID } from "~/lib/utils";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import ChatMarkdown from "../ChatMarkdown";
import { useInfoItems } from "../infoItems/useInfoItems";
import { Button } from "../ui/button";

const REVIEW_WAIT_MS = 120_000;

export function LocalZenPanel({
  thread,
  open,
  canRefresh,
  onClose,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly open: boolean;
  readonly canRefresh: boolean;
  readonly onClose: () => void;
}) {
  const [submittedAt, setSubmittedAt] = useState<string | null>(null);
  return open ? (
    <LocalZenPanelBody
      thread={thread}
      canRefresh={canRefresh}
      onClose={onClose}
      submittedAt={submittedAt}
      onSubmittedAt={setSubmittedAt}
    />
  ) : null;
}

function LocalZenPanelBody({
  thread,
  canRefresh,
  onClose,
  submittedAt,
  onSubmittedAt,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly canRefresh: boolean;
  readonly onClose: () => void;
  readonly submittedAt: string | null;
  readonly onSubmittedAt: (value: string | null) => void;
}) {
  const gt = useGT();
  const { items } = useInfoItems();
  const connected = useConnectedEnvironmentIds().includes(thread.environmentId);
  const start = useOrchestrationCommand(threadEnvironment.startTurn);
  const heading = useRef<HTMLHeadingElement>(null);
  const sending = useRef(false);
  const reviewKey = `local-zen:${thread.id}`;
  const report = items.find(
    (item) =>
      item.environmentId === thread.environmentId &&
      item.threadId === thread.id &&
      item.key === reviewKey,
  );
  const reviewArrived =
    submittedAt === null || (report !== undefined && report.createdAt >= submittedAt);
  const [expired, setExpired] = useState(false);
  const waiting = !reviewArrived && !expired;
  const stale =
    report !== undefined &&
    ((thread.latestUserAuthoredMessageAt ?? thread.latestUserMessageAt ?? "") > report.createdAt ||
      !connected);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus the side panel on open and keep Escape scoped to it
  useEffect(() => {
    heading.current?.focus();
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- let the user retry a review whose running agent never produced a report
  useEffect(() => {
    if (submittedAt === null || reviewArrived) return;
    const timer = window.setTimeout(
      () => setExpired(true),
      Math.max(0, Date.parse(submittedAt) + REVIEW_WAIT_MS - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [submittedAt, reviewArrived]);

  const refresh = async () => {
    if (!canRefresh || !connected || waiting || sending.current) return;
    sending.current = true;
    heading.current?.focus({ preventScroll: true });
    setExpired(false);
    const createdAt = new Date().toISOString();
    onSubmittedAt(createdAt);
    let accepted = false;
    try {
      const result = await start({
        environmentId: thread.environmentId,
        input: {
          commandId: CommandId.make(randomUUID()),
          threadId: thread.id,
          message: {
            messageId: MessageId.make(randomUUID()),
            role: "user",
            text: [
              "Use the installed catch-up skill to review this conversation only.",
              "Check the current evidence and surface decisions, outstanding tasks and answers I may have missed.",
              "For this review, take read-only actions.",
              `Publish the review with tell_user kind result and key ${JSON.stringify(reviewKey)}.`,
              "Use the same key with kind failure if the skill or required conversation evidence is unavailable.",
            ].join(" "),
            attachments: [],
          },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          dispatchMode: "queue",
          createdAt,
          resendAfterSocketLoss: false,
        },
      });
      accepted = result._tag === "Success";
    } catch {
      reportClientError(
        {
          kind: "local-zen-refresh",
          level: "warning",
          // oxlint-disable-next-line t3code/no-untranslated-copy -- diagnostic intake message
          message: "Local Zen could not start the catch-up review",
        },
        thread.environmentId,
      );
    }
    sending.current = false;
    if (!accepted) onSubmittedAt(null);
  };

  return (
    <aside
      aria-label={gt`Catch up`}
      className="absolute inset-y-0 end-0 z-30 flex w-full flex-col overflow-hidden border-s bg-background md:relative md:w-96 md:max-w-[45%] md:shrink-0"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
        <h2
          ref={heading}
          tabIndex={-1}
          className="flex-1 text-sm font-medium outline-none"
        >{gt`Catch up`}</h2>
        <Button
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt`Refresh`}
          onClick={() => void refresh()}
          disabled={!canRefresh || !connected || waiting}
        >
          <RefreshCwIcon />
        </Button>
        <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-4" aria-busy={waiting}>
        {waiting ? (
          <p role="status" className="text-sm text-muted-foreground">{gt`Updating…`}</p>
        ) : null}
        {!connected ? (
          <p role="status" className="text-sm text-muted-foreground">{gt`Offline`}</p>
        ) : null}
        {expired && !reviewArrived ? (
          <p role="status" className="text-sm text-muted-foreground">{gt`Review pending`}</p>
        ) : null}
        {report ? (
          <>
            <time className="text-xs text-muted-foreground" dateTime={report.createdAt}>
              {new Date(report.createdAt).toLocaleString()}
            </time>
            {stale ? (
              <p
                role="status"
                className="text-xs text-muted-foreground"
              >{gt`Review is out of date`}</p>
            ) : null}
            <ChatMarkdown
              text={report.text}
              cwd={thread.worktreePath ?? undefined}
              environmentId={thread.environmentId}
              threadRef={{ environmentId: thread.environmentId, threadId: thread.id }}
              parseRawHtml={false}
            />
          </>
        ) : !waiting ? (
          <Button
            variant="outline"
            disabled={!canRefresh || !connected}
            onClick={() => void refresh()}
          >{gt`Catch up`}</Button>
        ) : null}
      </div>
    </aside>
  );
}
