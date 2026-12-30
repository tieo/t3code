import { Pressable, View } from "react-native";

import type { UsageOverview } from "./usageChartData";

export interface UsageDailyChartProps {
  readonly days: UsageOverview["days"];
  readonly height: number;
  readonly color: (slot: number | null) => string;
  readonly selected: string | null;
  readonly onSelect: (day: string) => void;
  readonly label: (day: string) => string;
}

export function UsageDailyChart({
  days,
  height,
  color,
  selected,
  onSelect,
  label,
}: UsageDailyChartProps) {
  const max = days.reduce((peak, day) => Math.max(peak, day.total), 0);
  return (
    <View style={{ height }} className="flex-row gap-px">
      {days.map((day) => (
        <Pressable
          key={day.day}
          accessibilityRole="button"
          accessibilityLabel={label(day.day)}
          accessibilityState={{ selected: day.day === selected }}
          onPress={() => onSelect(day.day)}
          className="flex-1 flex-col-reverse overflow-hidden rounded-t-sm active:opacity-70"
          style={{ opacity: selected === null || selected === day.day ? 1 : 0.5 }}
        >
          {day.values.map((entry) => (
            <View
              key={entry.key ?? ""}
              style={{
                height: max === 0 ? 0 : (entry.value / max) * height,
                backgroundColor: color(entry.slot),
              }}
            />
          ))}
        </Pressable>
      ))}
    </View>
  );
}
