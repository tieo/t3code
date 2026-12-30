import { T, useGT } from "gt-react";
import { useState } from "react";

import type { UsageSeries } from "@t3tools/client-runtime/state/usage-chart";
import { cn } from "~/lib/utils";

const TICK_COUNT = 4;
/** Room one date or time label needs, in pixels at the smallest text size. */
const LABEL_COLUMNS = 8;

/** Mid tones that hold up on both the light and the dark theme. */
const SERIES_COLORS = [
  "#4e8cff",
  "#f2994a",
  "#27ae60",
  "#bb6bd9",
  "#eb5757",
  "#2bb3c0",
  "#e3b93c",
  "#f78fb3",
] as const;
const REST_COLOR = "#8d95a3";

export const usageSeriesColor = (slot: number | null | undefined): string =>
  (slot === null || slot === undefined ? undefined : SERIES_COLORS[slot]) ?? REST_COLOR;

export interface UsageChartColumn {
  readonly key: string;
  /** Under the axis. */
  readonly label: string;
  /** Read out for the column. */
  readonly title: string;
}

function niceScale(peak: number, minStep: number) {
  if (peak <= 0) return { max: 0, ticks: [0] };
  const rawStep = peak / TICK_COUNT;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = Math.max(
    (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude,
    minStep,
  );
  const max = Math.ceil(peak / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

export function UsageChart({
  columns,
  series,
  format,
  minStep,
  isFaded,
  picked = null,
  onPick,
  onHover,
}: {
  readonly columns: readonly UsageChartColumn[];
  readonly series: readonly UsageSeries[];
  readonly format: (value: number) => string;
  readonly minStep: number;
  /** A series still being read. */
  readonly isFaded?: (series: UsageSeries) => boolean;
  readonly picked?: number | null;
  readonly onPick?: (index: number | null) => void;
  readonly onHover?: (index: number | null) => void;
}) {
  const gt = useGT();
  const [hovered, setHovered] = useState<number | null>(null);
  const totals = columns.map((_, index) =>
    series.reduce((sum, { values }) => sum + (values[index] ?? 0), 0),
  );
  const scale = niceScale(Math.max(0, ...totals), minStep);
  const active = hovered ?? picked;
  const labelEvery = Math.max(1, Math.ceil(columns.length / LABEL_COLUMNS));
  const activeColumn = active === null ? undefined : columns[active];

  const hover = (index: number | null) => {
    if (index === hovered) return;
    setHovered(index);
    onHover?.(index);
  };
  const columnAt = (event: React.PointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width === 0 || columns.length === 0) return null;
    const fraction = (event.clientX - bounds.left) / bounds.width;
    return Math.min(columns.length - 1, Math.max(0, Math.floor(fraction * columns.length)));
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const step = event.key === "ArrowLeft" ? -1 : 1;
      const from = active ?? (step === 1 ? -1 : columns.length);
      hover(Math.min(columns.length - 1, Math.max(0, from + step)));
    } else if (event.key === "Enter" && active !== null) {
      event.preventDefault();
      onPick?.(picked === active ? null : active);
    } else if (event.key === "Escape" && (picked !== null || hovered !== null)) {
      event.preventDefault();
      event.stopPropagation();
      hover(null);
      onPick?.(null);
    }
  };

  return (
    <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-x-2 gap-y-1">
      <div aria-hidden className="relative h-56">
        {scale.max === 0
          ? null
          : scale.ticks.map((tick) => (
              <span
                key={tick}
                className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
                style={{ top: `${100 - (100 * tick) / scale.max}%` }}
              >
                {tick === 0 ? "0" : format(tick)}
              </span>
            ))}
      </div>
      <div
        role="slider"
        aria-label={gt`Usage over time`}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, columns.length - 1)}
        aria-valuenow={active ?? 0}
        aria-valuetext={
          activeColumn === undefined || active === null
            ? gt`Whole period`
            : `${activeColumn.title}: ${format(totals[active] ?? 0)}`
        }
        tabIndex={0}
        className="relative flex h-56 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        onPointerMove={(event) => {
          if (event.pointerType !== "touch") hover(columnAt(event));
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") hover(null);
        }}
        onClick={(event) => {
          const index = columnAt(event);
          if (index !== null) onPick?.(picked === index ? null : index);
        }}
        onBlur={() => hover(null)}
        onKeyDown={onKeyDown}
      >
        {scale.max === 0
          ? null
          : scale.ticks.map((tick) => (
              <span
                key={tick}
                aria-hidden
                className={cn(
                  "pointer-events-none absolute inset-x-0 border-t border-border",
                  tick !== 0 && "border-dashed",
                )}
                style={{ top: `${100 - (100 * tick) / scale.max}%` }}
              />
            ))}
        {columns.map((column, index) => (
          <div
            key={column.key}
            data-usage-column={column.key}
            className={cn(
              "relative flex h-full min-w-0 flex-1 flex-col-reverse rounded-sm px-px",
              onPick && "cursor-pointer",
              picked === index && "ring-1 ring-primary ring-inset",
              active !== null && active !== index && "opacity-40",
            )}
          >
            {scale.max === 0
              ? null
              : series.map((entry) => {
                  const value = entry.values[index] ?? 0;
                  return value > 0 ? (
                    <div
                      key={entry.key ?? "rest"}
                      className={cn("w-full last:rounded-t-xs", isFaded?.(entry) && "opacity-35")}
                      style={{
                        height: `${(100 * value) / scale.max}%`,
                        backgroundColor: usageSeriesColor(entry.slot),
                      }}
                    />
                  ) : null;
                })}
          </div>
        ))}
      </div>
      <div aria-hidden className="col-start-2 flex h-4 text-3xs text-muted-foreground tabular-nums">
        {columns.map((column, index) => (
          <span key={column.key} className="relative min-w-0 flex-1">
            {index % labelEvery === Math.floor(labelEvery / 2) ? (
              <span className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap">
                {column.label}
              </span>
            ) : null}
          </span>
        ))}
      </div>
      {columns.length > 0 && scale.max === 0 ? (
        <p className="col-start-2 text-xs text-muted-foreground">
          <T>No activity in this window.</T>
        </p>
      ) : null}
    </div>
  );
}
