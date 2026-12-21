import { useGT } from "gt-react-native";
import { View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useZenColors } from "../zen-overview/ZenStyle";

export function AgendaFilter(props: {
  readonly label: string;
  readonly value: string | null;
  readonly options: readonly { id: string; title: string; unavailable?: boolean }[];
  readonly onSelect: (id: string | null) => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const title = props.options.find((item) => item.id === props.value)?.title ?? props.label;
  return (
    <Menu
      style={{ flex: 1, minWidth: 0 }}
      accessibilityRole="button"
      accessibilityLabel={title}
      actions={[{ id: "", title: props.label, unavailable: false }, ...props.options].map(
        (item) => ({
          id: `filter:${item.id}`,
          title: item.unavailable ? gt`Unavailable: ${{ host: item.title }}` : item.title,
          state: item.id === (props.value ?? "") ? "on" : "off",
        }),
      )}
      onPressAction={({ nativeEvent }) =>
        props.onSelect(nativeEvent.event.slice("filter:".length) || null)
      }
    >
      <View
        className="min-h-[44px] flex-row items-center gap-2 rounded-full px-3"
        style={{ backgroundColor: colors.panel }}
      >
        <Text numberOfLines={1} className="flex-1" style={{ color: colors.ink, fontSize: 13 }}>
          {title}
        </Text>
        <SymbolView name="chevron.down" size={14} tintColor={colors.muted} />
      </View>
    </Menu>
  );
}
