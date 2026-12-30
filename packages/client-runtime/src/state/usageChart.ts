import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import {
  enumerateDays,
  enumerateHourStarts,
  makeRecentWindow,
  makeWindow,
} from "@t3tools/shared/usageFormat";
import { NO_PROJECT_KEY, type MergedSession, type MergedUsage } from "@t3tools/shared/usageMerge";

export type UsageGrouping = "project" | "model";
export type UsageMeasure = "cost" | "tokens";

/** Projects or models drawn in their own colour; the rest share one block. */
export const USAGE_SERIES_LIMIT = 8;

/** Which colour slot a project or model has, so it keeps it when the period or unit changes. */
export type UsageColorSlots = Readonly<Record<string, number>>;

export interface UsageSeries {
  /** `null` for the block that sums up everything without a colour. */
  readonly key: string | null;
  readonly label: string;
  readonly provider?: UsageProviderKind;
  readonly slot: number | null;
  readonly values: readonly number[];
  readonly total: number;
}

export interface UsageGroup {
  readonly key: string;
  readonly label: string;
  readonly provider?: UsageProviderKind;
  readonly total: number;
}

export interface UsageChart {
  readonly series: readonly UsageSeries[];
  /** The groups inside the block without a colour, largest first. */
  readonly rest: readonly UsageGroup[];
  readonly columnTotals: readonly number[];
  readonly slots: UsageColorSlots;
}

const measured = (
  totals: { readonly costUsd: number; readonly totalTokens: number } | undefined,
  measure: UsageMeasure,
) => (totals === undefined ? 0 : measure === "tokens" ? totals.totalTokens : totals.costUsd);

/** Keeps the slot a key had; a newcomer takes one no shown key uses. */
export function assignUsageColors(
  held: UsageColorSlots,
  shown: readonly string[],
): UsageColorSlots {
  const taken = new Set<number>();
  const next: Record<string, number> = { ...held };
  const homeless: string[] = [];
  for (const key of shown) {
    const slot = held[key];
    if (slot === undefined || slot >= USAGE_SERIES_LIMIT || taken.has(slot)) homeless.push(key);
    else taken.add(slot);
  }
  for (const key of homeless) {
    let slot = 0;
    while (taken.has(slot)) slot += 1;
    taken.add(slot);
    next[key] = slot;
  }
  return next;
}

export function buildUsageChart(input: {
  readonly merged: MergedUsage;
  /** Column starts: days, or slot starts for a window shorter than a day. */
  readonly periods: readonly string[];
  readonly hourly: boolean;
  readonly groupBy: UsageGrouping;
  readonly measure: UsageMeasure;
  readonly slots: UsageColorSlots;
}): UsageChart {
  const { merged, measure, groupBy } = input;
  const byPeriod = new Map(
    input.hourly
      ? merged.hourly.map((entry) => [entry.hourStart, entry] as const)
      : merged.daily.map((entry) => [entry.day, entry] as const),
  );
  const titles = new Map(merged.projects.map((project) => [project.key, project.title]));
  const groups = new Map<string, { group: UsageGroup; values: number[] }>();
  input.periods.forEach((period, index) => {
    const entry = byPeriod.get(period);
    if (entry === undefined) return;
    const add = (key: string, value: number, describe: () => Omit<UsageGroup, "key" | "total">) => {
      if (value <= 0) return;
      let held = groups.get(key);
      if (held === undefined) {
        held = {
          group: { key, total: 0, ...describe() },
          values: input.periods.map(() => 0),
        };
        groups.set(key, held);
      }
      held.values[index] = value;
      held.group = { ...held.group, total: held.group.total + value };
    };
    if (groupBy === "project") {
      for (const [key, totals] of entry.byProject) {
        add(key, measured(totals, measure), () => ({ label: titles.get(key) ?? "" }));
      }
    } else {
      for (const [key, totals] of entry.byModel ?? []) {
        add(key, measured(totals, measure), () => ({
          label: totals.model,
          provider: totals.provider,
        }));
      }
    }
  });

  const ranked = [...groups.values()].sort((left, right) => right.group.total - left.group.total);
  // Work outside any project is not a project, so it never takes a colour from one.
  const colored = ranked
    .filter(({ group }) => groupBy === "model" || group.key !== NO_PROJECT_KEY)
    .slice(0, USAGE_SERIES_LIMIT);
  const rest = ranked.filter((entry) => !colored.includes(entry));
  const slots = assignUsageColors(
    input.slots,
    colored.map(({ group }) => group.key),
  );
  const series: UsageSeries[] = colored.map(({ group, values }) => ({
    ...group,
    slot: slots[group.key] ?? null,
    values,
  }));
  if (rest.length > 0) {
    series.push({
      key: null,
      label: "",
      slot: null,
      values: input.periods.map((_, index) =>
        rest.reduce((sum, { values }) => sum + (values[index] ?? 0), 0),
      ),
      total: rest.reduce((sum, { group }) => sum + group.total, 0),
    });
  }
  return {
    series,
    rest: rest.map(({ group }) => group),
    columnTotals: input.periods.map((_, index) =>
      series.reduce((sum, { values }) => sum + (values[index] ?? 0), 0),
    ),
    slots,
  };
}

export interface UsageSessionTotals {
  readonly session: MergedSession;
  readonly tokens: number;
  readonly costUsd: number;
}

/** What each session used in the given periods, or in the whole window, largest first. */
export function usageSessionsIn(
  rows: readonly MergedSession[],
  measure: UsageMeasure,
  periods?: ReadonlySet<string>,
): readonly UsageSessionTotals[] {
  const totals: UsageSessionTotals[] = [];
  for (const session of rows) {
    let tokens = 0;
    let costUsd = 0;
    for (const [period, count, cost] of session.periods) {
      if (periods !== undefined && !periods.has(period)) continue;
      tokens += count;
      costUsd += cost;
    }
    if (tokens > 0 || costUsd > 0) totals.push({ session, tokens, costUsd });
  }
  return totals.sort((left, right) =>
    measure === "tokens"
      ? right.tokens - left.tokens
      : right.costUsd - left.costUsd || right.tokens - left.tokens,
  );
}

export function usageOverviewWindow(days: number, now?: Date): UsageSummaryInput {
  return {
    ...(days === 0 ? makeRecentWindow(now) : makeWindow(days, now, days === 1 ? "hour" : "day")),
    includeSessions: true,
  };
}

function usageOverviewPeriods(window: UsageSummaryInput) {
  return window.sinceTime !== undefined && window.untilTime !== undefined
    ? enumerateHourStarts(window.sinceTime, window.untilTime, window.slotMinutes)
    : enumerateDays(window.sinceDay, window.untilDay);
}

export function buildUsageOverview(input: {
  readonly merged: MergedUsage;
  readonly window: UsageSummaryInput;
  readonly groupBy: UsageGrouping;
  readonly measure: UsageMeasure;
  readonly period?: string | null;
  readonly slots?: UsageColorSlots | undefined;
}) {
  const periods = usageOverviewPeriods(input.window);
  const chart = buildUsageChart({
    merged: input.merged,
    periods,
    hourly: input.window.resolution === "hour",
    groupBy: input.groupBy,
    measure: input.measure,
    slots: input.slots ?? {},
  });
  const selected = input.period != null && periods.includes(input.period) ? input.period : null;
  return {
    chart,
    days: periods.map((day, index) => ({
      day,
      total: chart.columnTotals[index] ?? 0,
      values: chart.series.flatMap((series) => {
        const value = series.values[index] ?? 0;
        return value > 0 ? [{ key: series.key, slot: series.slot, value }] : [];
      }),
    })),
    sessions: usageSessionsIn(
      input.merged.sessionRows,
      input.measure,
      selected === null ? undefined : new Set([selected]),
    ),
  };
}

export type UsageOverview = ReturnType<typeof buildUsageOverview>;
