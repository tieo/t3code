import type { AgendaCallState } from "@t3tools/client-runtime/state/agenda-stage-v3";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { showTooltip } from "./agendaPresentation";

export function OrbDisc(props: { readonly size: number; readonly dimmed?: boolean }) {
  const colors = useZenColors();
  return (
    <View
      style={{
        width: props.size,
        height: props.size,
        borderRadius: props.size / 2,
        backgroundColor: colors.zen,
        opacity: props.dimmed ? 0.4 : 1,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        style={{
          width: props.size * 0.55,
          height: props.size * 0.55,
          borderRadius: props.size,
          backgroundColor: colors.mint,
          opacity: 0.7,
        }}
      />
    </View>
  );
}

/** The header orb: a 40 dp disc in a 48 dp target. A tap starts the conversation. */
export function AgendaOrbButton(props: {
  readonly call: AgendaCallState;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const hover = gt`Talk it through: the assistant reads each open item and takes your spoken answers`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={hover}
      accessibilityState={{ busy: props.call.phase === "failed" && props.call.pending }}
      className="h-12 w-12 items-center justify-center"
      onPress={props.onPress}
      onLongPress={() => showTooltip(hover)}
    >
      <OrbDisc size={40} dimmed={props.call.phase === "failed"} />
    </Pressable>
  );
}

/** A 72 dp bar at the bottom of the list while a call runs; it replaces the Review pill. */
export function AgendaMiniBar(props: {
  readonly subject: string;
  readonly position: { readonly index: number; readonly total: number } | null;
  readonly kindIcon: Parameters<typeof SymbolView>[0]["name"];
  readonly call: AgendaCallState;
  readonly onOpen: () => void;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const failed = props.call.phase === "failed" ? props.call : null;
  return (
    <View
      className="h-[72px] flex-row items-center gap-2 border-t px-3"
      style={{ borderColor: colors.line, backgroundColor: colors.panel }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Toggle the call`}
        className="h-12 w-12 items-center justify-center"
        onPress={props.onToggle}
        onLongPress={() => showTooltip(gt`Toggle the call`)}
      >
        <OrbDisc size={32} dimmed={failed !== null} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        className="min-h-[48px] flex-1 flex-row items-center gap-2"
        onPress={props.onOpen}
        onLongPress={() => showTooltip(gt`Back to the item being spoken`)}
      >
        <Text
          numberOfLines={2}
          className="flex-1"
          style={{ color: failed ? colors.red : colors.ink }}
        >
          {failed ? failed.words : props.subject.slice(0, 80)}
        </Text>
        {props.position ? (
          <View className="flex-row items-center gap-1">
            <SymbolView name={props.kindIcon} size={14} tintColor={colors.muted} />
            <Text style={{ color: colors.muted, fontSize: 12 }}>
              {gt`${{ index: props.position.index }} of ${{ total: props.position.total }}`}
            </Text>
          </View>
        ) : null}
        <SymbolView name="chevron.down" size={16} tintColor={colors.muted} />
      </Pressable>
    </View>
  );
}

const BARS = 8;

/** The call row, 76 dp: orb with a ring, level bars, Type, Pause or Play, and End. */
export function AgendaCallRow(props: {
  readonly paused: boolean;
  /** Eight levels from 0 to 1; zeros while no sound is heard. */
  readonly levels: readonly number[];
  readonly onType: () => void;
  readonly onPause: () => void;
  readonly onEnd: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  return (
    <View className="h-[76px] flex-row items-center gap-3 px-3">
      <View
        className="items-center justify-center rounded-full border-2"
        style={{ width: 68, height: 68, borderColor: props.paused ? colors.line : colors.zen }}
      >
        <OrbDisc size={56} dimmed={props.paused} />
      </View>
      <View className="h-10 flex-1 flex-row items-center gap-1" accessibilityElementsHidden>
        {Array.from({ length: BARS }, (_, index) => (
          <View
            key={index}
            className="w-1.5 rounded-full"
            style={{
              height: 4 + 32 * Math.min(1, Math.max(0, props.levels[index] ?? 0)),
              backgroundColor: colors.mint,
            }}
          />
        ))}
      </View>
      <CallButton icon="keyboard" label={gt`Type`} onPress={props.onType} />
      <CallButton
        icon={props.paused ? "play.fill" : "pause.fill"}
        label={props.paused ? gt`Resume` : gt`Pause`}
        onPress={props.onPause}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`End the call`}
        className="h-12 w-12 items-center justify-center rounded-full"
        style={{ backgroundColor: colors.red }}
        onPress={props.onEnd}
        onLongPress={() => showTooltip(gt`End the call`)}
      >
        <SymbolView name="xmark" size={20} tintColor={colors.bg} />
      </Pressable>
    </View>
  );
}

function CallButton(props: {
  readonly icon: Parameters<typeof SymbolView>[0]["name"];
  readonly label: string;
  readonly onPress: () => void;
}) {
  const colors = useZenColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      className="h-12 w-12 items-center justify-center rounded-full"
      style={{ backgroundColor: colors.panel }}
      onPress={props.onPress}
      onLongPress={() => showTooltip(props.label)}
    >
      <SymbolView name={props.icon} size={20} tintColor={colors.ink} />
    </Pressable>
  );
}

const FAILURE_ICON = {
  mic_denied: "mic.slash",
  unreachable: "wifi.slash",
  voice_unavailable: "speaker.wave.2",
  call_dropped: "xmark.circle",
} as const;

/** A failure replaces the call row in place: the source's words and the one control that fixes it. */
export function AgendaCallFailureRow(props: {
  readonly call: Extract<AgendaCallState, { phase: "failed" }>;
  readonly onAllow: () => void;
  readonly onRetry: () => void;
  readonly onPickVoice: () => void;
  readonly onEnd: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { call } = props;
  return (
    <View className="min-h-[76px] flex-row items-center gap-3 px-3" accessibilityRole="alert">
      <OrbDisc size={40} dimmed />
      <SymbolView name={FAILURE_ICON[call.cause]} size={18} tintColor={colors.red} />
      <Text className="flex-1" style={{ color: colors.ink }}>
        {call.words}
      </Text>
      {call.cause === "mic_denied" ? (
        <TextButton label={gt`Allow`} onPress={props.onAllow} />
      ) : (
        <>
          {call.cause === "voice_unavailable" ? (
            <TextButton label={gt`Pick another voice`} onPress={props.onPickVoice} />
          ) : null}
          <TextButton label={gt`Retry`} disabled={call.pending} onPress={props.onRetry} />
        </>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`End the call`}
        className="h-12 w-12 items-center justify-center rounded-full"
        style={{ backgroundColor: colors.red }}
        onPress={props.onEnd}
        onLongPress={() => showTooltip(gt`End the call`)}
      >
        <SymbolView name="xmark" size={20} tintColor={colors.bg} />
      </Pressable>
    </View>
  );
}

export function TextButton(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  const colors = useZenColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      className="min-h-[48px] justify-center px-2"
      onPress={props.onPress}
    >
      <Text style={{ color: props.disabled ? colors.muted : colors.zen }}>{props.label}</Text>
    </Pressable>
  );
}
