import type {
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
  MessageSquareTextIcon,
  MessagesSquareIcon,
  PauseIcon,
  PlayIcon,
  QuoteIcon,
  SplitIcon,
  UserIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Tip } from "./Tip";

export const KIND_ICON = {
  decide: SplitIcon,
  act: HandIcon,
  answer: MessageSquareTextIcon,
  request: QuoteIcon,
} as const;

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

export function BlockedChip({ blocked, onOpen }: { blocked: AgendaBlockedOn; onOpen: () => void }) {
  const Icon = BLOCKED_ICON[blocked.kind];
  return (
    <Tip label={blocked.label}>
      <Button
        size="sm-pill"
        variant="outline"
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
export function ThreadChip({ chip, onOpen }: { chip: AgendaThreadChip; onOpen: () => void }) {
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
        size="sm-pill"
        variant="outline"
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
  openThread: (row: AgendaRowViewV3, threadId: string) => void;
  openBlocked: (row: AgendaRowViewV3, blocked: AgendaBlockedOn) => void;
  openEta: (row: AgendaRowViewV3, eta: AgendaEta) => void;
};

export function AgendaRow({
  row,
  project,
  actions,
  current,
}: {
  row: AgendaRowViewV3;
  /** The project's name in All projects, otherwise null. */
  project: string | null;
  actions: RowActions;
  current: boolean;
}) {
  const Icon = KIND_ICON[row.kind];
  const request = row.kind === "request" ? row : null;
  const thread = request && request.thread.state !== "none" ? request.thread : null;
  const sub = [project, row.title && row.title !== project ? row.title : null].filter(Boolean);
  return (
    <li
      data-agenda-row={row.key}
      data-agenda-kind={row.kind}
      aria-current={current ? "true" : undefined}
      className={cn(
        "border-b border-border/60 px-3 py-1",
        !row.available && "opacity-60",
        current && "bg-accent/40",
      )}
    >
      <button
        type="button"
        disabled={!row.available}
        className="flex min-h-12 w-full items-start gap-2.5 rounded py-2 text-left"
        onClick={() => actions.open(row.key)}
      >
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-sm [overflow-wrap:anywhere]">{row.subject}</span>
          {sub.length > 0 ? (
            <span className="block truncate text-xs text-muted-foreground">{sub.join(" · ")}</span>
          ) : null}
          {row.promised ? <PromisedTag /> : null}
        </span>
        <time dateTime={row.at} className="shrink-0 pt-0.5 text-xs text-muted-foreground">
          {formatRelativeTimeLabel(row.at)}
        </time>
      </button>
      {request ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pb-2 pl-6.5">
          {request.state === "in_progress" ? (
            <EtaLabel
              eta={request.eta}
              onOpen={request.eta.quote ? () => actions.openEta(row, request.eta) : undefined}
            />
          ) : null}
          {request.blockedOn ? (
            <BlockedChip
              blocked={request.blockedOn}
              onOpen={() => actions.openBlocked(row, request.blockedOn!)}
            />
          ) : null}
          {thread ? (
            <ThreadChip
              chip={thread}
              onOpen={() => actions.openThread(row, thread.threadId)}
            />
          ) : null}
        </div>
      ) : null}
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
