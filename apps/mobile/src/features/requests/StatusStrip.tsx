import {
  formatEta,
  statusChipTitle,
  type StatusChip,
} from "@t3tools/client-runtime/state/info-items";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useFormattingLocale } from "../../i18n/formattingLocale";

export function statusChipIcon(chip: StatusChip): AppSymbolName {
  if (chip.overdue) return "clock.badge.exclamationmark";
  if (chip.item.kind === "failure") return "exclamationmark.triangle";
  if (chip.item.source === "t3" && chip.key.startsWith("limit:")) return "bolt";
  return "waveform.path.ecg";
}

/** The slot's bold first line: the key as words, or "<provider> limit" for a T3 limit. */
export function useStatusChipTitle() {
  const gt = useGT();
  return (chip: StatusChip) => {
    const title = statusChipTitle(chip);
    return title.kind === "limit"
      ? gt({
          context: "status slot title, a provider's usage limit",
        })`${{ provider: title.provider }} limit`
      : title.text;
  };
}

/** The slot's second line: what it says, then when it ends ("~19:00" for an estimate). */
export function useStatusChipDetail(now: number) {
  const locale = useFormattingLocale();
  return (chip: StatusChip) => {
    const limit = statusChipTitle(chip).kind === "limit";
    const eta =
      chip.item.eta === undefined
        ? null
        : formatEta({ eta: chip.item.eta, etaKind: chip.item.etaKind ?? "estimate", now, locale });
    return [limit ? null : chip.item.text, eta].filter((part) => part !== null).join(" · ");
  };
}

export function StatusStrip(props: {
  readonly chips: ReadonlyArray<StatusChip>;
  readonly now: number;
  readonly onOpen: (chip: StatusChip) => void;
}) {
  const gt = useGT();
  const titleOf = useStatusChipTitle();
  const detailOf = useStatusChipDetail(props.now);
  if (props.chips.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="gap-2 px-4 py-2"
      accessibilityRole="list"
      accessibilityLabel={gt`Status`}
    >
      {props.chips.map((chip) => {
        const title = titleOf(chip);
        const detail = detailOf(chip);
        const failed = chip.item.kind === "failure";
        return (
          <Pressable
            key={`${chip.environmentId}:${chip.key}`}
            accessibilityRole="button"
            accessibilityLabel={`${title}, ${detail}`}
            accessibilityHint={gt`Shows its history`}
            onPress={() => props.onOpen(chip)}
            className={cn(
              "max-w-[240px] flex-row items-center gap-2 rounded-xl border px-3 py-2 active:opacity-70",
              chip.overdue
                ? "border-warning-border bg-warning"
                : failed
                  ? "border-danger-border bg-card"
                  : "border-border bg-card",
            )}
          >
            <SymbolView
              name={statusChipIcon(chip)}
              size={16}
              tintColorClassName={
                chip.overdue
                  ? "accent-warning-foreground"
                  : failed
                    ? "accent-danger-foreground"
                    : "accent-icon-muted"
              }
            />
            <View className="shrink">
              <Text textRole="footnote" numberOfLines={1} className="font-t3-bold text-foreground">
                {title}
              </Text>
              {detail === "" ? null : (
                <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                  {detail}
                </Text>
              )}
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
