import { useAtomValue } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { threadErrorText, type ThreadSyncError } from "@t3tools/client-runtime/state/threads";
import {
  threadSyncRetryFraction,
  threadSyncSeconds,
  threadSyncTimeline,
  threadSyncView,
  type ThreadSyncRecord,
  type ThreadSyncStepState,
  type ThreadSyncTimelineAttempt,
  type ThreadSyncTimelineStep,
  type ThreadSyncView,
} from "@t3tools/client-runtime/state/thread-sync-steps";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  MessagesSquareIcon,
  PlugIcon,
  RefreshCwIcon,
  ServerIcon,
  WifiIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { useNowSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

const STEP_TONE: Record<ThreadSyncStepState, string> = {
  pending: "bg-foreground/14",
  done: "bg-foreground/55",
  active: "bg-primary",
  slow: "bg-warning",
  failed: "bg-destructive",
};

const STEP_KEYS = ["connect", "host", "messages"] as const;

const STEP_ICON: Record<ThreadSyncTimelineStep, ReactNode> = {
  route: <WifiIcon />,
  socket: <PlugIcon />,
  config: <ServerIcon />,
  messages: <MessagesSquareIcon />,
  retry: <RefreshCwIcon />,
};

function useSyncLabels() {
  const gt = useGT();
  return {
    seconds: (ms: number) => gt`${{ seconds: Math.floor(ms / 1_000) }} s`,
    view: {
      connecting: gt`Connecting`,
      waiting: gt`Waiting for host`,
      slow: gt`Host not answering`,
      hostLoading: gt`Host is loading this thread`,
      loading: gt`Loading messages`,
      retry: gt`Retrying in`,
      failed: gt`Could not sync messages`,
    } satisfies Record<ThreadSyncView["kind"], string>,
    step: {
      route: gt`Route check`,
      socket: gt`Socket open`,
      config: gt`Host config`,
      messages: gt`Messages`,
      retry: gt`Retry`,
    } satisfies Record<ThreadSyncTimelineStep, string>,
    title: gt`Sync`,
    previous: gt`Previous attempt`,
    retry: gt`Retry`,
  };
}

/** One attempt's measured steps, each with its duration, then a bar split by those durations. */
function SyncAttempt({
  title,
  attempt,
  labels,
}: {
  readonly title: string;
  readonly attempt: ThreadSyncTimelineAttempt;
  readonly labels: ReturnType<typeof useSyncLabels>;
}) {
  return (
    <>
      <div className="flex items-baseline justify-between pb-2">
        <span className="font-medium text-sm">{title}</span>
        <span className="text-muted-foreground text-xs tabular-nums">
          {labels.seconds(attempt.totalMs)}
        </span>
      </div>
      <ol className="flex flex-col gap-1.5">
        {attempt.rows.map((row) => (
          <li key={row.step} className="flex items-center gap-2.5 text-sm">
            <span
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/6 text-muted-foreground [&_svg]:size-3.5",
                row.state === "done" && "bg-success/12 text-success-foreground",
                row.state === "slow" && "bg-warning/14 text-warning-foreground",
                row.state === "failed" && "bg-destructive/14 text-destructive-foreground",
              )}
            >
              {row.state === "done" ? <CheckIcon /> : STEP_ICON[row.step]}
            </span>
            <span className="min-w-0 flex-1 truncate">{labels.step[row.step]}</span>
            <span
              className={cn(
                "font-mono text-muted-foreground text-xs tabular-nums",
                row.state === "slow" && "text-warning-foreground",
                row.state === "failed" && "text-destructive-foreground",
              )}
            >
              {labels.seconds(row.durationMs)}
            </span>
          </li>
        ))}
      </ol>
      {attempt.totalMs > 0 ? (
        <div aria-hidden className="mt-3 flex h-1.5 gap-0.5 overflow-hidden rounded-full">
          {attempt.rows.map((row) => (
            <span
              key={row.step}
              className={cn(
                "min-w-0.5",
                row.state === "done" ? "bg-foreground/40" : STEP_TONE[row.state],
              )}
              style={{ flexGrow: row.durationMs }}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

/** The thread's sync steps; only the seconds, the ring and the open details tick. */
export function ThreadSyncSteps({
  threadRef,
  loadError,
  fallback,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Why the thread has no messages to show; null once any have loaded. */
  readonly loadError: ThreadSyncError | null;
  /** Shown when the measurements say nothing, such as while the environment is offline. */
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const labels = useSyncLabels();
  const m = useMessages();
  const connection = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(threadRef.environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const state = useAtomValue(environmentThreadDetails.stateAtom(threadRef));
  const retrySync = useAtomCommand(threadEnvironment.retrySync, { reportFailure: false });
  const view = threadSyncView({
    status: state.status,
    hasError: Option.isSome(state.error),
    connection,
    attempt: state.sync?.current,
  });
  if (view === null) return fallback;
  const failed = view.kind === "failed";
  // A failure no step explains shows in its own words.
  const label =
    failed && loadError !== null
      ? `${gt`Could not load conversation`} ${threadErrorText(loadError, m)}`
      : view.kind === "failed" && view.failure === "unknown" && Option.isSome(state.error)
        ? threadErrorText(state.error.value, m)
        : labels.view[view.kind];
  return (
    <div
      className="mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-2 px-1 text-xs"
      role={failed ? "alert" : "status"}
      data-thread-sync-steps={view.kind}
    >
      <Popover>
        <PopoverTrigger
          render={
            <Button
              size="xs"
              variant={
                failed
                  ? "ghost-destructive"
                  : view.kind === "slow"
                    ? "ghost-warning"
                    : "ghost-muted"
              }
              className="-mx-2 min-w-0"
            />
          }
        >
          {view.kind === "retry" ? (
            <RetryRing view={view} />
          ) : (
            <span aria-hidden className="flex gap-0.5">
              {view.steps.map((step, index) => (
                <span
                  key={STEP_KEYS[index]}
                  className={cn("h-1 w-3 rounded-full", STEP_TONE[step])}
                />
              ))}
            </span>
          )}
          <span className="truncate">{label}</span>
          <SyncSeconds view={view} />
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" width="sm" aria-label={labels.title}>
          <SyncDetails sync={state.sync} kind={view.kind} />
        </PopoverPopup>
      </Popover>
      {view.kind === "failed" && view.retryable ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void retrySync({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId },
            })
          }
        >
          <RefreshCwIcon />
          {labels.retry}
        </Button>
      ) : null}
    </div>
  );
}

/** The seconds beside the label; the only part of the row that ticks. */
function SyncSeconds({ view }: { readonly view: ThreadSyncView }) {
  const labels = useSyncLabels();
  const seconds = threadSyncSeconds(view, useNowSecond());
  return seconds === null ? null : (
    <span className="tabular-nums opacity-80">{labels.seconds(seconds * 1_000)}</span>
  );
}

/** The popover body, mounted only while it is open, so its durations tick only then. */
function SyncDetails({
  sync,
  kind,
}: {
  readonly sync: ThreadSyncRecord | undefined;
  readonly kind: ThreadSyncView["kind"];
}) {
  const labels = useSyncLabels();
  const timeline = threadSyncTimeline(sync, useNowSecond(), kind);
  return (
    <>
      {timeline.previous ? (
        <div className="mb-3 border-b pb-3 opacity-70">
          <SyncAttempt title={labels.previous} attempt={timeline.previous} labels={labels} />
        </div>
      ) : null}
      <SyncAttempt title={labels.title} attempt={timeline} labels={labels} />
    </>
  );
}

function RetryRing({ view }: { readonly view: Extract<ThreadSyncView, { kind: "retry" }> }) {
  const fraction = threadSyncRetryFraction(view, useNowSecond());
  const radius = 5.5;
  const length = 2 * Math.PI * radius;
  return (
    <svg aria-hidden viewBox="0 0 14 14" className="size-3.5 shrink-0">
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        strokeWidth="2.5"
        className="stroke-foreground/14"
      />
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={`${length * fraction} ${length}`}
        transform="rotate(-90 7 7)"
        className="stroke-current"
      />
    </svg>
  );
}
