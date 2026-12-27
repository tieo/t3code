import { useMemo } from "react";

import { useTheme } from "../../ui/theme.ts";
import { UsageChartView } from "../../ui/UsageChartView.tsx";
import type { UsageOverview } from "./usageChartData.ts";

export function UsageDailyChart(props: {
  readonly days: UsageOverview["days"];
  readonly height: number;
  readonly color: (slot: number | null) => string;
  readonly onSelectIndex: (index: number | null) => void;
}) {
  const theme = useTheme();
  const { days, color } = props;
  const dataJson = useMemo(
    () =>
      JSON.stringify(
        days.map((bucket) => ({
          day: bucket.day,
          total: bucket.total,
          segments: bucket.values.map((entry) => ({
            provider: entry.key ?? "",
            value: entry.value,
            color: color(entry.slot),
          })),
        })),
      ),
    [days, color],
  );

  return (
    <UsageChartView
      dataJson={dataJson}
      ruleColor={theme.muted}
      onSelectIndex={(index) => props.onSelectIndex(index >= 0 ? index : null)}
      layout={{ height: props.height, width: "100%" }}
    />
  );
}
