import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  CircleHelpIcon,
  ClockIcon,
  CornerDownLeftIcon,
  EllipsisIcon,
  FileTextIcon,
  LoaderCircleIcon,
  LoaderIcon,
  PinIcon,
  UserIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ZenExternalLink } from "./ZenExternalLink";
import type { ZenDigestView } from "./zenDigest.logic";
import type { ZenRunFailureCard } from "./zenRunFailure";
import { useZenNow } from "./useZenQueue";
import { zenCardTime } from "./zenCardTime";

/**
 * The one quiet line above a card: the project, the time it arrived, and the more menu. The topic
 * is not here: the card's title already says it. It never wraps.
 */
export function ZenCardHeader({
  project,
  since,
  onOpenProject,
  onOpenThread,
  contextMissing = [],
  more,
}: {
  project: ProjectFaviconProject | null;
  /** Terms a reader arriving cold still cannot follow; a quiet mark beside the time lists them. */
  contextMissing?: ReadonlyArray<string> | undefined;
  /** When the item arrived, in epoch milliseconds. */
  since: number;
  onOpenProject: () => void;
  onOpenThread: () => void;
  more: React.ReactNode;
}) {
  const gt = useGT();
  const now = useZenNow();
  const at = new Date(since).toISOString();
  return (
    <div className="-ms-2 flex min-h-9 min-w-0 flex-nowrap items-center gap-1 text-sm text-muted-foreground">
      {project ? (
        <SharedTooltipTrigger
          label={gt`Show what waits in ${{ project: project.title }}`}
          render={
            <button
              type="button"
              onClick={onOpenProject}
              className="inline-flex min-w-0 shrink items-center gap-2 rounded-lg px-2 py-1 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            />
          }
        >
          <ProjectFavicon project={project} className="size-5 shrink-0 [&_svg]:grayscale" />
          <span className="truncate text-foreground">{project.title}</span>
        </SharedTooltipTrigger>
      ) : null}
      <span className="flex-1" />
      {contextMissing.length > 0 ? (
        <Popover>
          <SharedTooltipTrigger
            label={gt`Not explained on this card: ${{ terms: contextMissing.join(", ") }}`}
            render={
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    data-zen-context-missing=""
                    aria-label={gt`Context missing`}
                    className="shrink-0 rounded-lg p-1 text-muted-foreground/60 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  />
                }
              />
            }
          >
            <CircleHelpIcon className="size-3.5" aria-hidden />
          </SharedTooltipTrigger>
          <PopoverPopup width="md" align="end">
            <PopoverTitle>{gt`Not explained on this card`}</PopoverTitle>
            <ul
              data-zen-context-missing-terms=""
              className="m-0 grid list-none gap-1 p-0 text-sm text-foreground"
            >
              {contextMissing.map((term) => (
                <li key={term}>{term}</li>
              ))}
            </ul>
          </PopoverPopup>
        </Popover>
      ) : null}
      <SharedTooltipTrigger
        label={gt`Open the thread at this message`}
        render={
          <button
            type="button"
            onClick={onOpenThread}
            className={cn(
              "shrink-0 rounded-lg px-2 py-1 text-xs whitespace-nowrap tabular-nums outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              // With no menu after it, the time's own edge meets the right edge of the rows.
              more === null && "-me-2",
            )}
          />
        }
      >
        <time dateTime={at}>{zenCardTime(at, Date.parse(now), undefined)}</time>
      </SharedTooltipTrigger>
      {more}
    </div>
  );
}

/** Everything that is one step away from the card: the full message, the thread, keep, snooze. */
export function ZenMoreMenu({
  onFullMessage,
  onOpenThread,
  onKeep,
  snooze,
  onLeave,
}: {
  onFullMessage: () => void;
  onOpenThread: () => void;
  /** Null when there is nothing to keep, such as a thread already pinned. */
  onKeep: (() => void) | null;
  /** Null when the thread cannot be snoozed. */
  snooze: {
    presets: ReadonlyArray<SnoozePreset>;
    onSnooze: (preset: SnoozePreset) => void;
    onCustom: () => void;
  } | null;
  onLeave: () => void;
}) {
  const gt = useGT();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon"
            variant="ghost-muted"
            data-zen-more=""
            aria-label={gt`More`}
            title={gt`Show the full message, the thread, keep or snooze (.)`}
          />
        }
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end" width="content">
        <MenuItem onClick={onFullMessage}>
          <FileTextIcon />
          {gt`Full message`}
        </MenuItem>
        <MenuItem onClick={onOpenThread}>
          {gt`Thread`}
          <MenuShortcut>O</MenuShortcut>
        </MenuItem>
        {onKeep ? (
          <MenuItem onClick={onKeep}>
            <PinIcon />
            {gt`Keep`}
            <MenuShortcut>Alt+K</MenuShortcut>
          </MenuItem>
        ) : null}
        {snooze ? (
          <MenuSub>
            <MenuSubTrigger>
              {gt`Snooze`}
              <MenuShortcut>Alt+S</MenuShortcut>
            </MenuSubTrigger>
            <MenuSubPopup>
              {snooze.presets.map((preset) => (
                <MenuItem key={preset.id} onClick={() => snooze.onSnooze(preset)}>
                  {preset.label}
                </MenuItem>
              ))}
              <MenuItem onClick={snooze.onCustom}>{gt`Custom…`}</MenuItem>
            </MenuSubPopup>
          </MenuSub>
        ) : null}
        <MenuItem onClick={onLeave}>{gt`Leave Zen`}</MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** His message a part answers, quoted in one muted line; a click shows the whole of it. */
function ZenAsked({ text }: { text: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <SharedTooltipTrigger
      label={open ? gt`Show less of your message` : gt`Show your whole message`}
      render={
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex w-full items-start gap-2 rounded-lg text-start text-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
      }
    >
      <UserIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span className={open ? "whitespace-pre-wrap wrap-anywhere" : "line-clamp-1"}>{text}</span>
    </SharedTooltipTrigger>
  );
}

/** The parts of a ready digest: the headline, its evidence as it is, and what the work does now. */
export function ZenDigestBody({
  view,
  threadRef,
  onOpenFull,
  phone = false,
  hideHeadline = false,
}: {
  phone?: boolean;
  /** A card with a question leads with that question, so the digest's own headline stays out. */
  hideHeadline?: boolean;
  view: ZenDigestView;
  threadRef: ScopedThreadRef;
  /** A click on a fact or the evidence opens the full message. */
  onOpenFull: () => void;
}) {
  const { lead } = view;
  return (
    <div className="flex flex-col gap-3">
      {view.context === null ? null : (
        <p
          data-zen-context=""
          className={cn("m-0 text-pretty text-muted-foreground", phone ? "text-base" : "text-sm")}
        >
          {view.context}
        </p>
      )}
      {view.asked ? <ZenAsked text={view.asked.text} /> : null}
      {hideHeadline ? null : (
        <h2
          className={cn(
            "m-0 font-medium tracking-tight text-pretty text-foreground",
            phone ? "text-2xl leading-7.25" : "text-xl leading-snug",
          )}
        >
          {view.title}
        </h2>
      )}
      {view.focus ? (
        // A click opens the full message; the markdown inside has buttons of its own, so this is no button.
        <div
          onClick={onOpenFull}
          // The table is the card's evidence: headers muted, and no copy control under it.
          className="w-full cursor-pointer overflow-x-auto rounded-lg [&_.chat-markdown-table-container>.select-none]:hidden [&_th]:font-normal [&_th]:text-muted-foreground"
        >
          <ChatMarkdown
            text={view.focus}
            cwd={undefined}
            threadRef={threadRef}
            className={cn(
              "text-foreground",
              phone ? "text-base leading-5.75" : "text-sm leading-normal",
            )}
          />
        </div>
      ) : null}
      {lead.facts.length > 0 ? (
        <dl
          className={cn(
            "m-0 grid",
            phone
              ? "-mx-4 w-[calc(100%+2rem)] gap-0 divide-y divide-border/40 rounded-2xl bg-card px-4 text-base"
              : "grid-cols-2 gap-x-6 gap-y-2 text-sm",
          )}
        >
          {lead.facts.map((fact) => (
            // A click opens the full message; the label may be a link of its own, so this is no button.
            <div
              key={fact.label}
              onClick={onOpenFull}
              className={cn(
                "flex min-w-0 cursor-pointer flex-col rounded-lg text-start",
                phone && "py-2.5",
              )}
            >
              <dt className="text-xs text-muted-foreground">
                {fact.url === undefined ? (
                  fact.label
                ) : (
                  <ZenExternalLink url={fact.url}>{fact.label}</ZenExternalLink>
                )}
              </dt>
              <dd className="m-0 text-foreground wrap-anywhere">{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {lead.links !== undefined && lead.links.length > 0 ? (
        <ul
          data-zen-links=""
          className={cn(
            "m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-muted-foreground",
            phone ? "text-base" : "text-sm",
          )}
        >
          {lead.links.map((link) => (
            <li key={link.url}>
              <ZenExternalLink url={link.url}>{link.label}</ZenExternalLink>
            </li>
          ))}
        </ul>
      ) : null}
      {lead.user_action ? (
        <p className="m-0 text-sm text-foreground">
          <span className="text-muted-foreground">{lead.user_action.verb}</span>{" "}
          {lead.user_action.what}
        </p>
      ) : null}
      {view.more.map((part) => (
        <p key={part.headline} className="m-0 text-sm text-muted-foreground">
          {part.headline}
        </p>
      ))}
      {view.state ? (
        <p className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderIcon className="size-3.5 shrink-0" aria-hidden />
          <span>{view.state.headline}</span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * A card whose digest is pending, failed or missing: the first line of the agent's message, with
 * a quiet mark that no summary is known. A click opens the whole message.
 */
export function ZenUnknownLine({
  line,
  pending = false,
  onOpenFull,
}: {
  line: string;
  /** The summary is still being made, so the mark is quiet and says so. */
  pending?: boolean;
  onOpenFull: () => void;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      label={gt`Open the full message`}
      render={
        <button
          type="button"
          onClick={onOpenFull}
          className="flex w-full items-start gap-2 rounded-lg text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
      }
    >
      {pending ? (
        <LoaderIcon
          className="mt-1 size-4 shrink-0 text-muted-foreground"
          role="img"
          aria-label={gt`Summary on its way`}
        />
      ) : (
        <CircleDashedIcon
          className="mt-1 size-4 shrink-0 text-muted-foreground"
          role="img"
          aria-label={gt`No summary yet`}
        />
      )}
      <span className="text-xl leading-snug font-medium tracking-tight text-pretty text-foreground">
        {line}
      </span>
    </SharedTooltipTrigger>
  );
}

/** Done, the one filled button, in the reply row of a card to read. */
export function ZenDoneButton({
  pending,
  onDone,
  phone = false,
}: {
  phone?: boolean;
  /** A Done given here, on its way or waiting to be sent. */
  pending: { readonly action: string; readonly sending: boolean } | null;
  onDone: () => void;
}) {
  const gt = useGT();
  return (
    <Button
      size={phone ? "lg" : "sm"}
      data-zen-primary=""
      disabled={pending !== null}
      variant="secondary"
      title={gt`Mark as read and go on (Enter)`}
      onClick={onDone}
    >
      {pending === null || pending.action !== "done" ? (
        <CheckIcon />
      ) : pending.sending ? (
        <LoaderCircleIcon className="animate-spin" />
      ) : (
        <ClockIcon />
      )}
      {gt`Done`}
      {phone ? null : <CornerDownLeftIcon />}
    </Button>
  );
}

/**
 * A run that failed, in plain words: what stopped it, never the provider's raw message, which
 * is only in the full-message view. An interrupted run offers the thread.
 */
export function ZenRunFailureLine({
  failure,
  provider,
  onOpenThread,
}: {
  failure: ZenRunFailureCard;
  provider: string;
  onOpenThread: () => void;
}) {
  const gt = useGT();
  return (
    <div data-zen-run-failure="" className="flex flex-col gap-3">
      <p className="m-0 flex items-start gap-2 text-xl leading-snug font-medium text-pretty text-foreground">
        <CircleAlertIcon className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span>
          {failure.kind === "interrupted"
            ? gt`${{ provider }} stopped before finishing`
            : gt`${{ provider }} stopped with an error`}
        </span>
      </p>
      {failure.openThread ? (
        <div>
          <Button size="sm" variant="outline" onClick={onOpenThread}>
            {gt`Open thread`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** The follow-up he asked on a card, waiting; the answer replaces it in the same place. */
export function ZenAskedBlock({
  project,
  text,
  at,
}: {
  project: string | null;
  text: string;
  at: string;
}) {
  const gt = useGT();
  const now = useZenNow();
  return (
    <div data-zen-asked="" className="flex flex-col gap-1 text-sm text-muted-foreground">
      <p className="m-0">
        {gt`You asked ${{ project: project ?? gt`the session` }} at ${{ time: zenCardTime(at, Date.parse(now), undefined) }}: ${{ text }}`}
      </p>
      <p className="m-0 flex items-center gap-2">
        <LoaderIcon className="size-3.5 shrink-0" aria-hidden />
        {gt`Asked, waiting for the answer`}
      </p>
    </div>
  );
}
