import { agendaScopeStep } from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { AgendaScopeV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaKeyProps } from "./agendaKeys";

const SCOPE_ICON = { chat: "bubble.left", project: "folder", all: "globe" } as const;

/**
 * Three equal sibling segments, narrowest first. The list header shows labels; an item's header
 * shows icons only, with the full label as the accessibility name.
 */
export function AgendaScopeSegments(props: {
  readonly selected: AgendaScopeV3;
  readonly segments: ReadonlyArray<{ readonly scope: AgendaScopeV3; readonly disabled: boolean }>;
  readonly iconOnly: boolean;
  readonly onSelect: (scope: AgendaScopeV3) => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const labels = {
    chat: gt`This chat`,
    project: gt`This project`,
    all: gt`All projects`,
  };
  const hover = {
    chat: gt`Show only the items of this chat`,
    project: gt`Show only this project`,
    all: gt`Show every project`,
  };
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={gt`Scope`}
      className="flex-row overflow-hidden rounded-full"
      style={{ backgroundColor: colors.panel }}
    >
      {props.segments.map(({ scope, disabled }) => {
        const selected = scope === props.selected;
        const tint = selected ? colors.primaryText : colors.muted;
        return (
          <Pressable
            key={scope}
            accessibilityRole="radio"
            accessibilityLabel={labels[scope]}
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            {...agendaKeyProps(["ArrowLeft", "ArrowRight", "Enter", " "], (key) => {
              const target =
                key === "ArrowLeft"
                  ? agendaScopeStep(props.segments, scope, -1)
                  : key === "ArrowRight"
                    ? agendaScopeStep(props.segments, scope, 1)
                    : scope;
              if (target !== null && target !== props.selected) props.onSelect(target);
            })}
            className={
              props.iconOnly
                ? "min-h-[40px] w-10 flex-none flex-row items-center justify-center rounded-full"
                : "min-h-[40px] flex-1 flex-row items-center justify-center gap-1 rounded-full px-3"
            }
            style={{
              backgroundColor: selected ? colors.zen : undefined,
              minWidth: props.iconOnly ? 38 : 0,
              opacity: disabled ? 0.5 : 1,
            }}
            onPress={() => {
              if (!selected) props.onSelect(scope);
            }}
            accessibilityHint={
              disabled ? gt`No chat is open` : props.iconOnly ? labels[scope] : hover[scope]
            }
          >
            {props.iconOnly ? (
              <SymbolView name={SCOPE_ICON[scope]} size={18} tintColor={tint} />
            ) : (
              <Text numberOfLines={1} style={{ color: tint, fontSize: 13 }}>
                {labels[scope]}
              </Text>
            )}
          </Pressable>
        );
      })}
    </View>
  );
}
