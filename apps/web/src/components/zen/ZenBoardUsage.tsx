import { formatEta } from "@t3tools/client-runtime/state/info-items";
import type { ZenBoard } from "@t3tools/client-runtime/state/zen-board";
import { part, plural, T, useGT, useLocale, Var } from "gt-react";
import { CircleHelpIcon, GaugeIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useZenNow } from "./useZenQueue";

/** Usage as one neutral pill; a click lists each limited seat and when it is back. */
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
  if (usage.seats.length === 0) {
    if (usage.known) return null;
    return (
      <SharedTooltipTrigger
        label={gt`Open usage`}
        render={
          <button
            type="button"
            onClick={onOpenUsage}
            className="inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <CircleHelpIcon aria-hidden className="size-3.5 shrink-0" />
        <T context="usage limits were not read yet">Usage not read yet</T>
      </SharedTooltipTrigger>
    );
  }
  const when = (eta: string, kind: "known" | "estimate" | undefined) =>
    formatEta({ eta, etaKind: kind ?? "known", now, locale });
  const count = usage.seats.length;
  const first = usage.firstBack === null ? null : when(usage.firstBack, "known");
  const label =
    first === null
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
        label={gt`Show each limited seat and when it is back`}
        render={
          <PopoverTrigger
            render={
              <button
                type="button"
                className="inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-start text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          />
        }
      >
        <GaugeIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 wrap-anywhere">{label}</span>
      </SharedTooltipTrigger>
      <PopoverPopup width="md" align="end">
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm">
          {usage.seats.map((seat) => (
            <li key={`${seat.environmentId}:${seat.key}`} className="flex min-w-0 gap-2">
              <span className="min-w-0 flex-1 wrap-anywhere">{seat.provider}</span>
              <span className="shrink-0 text-muted-foreground tabular-nums">
                {seat.eta === undefined ? (
                  <T context="a seat's limit has no known end">Back time unknown</T>
                ) : (
                  <T context="a seat is limited until a time">
                    back <Var>{when(seat.eta, seat.etaKind)}</Var>
                  </T>
                )}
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
