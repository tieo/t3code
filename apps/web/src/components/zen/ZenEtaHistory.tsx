import { formatEta } from "@t3tools/client-runtime/state/info-items";
import {
  zenEtaHistory,
  type ZenEtaHistoryEntry,
  type ZenRowItem,
} from "@t3tools/client-runtime/state/zen-overview";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { CheckIcon, ClockAlertIcon, ClockIcon, HistoryIcon, ListTodoIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { InfoTime } from "../infoItems/InfoItemParts";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import { useZenNow } from "./useZenQueue";
import { etaAxis, formatMinutes } from "./zenOverview.logic";

/** A status's history, or an owed item's single eta, as the history helper reads it. */
function historyOf(item: ZenRowItem, nowMs: number): ReadonlyArray<ZenEtaHistoryEntry> {
  if (item.infoItem !== undefined) return zenEtaHistory(item.infoItem, nowMs);
  return zenEtaHistory(
    {
      text: item.progress ?? item.text,
      createdAt: item.openItem?.lastProgressAt ?? item.at,
      ...(item.eta === undefined ? {} : { eta: item.eta }),
      ...(item.etaKind === undefined ? {} : { etaKind: item.etaKind }),
    },
    nowMs,
  );
}

function useEtaText() {
  const locale = useLocale();
  const nowMs = Date.parse(useZenNow());
  return (eta: string, etaKind: "known" | "estimate" | null | undefined) =>
    formatEta({ eta, etaKind: etaKind ?? "estimate", now: nowMs, locale });
}

/** The eta as a row shows it: `~13:00`, or `~13:00 +80m` in warning once it passed. */
function EtaLabel({ item }: { item: ZenRowItem }) {
  const m = useMessages();
  const eta = useEtaText();
  const late = item.overdueMinutes;
  const Icon =
    late !== undefined ? ClockAlertIcon : item.type === "owed" ? ListTodoIcon : ClockIcon;
  return (
    <>
      <Icon aria-hidden className="size-3.5" />
      <span className="tabular-nums">{eta(item.eta!, item.etaKind)}</span>
      {late !== undefined ? (
        <span className="font-semibold tabular-nums">+{formatMinutes(late, m)}</span>
      ) : null}
    </>
  );
}

function EtaAxisView({ entries }: { entries: ReadonlyArray<ZenEtaHistoryEntry> }) {
  const gt = useGT();
  const nowMs = Date.parse(useZenNow());
  const locale = useLocale();
  const axis = etaAxis(entries, nowMs);
  const time = (at: number) =>
    new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(at);
  const pct = (share: number) => `${(share * 100).toFixed(2)}%`;
  return (
    <div
      role="img"
      aria-label={gt`When each step was expected, and now`}
      className="relative mx-4 mt-5 mb-3 h-9"
    >
      <span className="absolute inset-x-0 top-3 h-0.5 rounded-full bg-border" />
      {axis.late !== null ? (
        <span
          className="absolute top-3 h-0.5 bg-warning"
          style={{ left: pct(axis.late.from), width: pct(axis.late.to - axis.late.from) }}
        />
      ) : null}
      {axis.ticks.map((tick) => (
        <span
          key={tick.time}
          // Labels at the ends hang inward, so none runs past the sheet's edge.
          className={cn(
            "absolute top-5.5 font-mono text-2xs whitespace-nowrap text-muted-foreground/70",
            tick.at > 0.85 ? "-translate-x-full" : tick.at < 0.15 ? "" : "-translate-x-1/2",
          )}
          style={{ left: pct(tick.at) }}
        >
          {time(tick.time)}
        </span>
      ))}
      {axis.dots.map((dot, index) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key -- dots are the history in order; two etas may fall on one time
          key={index}
          className="absolute top-2 -ms-1.5 grid size-3 place-items-center rounded-full bg-popover"
          style={{ left: pct(dot.at) }}
        >
          <span
            className={cn(
              "size-2 rounded-full border-2",
              dot.outcome === "met"
                ? "border-success bg-success"
                : dot.outcome === "missed"
                  ? "border-warning"
                  : "border-muted-foreground",
            )}
          />
        </span>
      ))}
      <span
        className="absolute top-1 -ms-px h-5 w-0.5 rounded-full bg-foreground"
        style={{ left: pct(axis.now) }}
      />
      <span
        className="absolute -top-4 -translate-x-1/2 font-mono text-2xs font-semibold whitespace-nowrap tabular-nums"
        style={{ left: pct(axis.now) }}
      >
        {time(nowMs)}
      </span>
    </div>
  );
}

function EtaHistoryList({ entries }: { entries: ReadonlyArray<ZenEtaHistoryEntry> }) {
  const gt = useGT();
  const m = useMessages();
  const eta = useEtaText();
  return (
    <ol className="m-0 flex list-none flex-col p-0">
      {entries.map((entry, index) => (
        <li
          key={`${entry.at}\n${entry.text}`}
          className={cn(
            "grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2.5 py-2 text-sm leading-snug",
            index > 0 && "border-t border-border/60 text-muted-foreground",
          )}
        >
          <InfoTime at={entry.at} className="pt-0.5 font-mono text-xs text-muted-foreground" />
          <span className="wrap-anywhere">{entry.text}</span>
          <span className="flex flex-col items-end gap-0.5 pt-0.5 font-mono text-xs">
            {entry.eta !== null ? (
              <span className="flex items-center gap-1 text-muted-foreground">
                <ClockIcon aria-label={gt`Expected`} role="img" className="size-3.5" />
                {eta(entry.eta, entry.etaKind)}
              </span>
            ) : null}
            {entry.outcome === "met" ? (
              <span className="flex items-center gap-1 text-success-foreground">
                <CheckIcon aria-hidden className="size-3.5" />
                <T context="an expected time held">met</T>
              </span>
            ) : entry.outcome === "missed" && entry.lateMinutes !== null ? (
              <span className="flex items-center gap-1 text-warning-foreground">
                <ClockAlertIcon aria-label={gt`Late`} role="img" className="size-3.5" />+
                {formatMinutes(entry.lateMinutes, m)}
              </span>
            ) : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

/**
 * The eta cell of a row: a click shows how its time moved, in a popover on a wide window and a
 * sheet on a phone.
 */
export function EtaHistoryTrigger({
  item,
  heading,
  className,
}: {
  item: ZenRowItem;
  /** The session: its project mark and title. */
  heading: ReactNode;
  className?: string;
}) {
  const gt = useGT();
  const phone = useMediaQuery("max-sm");
  const nowMs = Date.parse(useZenNow());
  const [open, setOpen] = useState(false);
  const entries = open ? historyOf(item, nowMs) : [];
  const label = gt`Show how the expected time moved`;
  const button = (
    <button
      type="button"
      aria-label={label}
      className={cn(
        "relative -mx-1.5 -my-0.5 inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        open && "bg-accent",
        className,
      )}
      onClick={phone ? () => setOpen(true) : undefined}
    />
  );
  const body = (
    <>
      <EtaAxisView entries={entries} />
      <EtaHistoryList entries={entries} />
    </>
  );
  if (phone) {
    return (
      <>
        <SharedTooltipTrigger label={label} render={button}>
          <EtaLabel item={item} />
        </SharedTooltipTrigger>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetPopup side="bottom" className="max-h-[80dvh]">
            <div className="flex min-w-0 items-center gap-2 py-3.5 ps-5 pe-14">
              <HistoryIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <SheetTitle className="min-w-0">{heading}</SheetTitle>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">{body}</div>
          </SheetPopup>
        </Sheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger label={label} render={<PopoverTrigger render={button} />}>
        <EtaLabel item={item} />
      </SharedTooltipTrigger>
      <PopoverPopup width="md" align="end">
        <div className="flex min-w-0 items-center gap-2">
          <HistoryIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <PopoverTitle className="min-w-0">{heading}</PopoverTitle>
        </div>
        {body}
      </PopoverPopup>
    </Popover>
  );
}
