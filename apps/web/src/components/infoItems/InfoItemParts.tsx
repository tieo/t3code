import type { ClientInfoItem, ClientTurnEnd } from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentId, InfoItemState } from "@t3tools/contracts";
import { isWebUrl } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCheckIcon,
  CheckIcon,
  CircleCheckBigIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  EllipsisIcon,
  ScanSearchIcon,
  SignpostIcon,
  SmartphoneIcon,
  ThumbsDownIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { useZenNow } from "../zen/useZenQueue";
import type { SeenTracker } from "./useSeen";

/** How far an item got: stored on the server, delivered to a client, seen, or done. */
export function InfoTick({ state }: { state: InfoItemState }) {
  const gt = useGT();
  const label =
    state === "stored"
      ? gt({ context: "an item is on the server" })`Stored`
      : state === "delivered"
        ? gt({ context: "an item reached a device" })`Delivered`
        : state === "seen"
          ? gt({ context: "an item was on screen long enough" })`Seen`
          : gt({ context: "an item was acted on" })`Done`;
  const Icon = state === "stored" ? CheckIcon : state === "done" ? CircleCheckIcon : CheckCheckIcon;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span
          role="img"
          aria-label={label}
          className={cn(
            "inline-flex shrink-0",
            state === "seen" ? "text-info-foreground" : "text-muted-foreground",
          )}
        />
      }
    >
      <Icon className="size-3.5" aria-hidden />
    </SharedTooltipTrigger>
  );
}

/** Fills once while an item stays on screen; gone once it is seen. */
export function SeenMeter({ tracker, className }: { tracker: SeenTracker; className?: string }) {
  if (!tracker.unseen) return null;
  return (
    <span
      aria-hidden
      className={cn("h-[3px] w-14 shrink-0 overflow-hidden rounded-full bg-border", className)}
    >
      <span
        className="block h-full rounded-full bg-muted-foreground transition-[width] ease-linear"
        style={{
          width: tracker.dwelling ? "100%" : "0%",
          transitionDuration: `${tracker.dwelling ? tracker.dwellMs : 0}ms`,
        }}
      />
    </span>
  );
}

/** A time as the app shows times, today as a time and earlier with its day. */
export function InfoTime({ at, className }: { at: string; className?: string }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const m = useMessages();
  const now = useZenNow();
  return (
    <time className={cn("shrink-0 tabular-nums", className)} dateTime={at}>
      {formatDayAwareTimestamp(at, timestampFormat, Date.parse(now), undefined, m)}
    </time>
  );
}

/** Opens an item's link in the system browser. */
function useOpenItemUrl(environmentId: EnvironmentId) {
  const open = useOpenInSystemBrowser(environmentId);
  // Only web pages: an agent's link never starts a call, an intent or an app.
  return (url: string) =>
    !isWebUrl(url)
      ? console.warn("Refused an info item's link that is no web page", { url })
      : void open(url).catch((cause: unknown) => {
          console.warn("Could not open an info item's link", { url, cause });
        });
}

/** What an agent reported as the result of a request, or that it failed. */
export function InfoResultNote({
  item,
  dim,
  large = false,
  attach,
}: {
  item: ClientInfoItem;
  dim: boolean;
  /** Zen's card reads at body size. */
  large?: boolean;
  attach?: SeenTracker["attach"] | undefined;
}) {
  const gt = useGT();
  const openUrl = useOpenItemUrl(item.environmentId);
  const failure = item.kind === "failure";
  const Icon = failure ? TriangleAlertIcon : CircleCheckBigIcon;
  return (
    <div
      ref={attach}
      className={cn(
        "grid items-start",
        large
          ? "grid-cols-[1.375rem_minmax(0,1fr)] gap-2.5 text-base leading-relaxed max-sm:text-sm"
          : "grid-cols-[1.125rem_minmax(0,1fr)] gap-2 text-sm",
        dim ? "text-muted-foreground" : "text-foreground",
      )}
    >
      <Icon
        role="img"
        aria-label={failure ? gt`Failed` : gt`Result`}
        className={cn(
          large ? "mt-1 size-4.5" : "mt-0.5 size-4",
          dim ? "text-muted-foreground" : failure ? "text-destructive" : "text-success",
        )}
      />
      <div className="flex min-w-0 flex-col items-start gap-1.5">
        <p className="m-0 whitespace-pre-wrap wrap-anywhere">{item.text}</p>
        {item.url ? (
          <Button size="xs" variant="ghost-muted" onClick={() => openUrl(item.url!)}>
            <ArrowUpRightIcon />
            <T>Open the link</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The owner's latest turn ended telling nothing: its last message, quoted. */
export function InfoTurnEnded({ end }: { end: ClientTurnEnd }) {
  const [open, setOpen] = useState(false);
  const long = end.lastMessage.length > 220 || end.lastMessage.split("\n").length > 3;
  return (
    <div className="grid grid-cols-[1.125rem_minmax(0,1fr)] items-start gap-2 text-sm text-muted-foreground">
      <CircleDashedIcon className="mt-0.5 size-4" aria-hidden />
      <div className="flex min-w-0 flex-col items-start gap-1">
        <span>
          <T>Turn ended without a result</T>
        </span>
        {end.lastMessage.trim() !== "" ? (
          <blockquote
            className={cn(
              "m-0 border-s-2 border-border ps-2.5 whitespace-pre-wrap text-foreground/80 wrap-anywhere",
              !open && "line-clamp-3",
            )}
          >
            {end.lastMessage}
          </blockquote>
        ) : null}
        {long ? (
          <Button size="xs" variant="ghost-muted" onClick={() => setOpen(!open)}>
            {open ? <T>Show less</T> : <T>Show all</T>}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** Marks a result T3 read from a turn's last message rather than one an agent sent. */
export function InfoInferredTag() {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      label={gt`Read from the turn's last message`}
      render={<Badge variant="secondary" size="default" />}
    >
      <ScanSearchIcon aria-hidden />
      <T context="a result T3 read from a message">Inferred</T>
    </SharedTooltipTrigger>
  );
}

/** Tells T3 an inferred result was none, so it stops showing it. */
export function InfoNotAResultButton({ item }: { item: ClientInfoItem }) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const notAResult = useAtomCommand(serverEnvironment.markInfoItemNotAResult);
  const send = async () => {
    setPending(true);
    const result = await notAResult({
      environmentId: item.environmentId,
      input: { itemId: item.itemId },
    });
    if (result._tag === "Failure") setPending(false);
  };
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={pending}
      title={gt`Remove it and count it as a wrong guess`}
      onClick={() => void send()}
    >
      {pending ? <Spinner /> : <ThumbsDownIcon />}
      <T>Not a result</T>
    </Button>
  );
}

/** A decision to pick or an action to do: it stays until the user has done it. */
export function InfoNeed({
  item,
  attach,
}: {
  item: ClientInfoItem;
  attach?: SeenTracker["attach"];
}) {
  const gt = useGT();
  return (
    <div ref={attach} className="flex flex-col gap-2">
      <div className="grid grid-cols-[1.125rem_minmax(0,1fr)] items-start gap-2 text-sm text-foreground">
        <SignpostIcon
          role="img"
          aria-label={item.kind === "decide" ? gt`Decide` : gt`To do`}
          className="mt-0.5 size-4 text-warning-foreground"
        />
        <p className="m-0 whitespace-pre-wrap wrap-anywhere">{item.text}</p>
      </div>
      <InfoNeedActions key={item.itemId} item={item} className="ps-6.5" />
    </div>
  );
}

/** `picked` while the user's own answer is on its way: no option can be equal to it. */
const REPLY_PICKED = "\u0000reply";

/**
 * A decision's options or an action's link and Done. The option picked shows a spinner at once
 * and the others wait until the machine took it; a refusal gives them back.
 */
export function InfoNeedActions({ item, className }: { item: ClientInfoItem; className?: string }) {
  const gt = useGT();
  const openUrl = useOpenItemUrl(item.environmentId);
  const [picked, setPicked] = useState<string | null>(null);
  const answer = useAtomCommand(serverEnvironment.answerInfoItem);
  const markDone = useAtomCommand(serverEnvironment.markInfoItemsDone);
  const pick = async (option: string) => {
    setPicked(option);
    const result = await answer({
      environmentId: item.environmentId,
      input: { itemId: item.itemId, option },
    });
    if (result._tag === "Failure") setPicked(null);
  };
  const [reply, setReply] = useState("");
  const sendReply = async () => {
    if (reply.trim() === "") return;
    setPicked(REPLY_PICKED);
    const result = await answer({
      environmentId: item.environmentId,
      input: { itemId: item.itemId, reply },
    });
    if (result._tag === "Failure") setPicked(null);
  };
  const done = async () => {
    setPicked("");
    const result = await markDone({
      environmentId: item.environmentId,
      input: { itemIds: [item.itemId] },
    });
    if (result._tag === "Failure") setPicked(null);
  };
  return item.kind === "decide" ? (
    <div className={cn("flex flex-col gap-2", className)}>
      <div className="flex flex-wrap gap-1.5">
        {(item.options ?? []).map((option, index) => (
          <Button
            key={option}
            size="sm"
            variant={index === 0 ? "default" : "outline"}
            className="h-auto! min-h-7 max-w-full whitespace-normal py-1.5 text-start leading-snug"
            disabled={picked !== null}
            onClick={() => void pick(option)}
          >
            {picked === option ? <Spinner /> : null}
            {option}
          </Button>
        ))}
      </div>
      <form
        className="flex min-w-0 items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void sendReply();
        }}
      >
        <Input
          size="sm"
          value={reply}
          disabled={picked !== null}
          placeholder={gt`Or write your own answer`}
          aria-label={gt`Your own answer`}
          onChange={(event) => setReply(event.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={picked !== null || reply.trim() === ""}
        >
          {picked === REPLY_PICKED ? <Spinner /> : null}
          <T context="verb, sends the user's own answer to a decision">Send</T>
        </Button>
      </form>
    </div>
  ) : item.step === "phone" && item.url ? (
    // The session ends a phone step once the user has acted, so it has no Done; a step the
    // session never ends can still be dismissed from its menu.
    <div className={cn("flex flex-wrap items-center gap-1.5", className)}>
      <Button
        size="sm"
        title={gt`Open the page to finish this on your phone`}
        onClick={() => openUrl(item.url!)}
      >
        <SmartphoneIcon />
        <T context="verb, opens the page where the user acts">Open</T>
      </Button>
      <Menu>
        <MenuTrigger
          render={
            <Button
              aria-label={gt`More actions`}
              size="icon-sm"
              variant="ghost"
              disabled={picked !== null}
            />
          }
        >
          {picked === "" ? <Spinner /> : <EllipsisIcon aria-hidden className="size-4" />}
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuItem onClick={() => void done()}>
            <XIcon aria-hidden className="size-4" />
            <T context="verb, removes a phone step from the list">Dismiss</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  ) : (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {item.url ? (
        <Button size="sm" variant="outline" onClick={() => openUrl(item.url!)}>
          <ArrowUpRightIcon />
          <T context="verb, opens the page where the user acts">Open</T>
        </Button>
      ) : null}
      <Button
        size="sm"
        disabled={picked !== null}
        title={gt`Mark it done`}
        onClick={() => void done()}
      >
        {picked === "" ? <Spinner /> : <CheckIcon />}
        <T context="verb, marks a task done">Done</T>
      </Button>
    </div>
  );
}
