import type { AgendaRowSource } from "@t3tools/client-runtime/state/agenda";
import type {
  AgendaAnswerView,
  AgendaBlockedOn,
  AgendaEta,
  AgendaRowViewV3,
  AgendaThreadChip,
} from "@t3tools/client-runtime/state/agenda-v3";
import { AGENDA_PROMISED_LABEL } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT, useLocale, useMessages } from "gt-react";
import {
  ClockAlertIcon,
  CircleCheckIcon,
  ExternalLinkIcon,
  HandIcon,
  HandshakeIcon,
  HourglassIcon,
  MessageCirclePlusIcon,
  MessagesSquareIcon,
  PauseIcon,
  PlayIcon,
  MessageSquareOffIcon,
  RotateCcwIcon,
  Undo2Icon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { cn } from "~/lib/utils";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Tip } from "./Tip";

/** Host/project label: muted host and slash, normal-colour project, single-line truncated. */
export function SourceChip({ source }: { source: AgendaRowSource }) {
  return (
    <Tip label={source.full}>
      <span data-agenda-source="" className="min-w-0 shrink truncate text-xs">
        {source.host ? <span className="text-muted-foreground">{source.host}</span> : null}
        {source.host && source.project ? (
          <span className="px-px text-muted-foreground">/</span>
        ) : null}
        {source.project ? <span className="text-foreground">{source.project}</span> : null}
      </span>
    </Tip>
  );
}

/** Marks a row the agent promised on its own. */
export function PromisedTag() {
  const m = useMessages();
  return (
    <span
      data-agenda-promised=""
      className="inline-flex items-center gap-1 text-xs text-muted-foreground"
    >
      <HandshakeIcon className="size-3.5" />
      {m(AGENDA_PROMISED_LABEL)}
    </span>
  );
}

const BLOCKED_ICON = {
  user: UserIcon,
  session: MessagesSquareIcon,
  external: ExternalLinkIcon,
  job: HourglassIcon,
} as const;

const clock = (iso: string, locale: string) =>
  new Date(iso).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });

/** The estimate exactly as the server stated it; the client formats the given time and never computes one. */
export function EtaLabel({ eta, onOpen }: { eta: AgendaEta; onOpen?: (() => void) | undefined }) {
  const gt = useGT();
  const locale = useLocale();
  const time = (iso: string) => clock(iso, locale);
  const late = eta.status === "overdue";
  const text =
    eta.status === "stated" && eta.at
      ? time(eta.at)
      : late && eta.at
        ? gt`late, now ${{ time: time(eta.at) }}`
        : late && eta.since
          ? gt`overdue since ${{ time: time(eta.since) }}`
          : eta.status === "asked"
            ? gt`ETA asked`
            : gt`No ETA`;
  const className = cn(
    "text-xs tabular-nums",
    late ? "text-warning-foreground" : "text-muted-foreground",
  );
  return eta.quote && onOpen ? (
    <Button
      size="xs"
      variant={late ? "ghost-warning" : "ghost-muted"}
      data-agenda-eta=""
      onClick={onOpen}
    >
      <ClockAlertIcon />
      <span className="tabular-nums">{text}</span>
    </Button>
  ) : (
    <span data-agenda-eta="" className={cn("inline-flex items-center gap-1", className)}>
      <ClockAlertIcon className="size-3.5" />
      {text}
    </span>
  );
}

export function BlockedChip({
  blocked,
  onOpen,
  plain,
}: {
  blocked: AgendaBlockedOn;
  onOpen: () => void;
  plain?: boolean;
}) {
  const Icon = BLOCKED_ICON[blocked.kind];
  return (
    <Tip label={blocked.label}>
      <Button
        size={plain ? "xs" : "sm-pill"}
        variant={plain ? "ghost-muted" : "outline"}
        data-agenda-blocked={blocked.kind}
        className="max-w-full min-w-0"
        onClick={onOpen}
      >
        <Icon />
        <span className="min-w-0 truncate">{blocked.label}</span>
      </Button>
    </Tip>
  );
}

const THREAD_ICON = {
  running: { Icon: PlayIcon, tone: "text-success-foreground" },
  waiting_on_you: { Icon: HandIcon, tone: "text-warning-foreground" },
  idle: { Icon: PauseIcon, tone: "text-muted-foreground" },
  done: { Icon: CircleCheckIcon, tone: "text-success-foreground" },
  unknown: { Icon: ClockAlertIcon, tone: "text-muted-foreground" },
} as const;

/** The thread doing a request's work, with its state; a passive "No thread" while none exists. */
export function ThreadChip({
  chip,
  onOpen,
  plain,
}: {
  chip: AgendaThreadChip;
  onOpen: () => void;
  plain?: boolean;
}) {
  const gt = useGT();
  if (chip.state === "none") {
    return (
      <Tip label={gt`Thread: none yet`}>
        <span
          data-agenda-thread="none"
          className="inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs text-muted-foreground"
        >
          <MessageCirclePlusIcon className="size-3.5" />
          {gt`No thread`}
        </span>
      </Tip>
    );
  }
  const { Icon, tone } = THREAD_ICON[chip.state];
  const state =
    chip.state === "running"
      ? gt`Running`
      : chip.state === "waiting_on_you"
        ? gt`Waiting on you`
        : chip.state === "idle"
          ? gt`Idle`
          : chip.state === "done"
            ? gt`Done`
            : gt`State unknown`;
  return (
    <Tip label={gt`${{ state }}: open ${{ name: chip.name }}`}>
      <Button
        size={plain ? "xs" : "sm-pill"}
        variant={plain ? "ghost-muted" : "outline"}
        data-agenda-thread={chip.state}
        aria-label={gt`${{ state }}: open ${{ name: chip.name }}`}
        className="max-w-full min-w-0"
        onClick={onOpen}
      >
        <Icon className={tone} />
        <span className="min-w-0 truncate">{chip.name}</span>
      </Button>
    </Tip>
  );
}

export type RowActions = {
  open: (key: string) => void;
  openAnswer: (row: AgendaAnswerView) => void;
  openThread: (row: AgendaRowViewV3, threadId: string) => void;
  openBlocked: (row: AgendaRowViewV3, blocked: AgendaBlockedOn) => void;
  openEta: (row: AgendaRowViewV3, eta: AgendaEta) => void;
};

/** An answer row's dismiss control: pending while the call runs, its error with Retry after a failure. */
export type RowDismiss = {
  readonly pending: boolean;
  readonly error: string | null;
  readonly onDismiss: () => void;
};

export function AgendaRow({
  row,
  source,
  actions,
  current,
  dismiss,
}: {
  row: AgendaRowViewV3;
  /** The host/project label in All projects, otherwise null. */
  source: AgendaRowSource | null;
  actions: RowActions;
  current: boolean;
  dismiss?: RowDismiss | undefined;
}) {
  const gt = useGT();
  const request = row.kind === "request" ? row : null;
  const thread = request && request.thread.state !== "none" ? request.thread : null;
  const titleText = row.title && row.title !== source?.project ? row.title : null;
  const status = request
    ? [
        request.state === "in_progress" ? (
          <EtaLabel
            key="eta"
            eta={request.eta}
            onOpen={request.eta.quote ? () => actions.openEta(row, request.eta) : undefined}
          />
        ) : null,
        request.blockedOn ? (
          <BlockedChip
            key="blocked"
            plain
            blocked={request.blockedOn}
            onOpen={() => actions.openBlocked(row, request.blockedOn!)}
          />
        ) : null,
        thread ? (
          <ThreadChip
            key="thread"
            plain
            chip={thread}
            onOpen={() => actions.openThread(row, thread.threadId)}
          />
        ) : null,
      ].filter(Boolean)
    : [];
  const context = [row.kind === "answer" ? row.questionText : null, titleText].filter(Boolean);
  const hasInlineMeta = status.length > 0 || row.promised;
  return (
    <li
      data-agenda-row={row.key}
      data-agenda-kind={row.kind}
      aria-current={current ? "true" : undefined}
      className={cn(
        "relative min-h-11 border-b border-border/60 px-3 py-1.5",
        !row.available && "opacity-60",
        current && "bg-accent/40",
      )}
    >
      <div className="flex items-start gap-1">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <button
            type="button"
            data-agenda-open=""
            disabled={!row.available}
            className="flex min-w-0 flex-col gap-0.5 rounded text-left after:absolute after:inset-0"
            onClick={() =>
              row.kind === "answer" ? actions.openAnswer(row) : actions.open(row.key)
            }
            onKeyDown={(event) => {
              if (!dismiss || (event.key !== "Delete" && event.key !== "Backspace")) return;
              event.preventDefault();
              dismiss.onDismiss();
            }}
          >
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{row.subject}</span>
              <time dateTime={row.at} className="shrink-0 text-xs text-muted-foreground">
                {formatRelativeTimeLabel(row.at)}
              </time>
            </span>
          </button>
          {source || context.length > 0 || hasInlineMeta ? (
            <div className="flex min-w-0 items-center gap-x-2 overflow-hidden">
              {source ? <SourceChip source={source} /> : null}
              {context.length > 0 ? (
                <span
                  data-agenda-question={row.kind === "answer" && row.questionText ? "" : undefined}
                  className="min-w-0 shrink truncate text-xs text-muted-foreground"
                >
                  {context.join(" · ")}
                </span>
              ) : null}
              {hasInlineMeta ? (
                <span className="relative z-10 inline-flex min-w-0 shrink items-center gap-x-2 overflow-hidden">
                  {status}
                  {row.promised ? <PromisedTag /> : null}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        {dismiss ? (
          <Tip label={gt`Dismiss`}>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              data-agenda-dismiss=""
              aria-label={gt`Dismiss`}
              aria-busy={dismiss.pending}
              disabled={dismiss.pending}
              className="relative z-10 shrink-0"
              onClick={dismiss.onDismiss}
            >
              {dismiss.pending ? <Spinner tone="muted" className="size-4" /> : <XIcon />}
            </Button>
          </Tip>
        ) : null}
      </div>
      {dismiss?.error ? (
        <div role="alert" className="relative z-10 flex items-center gap-2 pt-1 text-xs">
          <span className="min-w-0 flex-1 text-destructive-foreground [overflow-wrap:anywhere]">
            {dismiss.error}
          </span>
          <Button size="xs" variant="outline" onClick={dismiss.onDismiss}>
            <RotateCcwIcon />
            {gt`Retry`}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/** Stands where a dismissed answer row was for the undo window, with focus on Undo. */
export function AnswerUndoRow({
  pending,
  error,
  onUndo,
}: {
  pending: boolean;
  error: string | null;
  onUndo: () => void;
}) {
  const gt = useGT();
  return (
    <li data-agenda-undo="" className="border-b border-border/60 px-3 py-1">
      <div className="flex min-h-12 items-center gap-2.5 py-2">
        <MessageSquareOffIcon className="size-4 shrink-0 text-muted-foreground" />
        {error ? (
          <span
            role="alert"
            className="min-w-0 flex-1 text-xs text-destructive-foreground [overflow-wrap:anywhere]"
          >
            {error}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        <Button
          ref={(button) => {
            const active = button?.ownerDocument.activeElement;
            if (button && (!active || active === button.ownerDocument.body)) button.focus();
          }}
          size="xs"
          variant="outline"
          data-agenda-undo-button=""
          aria-busy={pending}
          disabled={pending}
          onClick={onUndo}
        >
          {pending ? (
            <Spinner tone="muted" className="size-4" />
          ) : error ? (
            <RotateCcwIcon />
          ) : (
            <Undo2Icon />
          )}
          {error ? gt`Retry` : gt`Undo`}
        </Button>
      </div>
    </li>
  );
}

/** Starts the thread for a request that has none; its failure stays beside it. */
export function StartThreadButton({
  pending,
  failure,
  onStart,
}: {
  pending: boolean;
  failure: string | undefined;
  onStart: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Tip label={gt`Start a thread for this request; your text is its first message`}>
        <Button
          size="sm"
          data-agenda-start-thread=""
          disabled={pending}
          aria-busy={pending}
          onClick={onStart}
        >
          <MessageCirclePlusIcon />
          {gt`Start thread`}
        </Button>
      </Tip>
      {failure ? (
        <span role="alert" className="text-xs text-destructive-foreground">
          {failure}
        </span>
      ) : null}
    </div>
  );
}
