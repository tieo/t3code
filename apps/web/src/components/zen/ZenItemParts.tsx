import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BanIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleHelpIcon,
  ClockIcon,
  CornerDownRightIcon,
  FileTextIcon,
  HourglassIcon,
  LoaderCircleIcon,
  PinIcon,
  TimerOffIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "~/timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ZEN_FOLD_CHARACTERS, type ZenSectionEnd } from "./zen.logic";
import { useZenNow } from "./useZenQueue";

/** The one line that says what an item is about: its project and its thread. */
export function ZenMeta({
  project,
  threadTitle,
  onOpenProject,
  onOpenThread,
  actions,
}: {
  project: ProjectFaviconProject | null;
  threadTitle: string;
  onOpenProject: () => void;
  onOpenThread: () => void;
  actions?: ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="-ms-2 flex min-h-9 min-w-0 items-center gap-1">
      {project ? (
        <>
          <SharedTooltipTrigger
            label={gt`Show what waits in ${{ project: project.title }}`}
            render={
              <button
                type="button"
                onClick={onOpenProject}
                className="inline-flex min-w-0 shrink items-center gap-2 rounded-lg px-2 py-1 text-sm text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              />
            }
          >
            <ProjectFavicon project={project} className="size-3.5 shrink-0" />
            <span className="truncate">{project.title}</span>
          </SharedTooltipTrigger>
          <span className="text-muted-foreground/50" aria-hidden>
            /
          </span>
        </>
      ) : null}
      <SharedTooltipTrigger
        label={gt`Open the thread`}
        render={
          <button
            type="button"
            onClick={onOpenThread}
            className="min-w-0 shrink truncate rounded-lg px-2 py-1 text-start text-sm text-muted-foreground/80 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        {threadTitle}
      </SharedTooltipTrigger>
      <span className="flex-1" />
      {actions}
      <Button
        size="icon"
        variant="ghost-muted"
        aria-label={gt`Open the thread`}
        title={gt`Open the thread (O)`}
        onClick={onOpenThread}
      >
        <ArrowUpRightIcon />
      </Button>
    </div>
  );
}

/** Splits a long message at a paragraph so its fold never cuts a sentence. */
function foldPoint(text: string): number {
  if (text.length <= ZEN_FOLD_CHARACTERS * 1.5) return text.length;
  const paragraph = text.lastIndexOf("\n\n", ZEN_FOLD_CHARACTERS);
  if (paragraph > ZEN_FOLD_CHARACTERS / 2) return paragraph;
  const sentence = text.lastIndexOf(". ", ZEN_FOLD_CHARACTERS);
  return sentence > ZEN_FOLD_CHARACTERS / 2 ? sentence + 1 : ZEN_FOLD_CHARACTERS;
}

/** The agent's own words. A long message shows its start; Read all opens the rest in place. */
export function ZenWords({
  text,
  threadRef,
  className,
}: {
  text: string;
  threadRef?: ScopedThreadRef | undefined;
  className?: string;
}) {
  const gt = useGT();
  const fold = foldPoint(text);
  const [open, setOpen] = useState(false);
  // The meter follows the scroll directly, so scrolling a long message renders nothing.
  const meterFill = useRef<HTMLElement | null>(null);
  const meterText = useRef<HTMLElement | null>(null);
  const words = (
    <ChatMarkdown
      text={open || fold === text.length ? text : text.slice(0, fold)}
      cwd={undefined}
      threadRef={threadRef}
      className="text-base leading-relaxed text-pretty text-muted-foreground max-sm:text-sm [@media(max-height:700px)]:text-sm [&_strong]:font-medium [&_strong]:text-foreground"
    />
  );
  if (fold === text.length) return <div className={className}>{words}</div>;
  const characters = text.length.toLocaleString();
  const minutes = Math.max(1, Math.round(text.split(/\s+/).length / 230));
  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {open ? (
        <div
          className={cn(
            "max-h-[min(440px,55vh)] overflow-auto pe-4 [@media(max-height:700px)]:max-h-[230px]",
          )}
          onScroll={(event) => {
            const box = event.currentTarget;
            const percent = Math.round(
              (100 * box.scrollTop) / Math.max(1, box.scrollHeight - box.clientHeight),
            );
            if (meterFill.current) meterFill.current.style.width = `${percent}%`;
            if (meterText.current) meterText.current.textContent = `${percent} %`;
          }}
        >
          {words}
        </div>
      ) : (
        <div className="max-h-[13.5em] overflow-hidden mask-b-from-60%">{words}</div>
      )}
      <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground tabular-nums">
        {open ? (
          <span className="flex items-center gap-2.5" role="img" aria-label={gt`Reading progress`}>
            <span className="h-[3px] w-24 overflow-hidden rounded-full bg-border">
              <i ref={meterFill} className="block h-full w-0 rounded-full bg-muted-foreground" />
            </span>
            <span ref={meterText}>0 %</span>
            <T>
              of <Var>{characters}</Var> characters
            </T>
          </span>
        ) : (
          <>
            <Button
              variant="outline"
              size="sm"
              title={gt`Open the whole message here`}
              onClick={() => setOpen(true)}
            >
              <FileTextIcon />
              <T>Read all</T>
            </Button>
            <T>
              <Var>{characters}</Var> characters · <Var>{minutes}</Var> min
            </T>
          </>
        )}
      </div>
    </div>
  );
}

/** The user's own request an item answers, quoted so the answer reads against it. */
export function ZenYouAsked({ text, at }: { text: string; at: string }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const m = useMessages();
  const now = useZenNow();
  const when = formatDayAwareTimestamp(at, timestampFormat, Date.parse(now), undefined, m);
  return (
    <figure className="m-0 rounded-2xl bg-muted/50 px-4 pt-3 pb-3.5">
      <figcaption className="mb-1 text-xs text-muted-foreground">
        <T>
          You asked · <Var>{when}</Var>
        </T>
      </figcaption>
      <blockquote className="m-0 text-base whitespace-pre-wrap text-foreground wrap-anywhere">
        {text}
      </blockquote>
    </figure>
  );
}

/** Where the work on a request stands: its last progress note, or that none came yet. */
export function ZenProgress({ note, at }: { note: string | null; at: string | null }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const m = useMessages();
  const now = useZenNow();
  // With no note and no time there is nothing to say, so no line says so.
  if (note === null && at === null) return null;
  return (
    <p className="m-0 grid grid-cols-[1.375rem_minmax(0,1fr)_auto] items-start gap-2.5 text-sm text-foreground">
      <CornerDownRightIcon className="mt-0.5 size-4 text-success" aria-hidden />
      <span className="wrap-anywhere">{note ?? <T>No progress reported yet</T>}</span>
      {at ? (
        <time className="pt-0.5 text-xs text-muted-foreground tabular-nums" dateTime={at}>
          {formatDayAwareTimestamp(at, timestampFormat, Date.parse(now), undefined, m)}
        </time>
      ) : null}
    </p>
  );
}

/** What a request waits on now, as the thread working on it last said. */
export function ZenWaiting({
  until,
  waitingFor,
}: {
  until: string | null;
  waitingFor: string | null;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const m = useMessages();
  const gt = useGT();
  const now = useZenNow();
  return (
    <p className="m-0 grid grid-cols-[1.375rem_minmax(0,1fr)_auto] items-start gap-2.5 text-sm text-muted-foreground">
      <HourglassIcon className="mt-0.5 size-4" role="img" aria-label={gt`Waiting`} />
      <span className="wrap-anywhere">{waitingFor}</span>
      {until ? (
        <time className="pt-0.5 text-xs tabular-nums" dateTime={until}>
          {formatUpcomingTimestamp(until, timestampFormat, Date.parse(now), undefined, m)}
        </time>
      ) : null}
    </p>
  );
}

/** Marks the agent's message as the answer to the request quoted above it. */
export function ZenAnswerMark({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-[1.375rem_minmax(0,1fr)] gap-2.5">
      <CircleCheckIcon className="mt-1 size-4.5 text-success" aria-hidden />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

const ENDED = {
  elsewhere: { icon: CheckCheckIcon, tone: "bg-success/10", iconTone: "text-success" },
  unknown: { icon: CircleHelpIcon, tone: "bg-warning/10", iconTone: "text-warning" },
  cancelled: { icon: BanIcon, tone: "bg-muted", iconTone: "text-muted-foreground" },
  expired: { icon: TimerOffIcon, tone: "bg-muted", iconTone: "text-muted-foreground" },
  gone: { icon: CircleDashedIcon, tone: "bg-muted", iconTone: "text-muted-foreground" },
} satisfies Record<ZenSectionEnd, unknown>;

/** How a request (or the whole item, with a way on) ended somewhere else while it was shown. */
export function ZenEnded({
  end,
  onNext,
  onOpenThread,
}: {
  end: ZenSectionEnd;
  onNext?: () => void;
  /** Where the user sees whether an answer of unknown outcome went out. */
  onOpenThread?: () => void;
}) {
  const gt = useGT();
  const { icon: Icon, tone, iconTone } = ENDED[end];
  return (
    <div
      role="status"
      className={cn(
        "flex flex-wrap items-center gap-2.5 rounded-2xl text-sm text-foreground",
        tone,
        onNext ? "py-2.5 ps-3.5 pe-2.5" : "px-3.5 py-2",
      )}
    >
      <Icon className={cn("size-4.5", iconTone)} aria-hidden />
      <span className="min-w-0 flex-1 basis-40">
        {end === "elsewhere" ? (
          <T>Answered elsewhere</T>
        ) : end === "unknown" ? (
          <T>Unknown whether your answer went out</T>
        ) : end === "cancelled" ? (
          <T>Cancelled</T>
        ) : end === "expired" ? (
          <T>Expired</T>
        ) : (
          <T>No longer waiting</T>
        )}
      </span>
      {end === "unknown" && onOpenThread ? (
        <Button size="sm" variant="outline" className="ms-auto" onClick={onOpenThread}>
          <T>Open the thread</T>
          <ArrowUpRightIcon />
        </Button>
      ) : null}
      {onNext ? (
        <Button size="lg" title={gt`Go to the next item`} onClick={onNext}>
          <T>Next</T>
          <ChevronRightIcon />
        </Button>
      ) : null}
    </div>
  );
}

/** What to do with something that only needs reading. */
export function ZenReadActions({
  pending,
  onDone,
  onKeep,
  remind,
}: {
  /** A Done or Keep given here, on its way or waiting to be sent. */
  pending: { readonly action: "done" | "keep" | "snooze"; readonly sending: boolean } | null;
  onDone: () => void;
  /** Null when there is nothing to keep, such as a thread already pinned. */
  onKeep: (() => void) | null;
  remind: ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
      <Button
        size="xl"
        disabled={pending !== null}
        data-zen-primary=""
        title={gt`Mark as read and go on (Enter)`}
        className="max-sm:col-span-2"
        onClick={onDone}
      >
        {pending?.action !== "done" ? (
          <CheckIcon />
        ) : pending.sending ? (
          <LoaderCircleIcon className="animate-spin" />
        ) : (
          <ClockIcon />
        )}
        <T>Done</T>
      </Button>
      {onKeep ? (
        <Button
          size="xl"
          variant="outline"
          disabled={pending !== null}
          title={gt`Pin the thread and mark it read`}
          className="max-sm:col-span-1"
          onClick={onKeep}
        >
          {pending?.action !== "keep" ? (
            <PinIcon />
          ) : pending.sending ? (
            <LoaderCircleIcon className="animate-spin" />
          ) : (
            <ClockIcon />
          )}
          <T>Keep</T>
        </Button>
      ) : null}
      {remind}
    </div>
  );
}
