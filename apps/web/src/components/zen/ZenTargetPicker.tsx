import { useGT } from "gt-react";
import { AtSignIcon, CheckIcon, MessageCircleQuestionIcon, XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ZenTarget } from "./zenTargets";
import type { ZenSendTiming } from "./useZenSendMessage";

/** The sessions an @ in the reply offers, filtered as he types; Up, Down and Enter pick one. */
export function ZenTargetPicker({
  matches,
  highlighted,
  onPick,
}: {
  matches: ReadonlyArray<ZenTarget>;
  highlighted: number;
  onPick: (target: ZenTarget) => void;
}) {
  const gt = useGT();
  if (matches.length === 0)
    return <p className="m-0 px-1 py-1 text-sm text-muted-foreground">{gt`No session matches`}</p>;
  return (
    <ul
      role="listbox"
      aria-label={gt`Sessions`}
      className="m-0 flex max-h-56 list-none flex-col overflow-y-auto p-0"
    >
      {matches.map((target, index) => (
        <li
          key={
            target.ref === null
              ? `new:${target.newIn?.projectId}`
              : `${target.ref.environmentId}:${target.ref.threadId}`
          }
          role="option"
          aria-selected={index === highlighted}
        >
          <button
            type="button"
            onClick={() => onPick(target)}
            className={cn(
              "flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-start text-sm outline-none",
              index === highlighted ? "bg-accent text-foreground" : "text-muted-foreground",
            )}
          >
            <span className="truncate text-foreground">{target.title}</span>
            {target.project ? <span className="shrink-0 truncate">{target.project}</span> : null}
            <span className="flex-1" />
            {target.summary ? (
              <span className="min-w-0 shrink truncate text-xs">{target.summary}</span>
            ) : null}
            {target.empty === true ? (
              <span className="shrink-0 text-xs">{gt`No messages`}</span>
            ) : target.state ? (
              <span className="shrink-0 text-xs">{target.state}</span>
            ) : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The session the reply goes to, with when it lands there; a click reopens the picker. */
export function ZenTargetChip({
  target,
  timing,
  sent,
  onTiming,
  onReopen,
  onClear,
}: {
  target: ZenTarget;
  timing: ZenSendTiming;
  sent: boolean;
  onTiming: (timing: ZenSendTiming) => void;
  onReopen: () => void;
  onClear: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <SharedTooltipTrigger
        label={gt`Pick another session`}
        render={
          <button
            type="button"
            onClick={onReopen}
            className="inline-flex min-w-0 items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        <AtSignIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{target.title}</span>
        {sent ? <CheckIcon className="size-3.5 shrink-0" aria-label={gt`Sent`} /> : null}
      </SharedTooltipTrigger>
      {target.newIn !== null ? null : (
        <span className="inline-flex rounded-md border border-border/60 p-0.5" role="group">
          {(["after", "interrupt"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={timing === value}
              onClick={() => onTiming(value)}
              className={cn(
                "rounded px-2 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                timing === value ? "bg-accent text-foreground" : "text-muted-foreground",
              )}
            >
              {value === "after" ? gt`After this turn` : gt`Interrupt now`}
            </button>
          ))}
        </span>
      )}
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Write to the card's thread instead`}
        title={gt`Write to the card's thread instead`}
        onClick={onClear}
      >
        <XIcon />
      </Button>
    </div>
  );
}

/**
 * A picked session's live view: its headline, what it does now with its ETA, and his open
 * requests there. What is not known says unknown, never a guess.
 */
export function ZenSessionPeek({
  headline,
  state,
  requests,
}: {
  headline: string | null;
  state: string | null;
  requests: ReadonlyArray<string>;
}) {
  const gt = useGT();
  return (
    <div data-zen-peek="" className="flex flex-col gap-1.5 text-sm">
      <p className="m-0 font-medium text-foreground">{headline ?? gt`Unknown`}</p>
      <p className="m-0 flex items-center gap-2 text-muted-foreground">
        <span>{state ?? gt`Unknown`}</span>
        <span aria-hidden>·</span>
        <span>{gt`ETA unknown`}</span>
      </p>
      {requests.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-muted-foreground">
          {requests.map((request) => (
            <li key={request} className="truncate">
              {request}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The session a follow-up is asked of; one control, not a suggestion. A click leaves the follow-up. */
export function ZenAskChip({ project, onLeave }: { project: string | null; onLeave: () => void }) {
  const gt = useGT();
  return (
    <div data-zen-ask-chip="" className="flex items-center gap-1.5">
      <span className="inline-flex min-w-0 items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-sm text-foreground">
        <MessageCircleQuestionIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{gt`Ask ${{ project: project ?? gt`the session` }}`}</span>
      </span>
      <Button
        size="icon-sm"
        variant="ghost-muted"
        aria-label={gt`Leave the follow-up`}
        title={gt`Leave the follow-up (Esc)`}
        onClick={onLeave}
      >
        <XIcon />
      </Button>
    </div>
  );
}
