import type { ZenOverviewRow } from "@t3tools/client-runtime/state/zen-overview";
import { formatEta } from "@t3tools/client-runtime/state/info-items";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { ZEN_TYPE_ICONS, useTypeLabel } from "./ZenOverviewRow";
import { useZenColors } from "./ZenStyle";
import { useZenDelivery } from "./ZenRowControls";
import type { Section } from "./zenSections";

export function ZenQueueRow({
  row,
  section,
  first,
  sameThread,
  last,
  project,
  onPress,
  now,
}: {
  row: ZenOverviewRow;
  section: Section;
  first: boolean;
  sameThread: boolean;
  last: boolean;
  project?: string;
  onPress: () => void;
  now: number;
}) {
  const gt = useGT();
  const label = useTypeLabel();
  const colors = useZenColors();
  const locale = useFormattingLocale();
  const item = row.top;
  const action = section === "need" || section === "later";
  const fresh = section === "res";
  const answered = section === "answers";
  const delivery = useZenDelivery(row.key);
  const uncertain = delivery?.state === "unconfirmed";
  const failed = delivery?.state === "failed";
  const tone =
    failed || item?.type === "failure"
      ? colors.red
      : action
        ? colors.gold
        : fresh || answered
          ? colors.mint
          : colors.muted;

  const icon = failed
    ? "exclamationmark.circle"
    : uncertain
      ? "questionmark.circle"
      : answered
        ? "checkmark.circle"
        : item
          ? ZEN_TYPE_ICONS[item.type]
          : "clock";
  const source = [project, row.title].filter(Boolean).join(" / ");
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      className="mx-[18px] flex-row items-center gap-3 active:opacity-60"
      style={{
        paddingHorizontal: action ? 14 : 0,
        paddingVertical: action ? 16 : 12,
        backgroundColor: action ? colors.panel : undefined,
        borderTopWidth: first ? 0 : 1,
        borderTopColor: colors.line,
        borderTopLeftRadius: action && first ? 17 : 0,
        borderTopRightRadius: action && first ? 17 : 0,
        borderBottomLeftRadius: action && last ? 17 : 0,
        borderBottomRightRadius: action && last ? 17 : 0,
      }}
    >
      {action ? (
        <View
          className="size-9 items-center justify-center rounded-xl"
          style={{ backgroundColor: tone + "18" }}
        >
          <SymbolView name={icon} size={20} tintColor={tone} />
        </View>
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        {fresh && !sameThread && source ? (
          <View className="flex-row items-center gap-2">
            <SymbolView name="folder" size={17} tintColor={colors.muted} />
            <Text textRole="footnote" className="flex-1" style={{ color: colors.muted }}>
              {source}
            </Text>
          </View>
        ) : null}
        <View
          className="gap-1"
          style={
            fresh
              ? { borderLeftWidth: 2, borderLeftColor: colors.mint, paddingLeft: 13 }
              : undefined
          }
        >
          {item ? (
            <View className="flex-row flex-wrap items-center gap-1.5">
              {!action ? <SymbolView name={icon} size={17} tintColor={tone} /> : null}
              <Text textRole="footnote" className="font-t3-medium" style={{ color: tone }}>
                {failed
                  ? label("failure")
                  : uncertain
                    ? gt`Delivery unconfirmed`
                    : answered
                      ? gt`Answer received`
                      : label(item.type)}
              </Text>
              {!fresh ? (
                <Text textRole="footnote" className="shrink" style={{ color: colors.muted }}>
                  {source}
                </Text>
              ) : null}
              {!action ? (
                <Text
                  textRole="footnote"
                  className="ml-auto tabular-nums"
                  style={{ color: colors.muted }}
                >
                  {formatEta({ eta: item.at, etaKind: "known", locale, now })}
                </Text>
              ) : null}
            </View>
          ) : null}
          <Text
            textRole="body"
            numberOfLines={3}
            className="font-t3-medium"
            style={{
              color: colors.ink,
              fontSize: action ? 16 : 15,
              lineHeight: 22,
              letterSpacing: -0.35,
            }}
          >
            {item?.text || row.turnEnd?.lastMessage || source || gt`Unknown session`}
          </Text>
          {item?.infoItem?.answer ? (
            <Text textRole="body" style={{ color: colors.mint }}>
              {item.infoItem.answer}
            </Text>
          ) : null}
        </View>
      </View>
      <SymbolView name="chevron.right" size={17} tintColor={colors.muted} />
    </Pressable>
  );
}
