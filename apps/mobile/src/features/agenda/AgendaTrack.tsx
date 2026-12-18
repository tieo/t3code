import { agendaTrackIndex } from "@t3tools/client-runtime/state/agenda-stage-v3";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";

/**
 * One tick per item that needs the user, then one block per later section. The tick of the
 * current item is lit. A tap opens the item at that tick; dragging across ticks shows the item
 * under the finger and opens it on release. The strip reads touches itself so a tap and a
 * drag are one gesture.
 */
export function AgendaTrack(props: {
  readonly ticks: ReadonlyArray<{ readonly key: string; readonly subject: string }>;
  readonly blocks: number;
  readonly litKey: string | null;
  readonly onOpen: (key: string) => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const [width, setWidth] = useState(0);
  const [scrub, setScrub] = useState<number | null>(null);
  if (props.ticks.length === 0 && props.blocks === 0) return null;
  const at = (x: number) => agendaTrackIndex(x, width, props.ticks.length);
  const shown = scrub === null ? undefined : props.ticks[scrub];
  return (
    <View className="px-4 pb-1">
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={gt`Track`}
        accessibilityValue={{ text: shown?.subject ?? "" }}
        hitSlop={{ top: 8, bottom: 8 }}
        className="h-8 flex-row items-center gap-1 overflow-hidden"
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        onTouchStart={(event) => setScrub(at(event.nativeEvent.locationX))}
        onTouchMove={(event) => setScrub(at(event.nativeEvent.locationX))}
        onTouchEnd={(event) => {
          const tick = props.ticks[at(event.nativeEvent.locationX) ?? -1];
          setScrub(null);
          if (tick) props.onOpen(tick.key);
        }}
        onTouchCancel={() => setScrub(null)}
      >
        {props.ticks.map((tick, index) => (
          <View
            key={tick.key}
            pointerEvents="none"
            className="h-1.5 flex-1 rounded-full"
            style={{
              backgroundColor:
                tick.key === props.litKey || scrub === index ? colors.zen : colors.line,
            }}
          />
        ))}
        {Array.from({ length: props.blocks }, (_, index) => (
          <View
            key={index}
            pointerEvents="none"
            className="h-1.5 flex-[2] rounded-full"
            style={{ backgroundColor: colors.panel }}
          />
        ))}
      </View>
      {shown ? (
        <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 12 }}>
          {shown.subject}
        </Text>
      ) : null}
    </View>
  );
}
