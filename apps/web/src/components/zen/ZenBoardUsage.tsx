import { formatEta } from "@t3tools/client-runtime/state/info-items";
import type { ZenBoard, ZenBoardSeat } from "@t3tools/client-runtime/state/zen-board";
import { part, plural, T, useGT, useLocale, Var } from "gt-react";
import { CircleHelpIcon, GaugeIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useZenNow } from "./useZenQueue";

const pillClass =
  "inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function SeatState({
  seat,
  when,
  onOpenUsage,
}: {
  seat: ZenBoardSeat;
  when: (eta: string) => string;
  onOpenUsage: () => void;
}) {
  const reading = seat.reading;
  switch (reading.state) {
    case "notYet":
      return <T context="a seat's usage was not read yet">Not read yet</T>;
    case "unsupported":
      return <T context="a seat's provider does not report usage">Not reporting usage</T>;
    case "needsAccess":
      return (
        <button
          type="button"
          onClick={onOpenUsage}
          className="cursor-pointer rounded-sm underline outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <T context="a seat needs the user's permission to read its usage">Allow usage access</T>
        </button>
      );
    case "failed":
      return (
        <span className="wrap-anywhere">
          {reading.reason === undefined ? (
            <T context="reading a seat's usage failed">Could not read usage</T>
          ) : (
            reading.reason
          )}
        </span>
      );
    case "read":
      if (!reading.limited) return <T context="a seat is not limited">Not limited</T>;
      return reading.limitedUntil === undefined ? (
        <T context="a seat is limited, with no known end">Limited</T>
      ) : (
        <T context="a seat is limited until a time">
          Limited, back <Var>{when(reading.limitedUntil)}</Var>
        </T>
      );
  }
}

/**
 * Usage as one neutral pill: the seats read and limited, or that some seat is not read. It is
 * absent while every seat that reports is read and none is limited.
 */
export function ZenBoardUsage({
  usage,
  onOpenUsage,
}: {
  usage: ZenBoard["usage"];
  onOpenUsage: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const now = Date.parse(useZenNow());
  const count = usage.limited.length;
  if (count === 0 && !usage.attention) return null;
  const when = (eta: string) => formatEta({ eta, etaKind: "known", now, locale });
  const first = usage.firstBack === null ? null : when(usage.firstBack);
  const label =
    count === 0
      ? gt`Usage not fully read`
      : first === null
        ? gt`${plural(
            { count },
            { one: part`${{ count }} seat limited`, other: part`${{ count }} seats limited` },
          )}`
        : gt`${plural(
            { count },
            {
              one: part`${{ count }} seat limited · first back ${{ first }}`,
              other: part`${{ count }} seats limited · first back ${{ first }}`,
            },
          )}`;
  return (
    <Popover>
      <SharedTooltipTrigger
        label={gt`Show each seat and its usage`}
        render={<PopoverTrigger render={<button type="button" className={pillClass} />} />}
      >
        {count === 0 ? (
          <CircleHelpIcon aria-hidden className="size-3.5 shrink-0" />
        ) : (
          <GaugeIcon aria-hidden className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 wrap-anywhere">{label}</span>
      </SharedTooltipTrigger>
      <PopoverPopup width="md" align="end">
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
          {usage.seats.map((seat) => (
            <li key={`${seat.environmentId}:${seat.instanceId}`} className="flex min-w-0 gap-2">
              <span className="min-w-0 flex-1 wrap-anywhere">{seat.name}</span>
              <span className="max-w-[60%] shrink-0 text-end text-muted-foreground tabular-nums">
                <SeatState seat={seat} when={when} onOpenUsage={onOpenUsage} />
              </span>
            </li>
          ))}
        </ul>
        <Button size="sm" variant="outline" className="mt-3" onClick={onOpenUsage}>
          <T context="button, opens the usage page">Open usage</T>
        </Button>
      </PopoverPopup>
    </Popover>
  );
}
