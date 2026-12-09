import { formatEta, type ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type {
  ZenLimitPill,
  ZenOverviewRow as Row,
  ZenSectionId,
} from "@t3tools/client-runtime/state/zen-overview";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useLocale, Var } from "gt-react";
import {
  CircleDotDashedIcon,
  CircleHelpIcon,
  ClockIcon,
  FlagIcon,
  HandIcon,
  InfoIcon,
  PlayIcon,
  QuoteIcon,
  XIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { isEditableFocused } from "~/lib/editableFocus";
import { cn } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { InfoTick } from "../infoItems/InfoItemParts";
import { useSeen } from "../infoItems/useSeen";
import { getMainAppHref } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ZenOverviewHostFilter } from "./ZenOverviewHostFilter";
import { ZenOverviewRow } from "./ZenOverviewRow";
import { useZenNow } from "./useZenQueue";
import { useZenOverview } from "./useZenOverview";
import { zenThreadKey } from "./zen.logic";
import { keepSeenResults, zenOverviewCloseTarget } from "./zenOverview.logic";
import { dispatchZen, useZenStore } from "./zenStore";

const SECTION_ICON: Record<ZenSectionId, LucideIcon> = {
  need: HandIcon,
  res: FlagIcon,
  owed: QuoteIcon,
  run: ClockIcon,
  quiet: CircleDotDashedIcon,
};

// The board's columns; Running and Quiet share the last one.
const COLUMNS: ReadonlyArray<ReadonlyArray<ZenSectionId>> = [
  ["need"],
  ["res"],
  ["owed"],
  ["run", "quiet"],
];

function useSectionTitle() {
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

function SectionHeader({ id, count }: { id: ZenSectionId; count: number }) {
  const title = useSectionTitle();
  const Icon = SECTION_ICON[id];
  return (
    <h2
      className={cn(
        "m-0 flex items-center gap-2 px-3 pt-3 pb-1.5 text-xs font-medium",
        id === "need"
          ? "text-warning-foreground"
          : id === "res"
            ? "text-success-foreground"
            : id === "owed"
              ? "text-owed-foreground"
              : "text-muted-foreground",
      )}
    >
      <Icon aria-hidden className="size-3.5" />
      {title(id)}
      <span className="text-muted-foreground/70 tabular-nums">{count}</span>
    </h2>
  );
}

interface RowsProps {
  readonly projects: ReadonlyMap<string, EnvironmentProject>;
  readonly cards: ReadonlySet<string>;
  readonly onOpen: (row: Row) => void;
}

function Section({
  id,
  rows,
  always,
  ...props
}: RowsProps & { id: ZenSectionId; rows: ReadonlyArray<Row>; always: boolean }) {
  const title = useSectionTitle();
  if (rows.length === 0 && !always) return null;
  return (
    <section aria-label={title(id)} className="flex flex-col">
      <SectionHeader id={id} count={rows.length} />
      <div className="flex flex-col gap-0.5 px-1.5">
        {rows.map((row) => (
          <ZenOverviewRow
            key={row.key}
            row={row}
            project={
              row.projectId === null
                ? null
                : (props.projects.get(`${row.thread.environmentId}:${row.projectId}`) ?? null)
            }
            hasCard={props.cards.has(zenThreadKey(row.thread))}
            onOpen={props.onOpen}
          />
        ))}
      </div>
    </section>
  );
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

/**
 * Every session at once, each in the section its strongest item puts it in. A board of four
 * columns on a wide window, one list on a narrow one.
 */
export function ZenOverviewPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const wide = useMediaQuery("lg");
  const projectList = useProjects();
  const { overview: live, unknown, hosts } = useZenOverview();
  const queueItems = useZenStore((state) => state.machine.view.items);
  // A result seen while the overview is open stays among the new ones until the user leaves.
  const [openedAt] = useState(() => new Date().toISOString());
  const overview = keepSeenResults(live, openedAt);
  const projects = new Map(
    projectList.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  const cards = new Set(queueItems.map((item) => zenThreadKey(item.thread)));

  const search = useSearch({ from: "/_chat/zen_/overview" });
  const leave = () => {
    const target = zenOverviewCloseTarget(
      search,
      queueItems.map((item) => item.key),
    );
    if (target.to === "app") {
      void navigate({ href: getMainAppHref() });
      return;
    }
    if (target.card !== null) dispatchZen({ type: "go", key: target.card });
    void navigate({ to: "/zen" });
  };
  const onOpen = (row: Row) => {
    const card = queueItems.find((item) => zenThreadKey(item.thread) === zenThreadKey(row.thread));
    if (card === undefined) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(row.thread),
      });
      return;
    }
    dispatchZen({ type: "go", key: card.key });
    void navigate({ to: "/zen" });
  };
  const start = () => {
    const first = queueItems[0];
    if (first !== undefined) dispatchZen({ type: "go", key: first.key });
    void navigate({ to: "/zen" });
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.key !== "Escape" || isEditableFocused(event.target)) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.closest('[role="dialog"], [role="menu"], [data-slot$="popup"]')
    ) {
      return;
    }
    event.preventDefault();
    leave();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Esc leaves the overview from anywhere on the page, as it leaves Zen
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const rowsOf = (id: ZenSectionId) =>
    overview.sections.find((section) => section.id === id)?.rows ?? [];
  const empty = overview.sections.every((section) => section.rows.length === 0);
  const rowsProps: RowsProps = { projects, cards, onOpen };
  const pills =
    overview.limits.length > 0 || overview.global.length > 0 ? (
      <div className={cn("flex min-w-0 gap-2", wide ? "flex-row" : "flex-col px-3 pb-1")}>
        {overview.limits.map((limit) => (
          <LimitPill key={`${limit.environmentId}:${limit.key}`} limit={limit} />
        ))}
        {overview.global.map((item) => (
          <GlobalPill key={`${item.environmentId}:${item.itemId}`} item={item} />
        ))}
      </div>
    ) : null;

  return (
    <div
      data-zen-overview=""
      className="relative flex h-dvh min-h-0 w-full flex-col overflow-hidden bg-background text-foreground"
    >
      <header
        className={cn(
          "flex h-13 shrink-0 items-center gap-2 pe-3 sm:pe-5 lg:h-15",
          isElectron && "drag-region",
        )}
        style={{ paddingInlineStart: "var(--workspace-controls-left)" }}
      >
        <Button
          size="icon-lg"
          variant="ghost-muted"
          className="[-webkit-app-region:no-drag]"
          aria-label={search.from === "zen" ? gt`Back to Zen` : gt`Leave Zen`}
          title={search.from === "zen" ? gt`Back to Zen (Esc)` : gt`Leave Zen (Esc)`}
          onClick={leave}
        >
          <XIcon />
        </Button>
        <h1 className="m-0 min-w-0 flex-1 truncate ps-1 text-lg font-semibold">
          <T context="title of the Zen overview">Zen</T>
        </h1>
        {wide ? <div className="max-w-md min-w-0 [-webkit-app-region:no-drag]">{pills}</div> : null}
        <ZenOverviewHostFilter hosts={hosts} />
        <Button
          size="sm-pill"
          className="[-webkit-app-region:no-drag]"
          disabled={queueItems.length === 0}
          title={gt`Go through what needs you and new results, one card at a time`}
          aria-label={gt`Start Zen with ${{ count: overview.start }} waiting`}
          onClick={start}
        >
          <PlayIcon className="fill-current" />
          <span className="tabular-nums">{overview.start}</span>
        </Button>
      </header>
      {wide ? null : pills}
      {unknown.length > 0 ? (
        <p className="m-0 flex items-center gap-2 px-5 pb-1 text-xs text-muted-foreground">
          <CircleHelpIcon className="size-3.5 shrink-0" aria-hidden />
          <T>
            Not known now: <Var>{unknown.join(", ")}</Var>
          </T>
        </p>
      ) : null}
      {empty ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-lg font-medium text-muted-foreground">
          {unknown.length > 0 ? (
            <T>Sessions on these machines are not known now</T>
          ) : (
            <T>No sessions</T>
          )}
        </div>
      ) : wide ? (
        <div className="grid min-h-0 flex-1 grid-cols-4 gap-3.5 px-5 pt-1.5 pb-5">
          {COLUMNS.map((ids) => (
            <div
              key={ids.join()}
              className="flex min-h-0 flex-col overflow-y-auto rounded-xl border border-border bg-foreground/[0.025] pb-2"
            >
              {ids.map((id) => (
                <Section
                  key={id}
                  id={id}
                  rows={rowsOf(id)}
                  always={ids.length === 1}
                  {...rowsProps}
                />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pb-6">
          {overview.sections.map((section) => (
            <Section
              key={section.id}
              id={section.id}
              rows={section.rows}
              always={false}
              {...rowsProps}
            />
          ))}
        </div>
      )}
    </div>
  );
}
