import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";

export type ThreadLineProps = {
  readonly threadTitle: string | null;
  readonly age: string;
  readonly absoluteTime: string;
  readonly onOpenThread: (() => void) | null;
};

/** The line under a heading: the source thread as a chip, and the age, which a tap turns into the absolute time. */
export function ThreadLine(props: ThreadLineProps) {
  const gt = useGT();
  const colors = useZenColors();
  const [absolute, setAbsolute] = useState(false);
  return (
    <View className="flex-row items-center gap-2">
      {props.threadTitle ? (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={gt`Open ${{ name: props.threadTitle }}`}
          disabled={props.onOpenThread === null}
          className="min-h-[48px] max-w-[70%] flex-row items-center gap-1 rounded-full px-3"
          style={{ backgroundColor: colors.panel }}
          onPress={() => props.onOpenThread?.()}
          accessibilityHint={gt`Open ${{ name: props.threadTitle ?? "" }}`}
        >
          <SymbolView name="bubble.left" size={14} tintColor={colors.zen} />
          <Text numberOfLines={1} style={{ color: colors.ink, fontSize: 13, flexShrink: 1 }}>
            {props.threadTitle}
          </Text>
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.absoluteTime}
        className="min-h-[48px] justify-center"
        onPress={() => setAbsolute(!absolute)}
      >
        <Text style={{ color: colors.muted, fontSize: 12 }}>
          {absolute ? props.absoluteTime : props.age}
        </Text>
      </Pressable>
    </View>
  );
}
