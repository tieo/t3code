import { formatEta, type ClientInfoItem } from "@t3tools/client-runtime/state/info-items";

import type {
  ZenLimitPill,
  ZenOverviewRow as Row,
  ZenSectionId,
} from "@t3tools/client-runtime/state/zen-overview";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, Var, useGT, useLocale } from "gt-react";
import {
  CircleDotDashedIcon,
  ClockIcon,
  FlagIcon,
  HandIcon,
  InfoIcon,
  QuoteIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";
import { Input } from "../ui/input";
import { useReading } from "./zenReading";

import { InfoTick } from "../infoItems/InfoItemParts";
import { useSeen } from "../infoItems/useSeen";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ZenOverviewHostFilter } from "./ZenOverviewHostFilter";
import { useZenNow } from "./useZenQueue";
import type { useZenOverview } from "./useZenOverview";
import { zenQueueTitle } from "./zen.logic";

const SECTION_ICON: Record<ZenSectionId, LucideIcon> = {
  need: HandIcon,
  res: FlagIcon,
  owed: QuoteIcon,
  run: ClockIcon,
  quiet: CircleDotDashedIcon,
};

export function useSectionTitle() {
  const gt = useGT();
  return (id: ZenSectionId) => {
    switch (id) {
      case "need":
        return gt({ context: "overview section, sessions waiting on the user" })`Needs you`;
      case "res":
        return gt({ context: "overview section, results not seen yet" })`New results`;
      case "owed":
        return gt({ context: "overview section, what agents still owe the user" })`Owed you`;
      case "run":
        return gt({ context: "overview section, sessions at work" })`Running`;
      case "quiet":
        return gt({ context: "overview section, sessions with nothing new" })`Quiet`;
    }
  };
}

/** A provider's usage limit, for every session: a click opens Usage. */
function LimitPill({ limit }: { limit: ZenLimitPill }) {
  const gt = useGT();
  const navigate = useNavigate();
  const locale = useLocale();
  const nowMs = Date.parse(useZenNow());
  const resets =
    limit.eta === undefined
      ? null
      : formatEta({ eta: limit.eta, etaKind: limit.etaKind ?? "known", now: nowMs, locale });
  return (
    <SharedTooltipTrigger
      label={gt`Open usage`}
      render={
        <button
          type="button"
          onClick={() => void navigate({ to: "/usage" })}
          className="flex min-h-8 min-w-0 cursor-pointer items-center gap-2 rounded-lg bg-warning/12 px-3 text-xs font-medium text-warning-foreground outline-none hover:bg-warning/18 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
      }
    >
      <ZapIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{limit.provider}</span>
      <span className="flex-1" />
      <span className="shrink-0 font-normal tabular-nums opacity-75">
        {resets === null ? (
          <T context="a provider's usage is limited">Limited</T>
        ) : (
          <T context="a provider's usage is limited until a time">
            Limited · resets <Var>{resets}</Var>
          </T>
        )}
      </span>
    </SharedTooltipTrigger>
  );
}

/** An item of no session, such as a paused check, so none goes unseen. */
function GlobalPill({ item }: { item: ClientInfoItem }) {
  const { attach } = useSeen(item);
  return (
    <div
      ref={attach}
      className="flex min-h-8 min-w-0 items-center gap-2 rounded-lg bg-muted/60 px-3 text-xs text-muted-foreground"
    >
      <InfoIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{item.text}</span>
      <InfoTick state={item.state} />
    </div>
  );
}

export function ZenIndex({
  topics,
  current,
  overview,
  select,
}: {
  topics: readonly Row[];
  current: string | null;
  overview: ReturnType<typeof useZenOverview>;
  select: (row: Row) => void;
}) {
  const gt = useGT();
  const title = useSectionTitle();
  const focusSearch = useSearch({
    from: "/_chat/zen_/overview",
    select: (search) => search.focus === "search",
  });
  const query = useReading((state) => state.query);
  const group = useReading((state) => state.group);
  const cursor = useReading((state) => state.cursor);
  const deferred = new Set(cursor.later);
  const groups = [
    ...overview.overview.sections.map((section) => section.id),
    "later" as const,
    "history" as const,
  ];
  const needle = query.trim().toLowerCase();
  const matches = topics.filter(
    (row) =>
      !needle ||
      [row.title, row.top?.text, row.top?.progress].some((text) =>
        text?.toLowerCase().includes(needle),
      ),
  );
  return (
    <nav className="mx-auto flex h-full w-full max-w-3xl flex-col gap-3 px-4 py-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">{gt`Queue`}</h2>
        <ZenOverviewHostFilter hosts={overview.hosts} />
      </div>
      <Input
        data-zen-search=""
        autoFocus={focusSearch}
        aria-label={gt`Search topics`}
        placeholder={gt`Search topics`}
        value={query}
        onChange={(event) => useReading.setState({ query: event.target.value })}
      />
      <div
        className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto"
        ref={(element) => {
          if (!element) return;
          const name = "index";
          element.scrollTop = useReading.getState().positions[name] ?? 0;
          return () => {
            const y = element.scrollTop;
            useReading.setState((state) => ({ positions: { ...state.positions, [name]: y } }));
          };
        }}
      >
        {overview.overview.limits.map((limit) => (
          <LimitPill key={limit.key} limit={limit} />
        ))}
        {overview.overview.global.map((item) => (
          <GlobalPill key={item.itemId} item={item} />
        ))}
        {groups.map((id) => {
          const Icon = id === "history" || id === "later" ? ClockIcon : SECTION_ICON[id];
          const rows = matches.filter((row) =>
            deferred.has(row.key)
              ? id === "later"
              : row.top?.tick === "answered" || row.top?.tick === "done"
                ? id === "history"
                : row.section === id,
          );
          const expanded = needle !== "" || !group || group === id;
          return (
            <section key={id}>
              <button
                className="flex w-full items-center gap-2 rounded-lg px-2 py-2.5 text-sm font-medium hover:bg-accent aria-expanded:bg-muted"
                type="button"
                aria-expanded={expanded}
                onClick={() => useReading.setState({ group: group === id ? "" : id })}
              >
                <Icon className="size-4" />
                {id === "later" ? gt`Later` : id === "history" ? gt`History` : title(id)}
                <span className="ms-auto text-muted-foreground tabular-nums">{rows.length}</span>
              </button>
              {expanded
                ? rows.map((row) => (
                    <button
                      type="button"
                      key={row.key}
                      className="block w-full rounded-lg px-3 py-2.5 text-start text-sm hover:bg-muted aria-current:bg-accent [content-visibility:auto] [contain-intrinsic-size:auto_4rem]"
                      aria-current={row.key === current}
                      onClick={() => select(row)}
                    >
                      <span className="line-clamp-2 font-medium wrap-anywhere">
                        {zenQueueTitle(row) || gt`Unknown topic`}
                      </span>
                      {row.top?.text ? (
                        <span className="block truncate text-xs text-muted-foreground">
                          {row.title}
                        </span>
                      ) : null}
                    </button>
                  ))
                : null}
            </section>
          );
        })}
      </div>
    </nav>
  );
}
