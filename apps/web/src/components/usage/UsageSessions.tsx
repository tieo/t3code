import { plural, part, T, useGT, useLocale } from "gt-react";
import { Link } from "@tanstack/react-router";

import type {
  UsageGrouping,
  UsageMeasure,
  UsageSessionTotals,
} from "@t3tools/client-runtime/state/usage-chart";
import { formatCount, formatPercent } from "@t3tools/shared/usageFormat";
import { modelKey, type MergedSession } from "@t3tools/shared/usageMerge";

import { buildThreadRouteParams } from "../../threadRoutes";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProviderMark } from "./ProviderMark";
import { usageSeriesColor } from "./UsageChart";

/** Rows the list under the chart holds; its height is fixed so pointing at columns moves nothing. */
const LISTED = 8;

function useSessionTitle() {
  const gt = useGT();
  const locale = useLocale();
  return (session: MergedSession) => {
    if (session.sessionId === undefined) {
      const formatted = formatCount(session.sessions, locale);
      return gt`${plural(
        { count: session.sessions },
        {
          one: part`${{ formatted }} smaller session`,
          other: part`${{ formatted }} smaller sessions`,
        },
      )}`;
    }
    return session.title ?? gt`Session ${{ id: session.sessionId.slice(-6) }}`;
  };
}

export function SessionTitle({ session }: { readonly session: MergedSession }) {
  const title = useSessionTitle()(session);
  if (session.threadId === undefined) return title;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams({
              environmentId: session.environmentId,
              threadId: session.threadId,
            })}
            className="rounded-xs outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        {title}
      </TooltipTrigger>
      <TooltipPopup>{title}</TooltipPopup>
    </Tooltip>
  );
}

export function UsageSessionList({
  title,
  sessions,
  total,
  overall,
  measure,
  groupBy,
  slots,
  projectTitles,
  format,
}: {
  readonly title: string;
  readonly sessions: readonly UsageSessionTotals[];
  readonly total: number;
  /** The same time without the project and provider selection, or null while nothing is selected. */
  readonly overall: number | null;
  readonly measure: UsageMeasure;
  readonly groupBy: UsageGrouping;
  readonly slots: ReadonlyMap<string, number | null>;
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly format: (value: number) => string;
}) {
  const gt = useGT();
  const locale = useLocale();
  return (
    <section aria-label={title} className="flex flex-col gap-1.5 border-t border-border pt-2.5">
      <div className="flex items-baseline gap-2.5 text-sm font-medium text-foreground">
        <h3>{title}</h3>
        {overall === null || overall === 0 ? null : (
          <span className="text-xs font-normal text-muted-foreground">
            {gt`${{ share: formatPercent(total / overall, undefined, locale) }} of everything`}
          </span>
        )}
        <span className="ms-auto tabular-nums">{format(total)}</span>
      </div>
      <ul className="grid h-44 content-start gap-x-7 overflow-hidden md:h-29 md:grid-cols-2">
        {sessions.length === 0 ? (
          <li className="py-1 text-xs text-muted-foreground">
            <T>No sessions listed.</T>
          </li>
        ) : (
          sessions.slice(0, LISTED).map(({ session, tokens, costUsd }, index) => {
            const value = measure === "tokens" ? tokens : costUsd;
            const key =
              groupBy === "project" ? session.project : modelKey(session.provider, session.model);
            return (
              <li
                key={`${session.environmentId}:${session.sessionId ?? `rest-${index}`}:${session.model}`}
                className="grid h-7 grid-cols-[auto_auto_minmax(0,1fr)_2.75rem_4rem] items-center gap-1.5 text-xs text-foreground max-md:nth-[n+7]:hidden"
              >
                <span
                  aria-hidden
                  className="size-2 rounded-full"
                  style={{ backgroundColor: usageSeriesColor(slots.get(key)) }}
                />
                <ProviderMark provider={session.provider} className="size-3.5" />
                <span className="truncate">
                  <SessionTitle session={session} />{" "}
                  <span className="text-muted-foreground">
                    {projectTitles.get(session.project) || gt`No project`}
                  </span>
                </span>
                <span className="text-right text-muted-foreground tabular-nums">
                  {total > 0 ? formatPercent(value / total, undefined, locale) : ""}
                </span>
                <span className="text-right tabular-nums">{format(value)}</span>
              </li>
            );
          })
        )}
      </ul>
    </section>
  );
}
