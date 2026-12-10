import type {
  ZenBoardAsk,
  ZenBoardLimitLine,
  ZenBoardQuiet,
  ZenBoardRequest,
  ZenBoardRow as Row,
  ZenBoardSession,
  ZenBoardSessionState,
} from "@t3tools/client-runtime/state/zen-board";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  AlarmClockIcon,
  CheckCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  CircleHelpIcon,
  ClockIcon,
  LoaderIcon,
  PauseIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { InfoTime } from "../infoItems/InfoItemParts";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { EtaHistoryTrigger } from "./ZenEtaHistory";
import { useZenNow } from "./useZenQueue";
import { formatMinutes, minutesSince } from "./zenOverview.logic";

/** A project's mark on the board: its first two letters on a neutral tile. */
export function ZenMonogram({ name, className }: { name: string; className?: string }) {
  const letters = Array.from(name.trim()).slice(0, 2).join("").toUpperCase();
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-foreground/10 text-3xs leading-none font-semibold text-muted-foreground",
        className,
      )}
    >
      {letters}
    </span>
  );
}

/** How long ago, in the row's short units: 4m, 6h, 2d. */
function useAge() {
  const m = useMessages();
  const now = Date.parse(useZenNow());
  return (at: string) => {
    const minutes = minutesSince(at, now);
    return minutes === null ? "" : formatMinutes(minutes, m);
  };
}

function useAskLabel() {
  const gt = useGT();
  return (ask: ZenBoardAsk) => {
    switch (ask.kind) {
      case "approval":
        return gt({ context: "what a project asks of the user, an approval" })`Approval`;
      case "move":
        return gt({ context: "what a project asks of the user, an action" })`Your move`;
      case "questions":
        return ask.count === null
          ? gt({ context: "what a project asks of the user, one question" })`Question`
          : ask.count === 1
            ? gt({ context: "what a project asks of the user, one question" })`1 question`
            : gt({ context: "what a project asks of the user, several questions" })`${{
                count: ask.count,
              }} questions`;
    }
  };
}

const SESSION_ICON: Record<ZenBoardSessionState, typeof ClockIcon> = {
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  limited: ClockIcon,
  snoozed: AlarmClockIcon,
  idle: PauseIcon,
};

function useSessionLabel() {
  const gt = useGT();
  return (state: ZenBoardSessionState) => {
    switch (state) {
      case "working":
        return gt({ context: "a session is working" })`Working`;
      case "waiting":
        return gt({ context: "a session finished and its reply is not read" })`Reply waiting`;
      case "limited":
        return gt({ context: "a session waits for a usage limit to end" })`Limited`;
      case "snoozed":
        return gt({ context: "a session is snoozed" })`Snoozed`;
      case "idle":
        return gt({ context: "a session has nothing going on" })`Idle`;
    }
  };
}

const listButton =
  "flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-start text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-inset";

/** A project's sessions with their state; a pick opens that session. */
export function SessionList({
  sessions,
  onOpen,
}: {
  sessions: ReadonlyArray<ZenBoardSession>;
  onOpen: (thread: ScopedThreadRef) => void;
}) {
  const label = useSessionLabel();
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
      {sessions.map((session) => {
        const Icon = SESSION_ICON[session.state];
        return (
          <li key={`${session.thread.environmentId}:${session.thread.threadId}`}>
            <button type="button" className={listButton} onClick={() => onOpen(session.thread)}>
              <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 wrap-anywhere">{session.title ?? "-"}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{label(session.state)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** A project's open requests with their last progress and, when they have one, how their time moved. */
export function RequestList({
  requests,
  heading,
  onOpen,
}: {
  requests: ReadonlyArray<ZenBoardRequest>;
  heading: ReactNode;
  onOpen: (thread: ScopedThreadRef) => void;
}) {
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
      {requests.map((request) => (
        <li key={request.key} className="flex min-w-0 items-start gap-1">
          <button
            type="button"
            className={cn(listButton, "flex-1 flex-col gap-0.5")}
            onClick={() => onOpen(request.thread)}
          >
            <span className="line-clamp-2 wrap-anywhere">{request.text}</span>
            {request.lastNote === null ? null : (
              <span className="line-clamp-3 text-xs wrap-anywhere text-muted-foreground">
                {request.lastNote}
              </span>
            )}
          </button>
          {request.item.eta === undefined ? null : (
            <EtaHistoryTrigger
              item={request.item}
              heading={heading}
              className="mt-1.5 text-xs text-muted-foreground"
            />
          )}
        </li>
      ))}
    </ul>
  );
}

/** A reply the queue holds back, as one muted line with its headline; a click opens its session. */
export function QuietLine({
  line,
  onOpen,
}: {
  line: ZenBoardQuiet;
  onOpen: (thread: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const sessionLabel = useSessionLabel();
  return (
    <SharedTooltipTrigger
      label={gt`Open this session`}
      render={
        <button
          type="button"
          onClick={() => onOpen(line.thread)}
          className="flex min-w-0 cursor-pointer items-start gap-1.5 rounded-sm text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
    >
      <LoaderIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 wrap-anywhere">
        {line.headline.kind === "state" ? sessionLabel(line.headline.state) : line.headline.text}
      </span>
    </SharedTooltipTrigger>
  );
}

/** The quiet clock line of a session held by a usage limit. */
export function LimitLine({
  line,
  onOpen,
}: {
  line: ZenBoardLimitLine;
  onOpen: (thread: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const at =
    line.resumesAt === null
      ? null
      : new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(
          Date.parse(line.resumesAt),
        );
  return (
    <SharedTooltipTrigger
      label={line.resumes ? gt`Open this session, which continues by itself` : gt`Open this session`}
      render={
        <button
          type="button"
          onClick={() => onOpen(line.thread)}
          className="flex min-w-0 cursor-pointer items-start gap-1.5 rounded-sm text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
    >
      <ClockIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 wrap-anywhere">
        {at === null ? (
          <T context="a session held by a usage limit, with no known end">
            <Var>{line.title ?? "-"}</Var> · paused, reset unknown
          </T>
        ) : line.resumes ? (
          <T context="a session held by a usage limit continues by itself at a time">
            <Var>{line.title ?? "-"}</Var> · limited, continues at <Var>{at}</Var>
          </T>
        ) : (
          <T context="a session held by a usage limit that lifts at a time">
            <Var>{line.title ?? "-"}</Var> · limited until <Var>{at}</Var>
          </T>
        )}
      </span>
    </SharedTooltipTrigger>
  );
}

const cellButton =
  "min-w-0 cursor-pointer rounded-md text-start outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/**
 * One project: rank, project, what it says (and what is asked), sessions, requests and the time of
 * its last update, all on one baseline. Every part opens what it names.
 */
export function ZenBoardRow({
  row,
  name,
  selected,
  scrollIntoView,
  onOpenCard,
  onOpenProject,
  onOpenThread,
  onWriteTo,
}: {
  row: Row;
  name: string;
  selected: boolean;
  /** Called with the row's element while it is selected, so the board keeps it in view. */
  scrollIntoView: (element: HTMLElement | null) => void;
  onOpenCard: (row: Row) => void;
  onOpenProject: (row: Row) => void;
  onOpenThread: (thread: ScopedThreadRef) => void;
  /** A session picked in the sessions list: the card's reply goes to it. */
  onWriteTo: (thread: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const askLabel = useAskLabel();
  const sessionLabel = useSessionLabel();
  const age = useAge();
  const needs = row.section === "need";
  const headline = (() => {
    if (row.section === "answered" && row.answered !== null) {
      return (
        <span className="flex min-w-0 items-start gap-1.5 text-muted-foreground">
          <CheckCheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="wrap-anywhere">{row.answered.text}</span>
        </span>
      );
    }
    switch (row.headline.kind) {
      case "digest":
        return <span className="wrap-anywhere text-foreground">{row.headline.text}</span>;
      case "line":
        return (
          <span className="flex min-w-0 items-start gap-1.5 text-muted-foreground">
            {row.headline.pending ? (
              <LoaderIcon
                role="img"
                aria-label={gt`Summary pending`}
                className="mt-0.5 size-3.5 shrink-0"
              />
            ) : (
              <CircleHelpIcon
                role="img"
                aria-label={gt`Not summarised`}
                className="mt-0.5 size-3.5 shrink-0"
              />
            )}
            <span className="wrap-anywhere">{row.headline.text}</span>
          </span>
        );
      case "state":
        return <span className="text-muted-foreground">{sessionLabel(row.headline.state)}</span>;
    }
  })();
  const open = row.card !== null || row.latest !== null;
  const sessionCount = row.sessions.length;
  const requestCount = row.requests.length;
  const sessionsLabel = gt`${plural(
    { count: sessionCount },
    {
      one: part`${{ count: sessionCount }} session`,
      other: part`${{ count: sessionCount }} sessions`,
    },
  )}`;
  const requestsLabel = gt`${plural(
    { count: requestCount },
    {
      one: part`${{ count: requestCount }} request`,
      other: part`${{ count: requestCount }} requests`,
    },
  )}`;
  return (
    <div
      ref={selected ? scrollIntoView : undefined}
      data-zen-board-row={row.key}
      data-selected={selected ? "" : undefined}
      className={cn(
        "grid [contain-intrinsic-size:auto_4rem] [content-visibility:auto] grid-cols-[22px_minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-1 rounded-lg px-1.5 py-2.5 text-sm hover:bg-foreground/5 @[600px]:grid-cols-[28px_190px_minmax(0,1fr)_150px_160px_88px] @[600px]:gap-x-4 @[600px]:px-3",
        selected && "bg-foreground/[0.07]",
      )}
    >
      <span
        className={cn(
          "col-start-1 row-start-1 flex h-5 items-center justify-end text-xs font-semibold tabular-nums @[600px]:col-auto @[600px]:row-auto",
          needs ? "text-warning-foreground" : "text-muted-foreground",
        )}
      >
        {row.section === "answered" ? (
          <CheckCheckIcon aria-hidden className="size-3.5" />
        ) : row.rank !== null ? (
          row.rank
        ) : row.working > 0 ? (
          <LoaderIcon aria-hidden className="size-3.5" />
        ) : null}
      </span>
      <SharedTooltipTrigger
        label={gt`Open ${{ name }}: its sessions and requests`}
        render={
          <button
            type="button"
            onClick={() => onOpenProject(row)}
            className={cn(
              cellButton,
              "col-start-2 row-start-1 flex items-center gap-2 text-sm leading-5 font-semibold text-foreground @[600px]:col-auto @[600px]:row-auto",
            )}
          />
        }
      >
        <ZenMonogram name={name} />
        <span className="min-w-0 wrap-anywhere">{name}</span>
      </SharedTooltipTrigger>
      <div className="col-span-2 col-start-2 row-start-2 flex min-w-0 flex-col gap-1 @[600px]:col-span-1 @[600px]:col-auto @[600px]:row-auto">
        <SharedTooltipTrigger
          label={row.card !== null ? gt`Open this item as a card` : gt`Open the latest session`}
          render={
            <button
              type="button"
              disabled={!open}
              onClick={() => onOpenCard(row)}
              className={cn(cellButton, "flex flex-col gap-0.5 text-sm leading-5")}
            />
          }
        >
          {headline}
          <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {row.section === "answered" && row.answered !== null ? (
              <span className="flex items-center gap-1">
                <T context="the user answered a card, followed by the time">You answered</T>
                <InfoTime at={row.answered.at} />
              </span>
            ) : null}
            {row.ask === null ? null : (
              <span className={cn(needs && "font-medium text-warning-foreground")}>
                {askLabel(row.ask)}
              </span>
            )}
            {row.topic === null ? null : <span className="wrap-anywhere">{row.topic}</span>}
            {row.at === null ? null : (
              <span>
                <T context="how long ago an item arrived, such as 4m ago">
                  <Var>{age(row.at)}</Var> ago
                </T>
              </span>
            )}
          </span>
        </SharedTooltipTrigger>
        {row.limitLines.map((line) => (
          <LimitLine key={line.thread.threadId} line={line} onOpen={onOpenThread} />
        ))}
        {row.quiet.map((line) => (
          <QuietLine key={line.key} line={line} onOpen={onOpenThread} />
        ))}
      </div>
      <div className="hidden min-w-0 @[600px]:col-auto @[600px]:row-auto @[600px]:block">
        {row.sessions.length === 0 ? null : (
          <Popover>
            <SharedTooltipTrigger
              label={gt`Show its sessions`}
              render={
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      className={cn(cellButton, "text-xs leading-5 text-muted-foreground")}
                    />
                  }
                />
              }
            >
              {sessionsLabel}
              {row.working > 0 ? (
                <>
                  {" · "}
                  <span className="text-foreground">
                    <T context="how many of a project's sessions are working">
                      <Var>{row.working}</Var> working
                    </T>
                  </span>
                </>
              ) : null}
            </SharedTooltipTrigger>
            <PopoverPopup width="md" align="start">
              <SessionList sessions={row.sessions} onOpen={onWriteTo} />
            </PopoverPopup>
          </Popover>
        )}
      </div>
      <div
        className={cn(
          "col-span-2 col-start-2 row-start-3 min-w-0 @[600px]:col-auto @[600px]:row-auto",
          requestCount === 0 && "@max-[599px]:hidden",
        )}
      >
        {row.requests.length === 0 ? null : (
          <Popover>
            <SharedTooltipTrigger
              label={gt`Show your open requests here`}
              render={
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      className={cn(cellButton, "text-xs leading-5 text-muted-foreground")}
                    />
                  }
                />
              }
            >
              {requestsLabel}
              {row.requestsQuietSince === null ? null : (
                <>
                  {" · "}
                  <T context="how long a project's requests have had no progress">
                    quiet <Var>{age(row.requestsQuietSince)}</Var>
                  </T>
                </>
              )}
            </SharedTooltipTrigger>
            <PopoverPopup width="lg" align="start">
              <RequestList
                requests={row.requests}
                heading={<span className="truncate">{name}</span>}
                onOpen={onOpenThread}
              />
            </PopoverPopup>
          </Popover>
        )}
      </div>
      <SharedTooltipTrigger
        label={row.updatedAt === null ? gt`Last update` : fullDate(row.updatedAt)}
        render={
          <span className="col-start-3 row-start-1 text-end text-xs leading-5 text-muted-foreground @[600px]:col-auto @[600px]:row-auto" />
        }
      >
        {row.updatedAt === null ? null : (
          <InfoTime at={row.updatedAt} className="whitespace-normal" />
        )}
      </SharedTooltipTrigger>
    </div>
  );
}

const fullDate = (at: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" }).format(
    Date.parse(at),
  );
