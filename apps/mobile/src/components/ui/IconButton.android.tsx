import type { IconButtonProps } from "./IconButton.types";
import { Pressable, View } from "react-native";

import { useControlTheme } from "./useControlTheme";
import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { SymbolView } from "./AppSymbol";

export function IconButton(props: IconButtonProps) {
  const { colors } = useControlTheme();
  const { iconSize, buttonSize } = useAndroidControlSizing();
  const variant = props.variant ?? "standard";
  const containerColor =
    variant === "primary"
      ? colors["--color-primary"]
      : variant === "danger"
        ? colors["--color-danger"]
        : colors["--color-secondary"];
  const iconTint = props.disabled
    ? "accent-icon-subtle"
    : variant === "primary"
      ? "accent-primary-foreground"
      : variant === "danger"
        ? "accent-danger-foreground"
        : variant === "tonal"
          ? "accent-secondary-foreground"
          : (props.tintColorClassName ?? "accent-foreground");
  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(props.disabled), selected: props.selected }}
      disabled={props.disabled}
      onPress={props.onPress}
      android_ripple={{ borderless: true, radius: buttonSize / 2 }}
      style={{
        width: buttonSize,
        height: buttonSize,
        borderRadius: buttonSize / 2,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor:
          variant === "standard"
            ? undefined
            : props.disabled
              ? colors["--color-subtle-strong"]
              : containerColor,
      }}
    >
      <View pointerEvents="none" importantForAccessibility="no-hide-descendants">
        <SymbolView
          name={props.icon === "ellipsis" ? { ios: "ellipsis", android: "more_vert" } : props.icon}
          size={iconSize * (props.iconScale ?? 1)}
          tintColorClassName={iconTint}
          type="monochrome"
        />
      </View>
    </Pressable>
  );
}
