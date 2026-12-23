import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { UsageProviderKind } from "@t3tools/contracts";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import type { DailyTotals, HourlyTotals } from "@t3tools/shared/usageMerge";
import {
  formatDayShort,
  formatHourShort,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import { cn } from "~/lib/utils";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 200;
const PLOT_TOP = 6;
const TICK_COUNT = 4;
const MAX_SERIES = 8;
const NONE_LOADING: ReadonlySet<UsageProviderKind> = new Set();

/** Series colours in share order, as in the Paseo usage graph this chart is modeled on. */
const SERIES_COLORS = [
  "#4e8cff",
  "#f2994a",
  "#27ae60",
  "#bb6bd9",
  "#eb5757",
  "#2bb3c0",
  "#f2c94c",
  "#f78fb3",
] as const;
const MORE_COLOR = "#9aa2ae";
const MORE_KEY = "__more";

export type UsageChartMetric = "tokens" | "cost";

interface UsageProviderChartProps {
  readonly providers: readonly UsageProviderKind[];
  readonly loadingProviders?: ReadonlySet<UsageProviderKind>;
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly hours: readonly string[];
  readonly hourly: readonly HourlyTotals[];
  readonly metric: UsageChartMetric;
  readonly referenceTime: string | undefined;
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
  readonly hour12: boolean;
}

export interface DayColumn {
  readonly bands: readonly {
    readonly provider: UsageProviderKind;
    readonly value: number;
  }[];
  readonly total: number;
}

interface Series {
  readonly key: string;
  readonly label: string;
  readonly provider: UsageProviderKind | undefined;
  readonly color: string;
  readonly values: readonly number[];
  readonly total: number;
}

function valueFor(
  totals: DailyTotals | HourlyTotals | undefined,
  provider: UsageProviderKind,
  metric: UsageChartMetric,
): number {
  const entry = totals?.byProvider.get(provider);
  if (entry === undefined) return 0;
  return metric === "tokens" ? entry.totalTokens : entry.costUsd;
}

function modelValueFor(
  totals: DailyTotals | HourlyTotals | undefined,
  key: string,
  metric: UsageChartMetric,
): number {
  const entry = totals?.byModel?.get(key);
  if (entry === undefined) return 0;
  return metric === "tokens" ? entry.totalTokens : entry.costUsd;
}

function niceScale(
  peak: number,
  count: number,
  minStep: number,
): { max: number; ticks: readonly number[] } {
  if (peak <= 0) return { max: 0, ticks: [0] };
  const rawStep = peak / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = Math.max(
    (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude,
    minStep,
  );
  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

/** The chart's series, modeled on the Paseo usage graph: the models that spent
 *  most in the window, biggest first, each its own colour, the rest summed into
 *  one grey series. Without per-model period totals (an older merge) the
 *  provider bands are the series, as before. */
function buildSeries(
  periods: readonly string[],
  totals: readonly (DailyTotals | HourlyTotals)[],
  metric: UsageChartMetric,
  providers: readonly UsageProviderKind[],
): { series: readonly Series[]; columns: readonly DayColumn[] } {
  const byPeriod = new Map(
    totals.map((entry) => ["hourStart" in entry ? entry.hourStart : entry.day, entry]),
  );
  const columns: DayColumn[] = periods.map((period) => {
    const entry = byPeriod.get(period);
    const bands = PROVIDER_ORDER.map((provider) => ({
      provider,
      value: valueFor(entry, provider, metric),
    }));
    return { bands, total: bands.reduce((sum, band) => sum + band.value, 0) };
  });

  const modelTotals = new Map<
    string,
    { provider: UsageProviderKind; model: string; total: number }
  >();
  for (const entry of totals) {
    for (const [key, model] of entry.byModel ?? []) {
      const agg = modelTotals.get(key) ?? {
        provider: model.provider,
        model: model.model,
        total: 0,
      };
      agg.total += metric === "tokens" ? model.totalTokens : model.costUsd;
      modelTotals.set(key, agg);
    }
  }
  const ranked = [...modelTotals.entries()]
    .filter(([, agg]) => providers.includes(agg.provider) && agg.total > 0)
    .sort((a, b) => b[1].total - a[1].total);

  if (ranked.length === 0) {
    return {
      columns,
      series: providers.map((provider) => ({
        key: provider,
        label: PROVIDER_PRESENTATION[provider].label,
        provider,
        color: PROVIDER_PRESENTATION[provider].color,
        values: columns.map(
          (column) => column.bands.find((band) => band.provider === provider)?.value ?? 0,
        ),
        total: columns.reduce(
          (sum, column) =>
            sum + (column.bands.find((band) => band.provider === provider)?.value ?? 0),
          0,
        ),
      })),
    };
  }

  const named = ranked.slice(0, MAX_SERIES);
  const rest = ranked.slice(MAX_SERIES);
  const series: Series[] = named.map(([key, agg], index) => ({
    key,
    label: agg.model,
    provider: agg.provider,
    color: SERIES_COLORS[index % SERIES_COLORS.length]!,
    values: periods.map((period) => modelValueFor(byPeriod.get(period), key, metric)),
    total: agg.total,
  }));
  if (rest.length > 0) {
    series.push({
      key: MORE_KEY,
      label: msg("More"),
      provider: undefined,
      color: MORE_COLOR,
      values: periods.map((period) =>
        rest.reduce((sum, [key]) => sum + modelValueFor(byPeriod.get(period), key, metric), 0),
      ),
      total: rest.reduce((sum, [, agg]) => sum + agg.total, 0),
    });
  }
  return { columns, series };
}

export function UsageProviderChart({
  providers,
  loadingProviders = NONE_LOADING,
  days,
  daily,
  hours,
  hourly,
  metric,
  referenceTime,
  resolution,
  timeZone,
  hour12,
}: UsageProviderChartProps) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const periods = resolution === "hour" ? hours : days;
  const totals = resolution === "hour" ? hourly : daily;
  const { series } = buildSeries(periods, totals, metric, providers);
  const visible = series.filter((s) => selectedKey === null || s.key === selectedKey);
  const columnTotals = periods.map((_, i) =>
    visible.reduce((sum, s) => sum + (s.values[i] ?? 0), 0),
  );
  const peak = Math.max(0, ...columnTotals);
  const scale =
    peak === 0 && loadingProviders.size > 0
      ? { max: TICK_COUNT, ticks: [0, 1, 2, 3, 4] as readonly number[], labeled: false }
      : { ...niceScale(peak, TICK_COUNT, metric === "tokens" ? 1 : 0.01), labeled: true };
  const toY = (value: number) =>
    scale.max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / scale.max) * (VIEW_HEIGHT - PLOT_TOP);
  const format = (value: number) =>
    metric === "tokens" ? formatTokens(value, locale) : formatUsd(value, locale);
  const formatPeriod = (period: string) =>
    resolution === "hour"
      ? formatHourShort(period, timeZone, hour12, locale)
      : formatDayShort(period, locale);
  const formatTooltipPeriod = (period: string) =>
    resolution === "hour" && referenceTime !== undefined
      ? formatRelativeHourShort(period, referenceTime, timeZone, hour12, m, locale)
      : formatPeriod(period);
  const stepX = periods.length === 0 ? VIEW_WIDTH : VIEW_WIDTH / periods.length;
  const barWidth = Math.max(1, stepX - 3);
  const tickEvery = Math.max(1, Math.ceil(periods.length / 8));
  const hoveredPeriod = hoverIndex === null ? undefined : periods[hoverIndex];

  const handleMove = (event: React.MouseEvent<HTMLDivElement>) => {
    if (periods.length === 0) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width === 0) return;
    const fraction = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
    setHoverIndex(Math.min(periods.length - 1, Math.floor(fraction * periods.length)));
  };

  return (
    <div className="flex flex-col gap-2">
      {series.length > 1 ? (
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            aria-pressed={selectedKey === null}
            onClick={() => setSelectedKey(null)}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-xs",
              selectedKey === null
                ? "border-primary bg-primary/10 text-foreground"
                : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            <T>All</T>
          </button>
          {series.map((s) => {
            const on = selectedKey === s.key;
            const dim = selectedKey !== null && !on;
            return (
              <Tooltip key={s.key}>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-pressed={on}
                      onClick={() => setSelectedKey(on ? null : s.key)}
                      className={cn(
                        "flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap",
                        on
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border text-muted-foreground hover:text-foreground",
                        dim && "opacity-45",
                      )}
                    />
                  }
                >
                  <span
                    aria-hidden
                    className="size-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: s.color }}
                  />
                  {s.key === MORE_KEY ? <T>More</T> : s.label}
                </TooltipTrigger>
                {s.provider !== undefined ? (
                  <TooltipPopup>{PROVIDER_PRESENTATION[s.provider].label}</TooltipPopup>
                ) : null}
              </Tooltip>
            );
          })}
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <div className="flex gap-2">
          <div aria-hidden className="relative h-56 w-14 shrink-0">
            {scale.labeled
              ? scale.ticks.map((tick) => (
                  <span
                    key={tick}
                    className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
                    style={{ top: `${(toY(tick) / VIEW_HEIGHT) * 100}%` }}
                  >
                    {tick === 0 ? "0" : format(tick)}
                  </span>
                ))
              : null}
          </div>

          <div
            className="relative h-56 flex-1"
            onMouseMove={handleMove}
            onMouseLeave={() => setHoverIndex(null)}
          >
            <svg
              className="h-full w-full"
              viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
              preserveAspectRatio="none"
              aria-hidden
            >
              {scale.ticks.map((tick) => {
                const y = toY(tick);
                return (
                  <line
                    key={tick}
                    x1={0}
                    x2={VIEW_WIDTH}
                    y1={y}
                    y2={y}
                    stroke="currentColor"
                    strokeWidth={tick === 0 ? 1 : 1}
                    strokeDasharray={tick === 0 ? undefined : "4 4"}
                    vectorEffect="non-scaling-stroke"
                    className="text-border"
                  />
                );
              })}
              {periods.map((period, periodIndex) => {
                const x = periodIndex * stepX + (stepX - barWidth) / 2;
                let cumulative = 0;
                const segs = visible
                  .map((s) => ({ s, value: s.values[periodIndex] ?? 0 }))
                  .filter(({ value }) => value > 0);
                return segs.map(({ s, value }, segIndex) => {
                  const y = toY(cumulative + value);
                  const rect = (
                    <rect
                      key={`${period}:${s.key}`}
                      x={x}
                      y={y}
                      width={barWidth}
                      height={Math.max(0.5, toY(cumulative) - y)}
                      rx={segIndex === segs.length - 1 ? 3 : 0}
                      fill={s.color}
                      fillOpacity={
                        s.provider !== undefined && loadingProviders.has(s.provider) ? 0.35 : 0.9
                      }
                    />
                  );
                  cumulative += value;
                  return rect;
                });
              })}
              {hoverIndex === null ? null : (
                <line
                  x1={hoverIndex * stepX + stepX / 2}
                  x2={hoverIndex * stepX + stepX / 2}
                  y1={PLOT_TOP}
                  y2={VIEW_HEIGHT}
                  stroke="currentColor"
                  strokeWidth={1}
                  className="text-muted-foreground"
                  vectorEffect="non-scaling-stroke"
                />
              )}
            </svg>

            {hoverIndex === null || hoveredPeriod === undefined ? null : (
              <div
                className="surface-glass pointer-events-none absolute top-0 z-10 min-w-36 max-w-full rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg"
                style={{
                  left: `${((hoverIndex + 0.5) / periods.length) * 100}%`,
                  transform:
                    hoverIndex < periods.length / 8
                      ? "translateX(0)"
                      : hoverIndex >= (periods.length * 7) / 8
                        ? "translateX(-100%)"
                        : "translateX(-50%)",
                }}
              >
                <div className="mb-1 text-muted-foreground">
                  {formatTooltipPeriod(hoveredPeriod)}
                </div>
                {visible.map((s) => (
                  <div key={s.key} className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      {s.provider !== undefined ? (
                        <ProviderInstanceIcon
                          driverKind={PROVIDER_PRESENTATION[s.provider].driverKind}
                          displayName={PROVIDER_PRESENTATION[s.provider].label}
                          iconClassName="size-3"
                        />
                      ) : (
                        <span
                          aria-hidden
                          className="size-2.5 rounded-full"
                          style={{ backgroundColor: s.color }}
                        />
                      )}
                      {s.key === MORE_KEY ? <T>More</T> : s.label}
                    </span>
                    <span className="text-foreground tabular-nums">
                      {format(s.values[hoverIndex] ?? 0)}
                    </span>
                  </div>
                ))}
                <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-1">
                  <span className="text-muted-foreground">
                    <T>Total</T>
                  </span>
                  <span className="text-foreground tabular-nums">
                    {format(columnTotals[hoverIndex] ?? 0)}
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div aria-hidden className="relative h-4 pl-16 text-3xs text-muted-foreground">
          {periods.map((period, index) =>
            index === 0 || index % tickEvery === 0 ? (
              <span
                key={period}
                className="absolute whitespace-nowrap"
                style={{
                  left: `${((index + 0.5) / periods.length) * 100}%`,
                  transform:
                    index === 0
                      ? "translateX(0)"
                      : index >= periods.length - tickEvery
                        ? "translateX(-100%)"
                        : "translateX(-50%)",
                }}
              >
                {formatPeriod(period)}
              </span>
            ) : null,
          )}
        </div>

        <div className="sr-only">
          <table>
            <caption>
              {resolution === "hour"
                ? metric === "tokens"
                  ? gt`Hourly tokens by model`
                  : gt`Hourly cost by model`
                : metric === "tokens"
                  ? gt`Daily tokens by model`
                  : gt`Daily cost by model`}
            </caption>
            <thead>
              <tr>
                <th scope="col">{resolution === "hour" ? gt`Hour` : gt`Day`}</th>
                {visible.map((s) => (
                  <th key={s.key} scope="col">
                    {s.key === MORE_KEY ? gt`More` : s.label}
                  </th>
                ))}
                {visible.length > 1 ? (
                  <th scope="col">
                    <T>Total</T>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {periods.map((period, index) => (
                <tr key={period}>
                  <th scope="row">{formatTooltipPeriod(period)}</th>
                  {visible.map((s) => (
                    <td key={s.key}>{format(s.values[index] ?? 0)}</td>
                  ))}
                  {visible.length > 1 ? <td>{format(columnTotals[index] ?? 0)}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
