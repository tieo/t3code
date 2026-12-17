import type { CallState } from "@t3tools/client-runtime/conversation/callMachine";
import { useGT } from "gt-react-native";
import { Pressable, TextInput, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaCallView } from "./agendaModel";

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

/** The header orb: a 40 dp disc in a 48 dp target. A tap starts the conversation, and ends a running one. */
export function AgendaOrbButton(props: { readonly call: CallState; readonly onPress: () => void }) {
  const gt = useGT();
  const hover = gt`Talk it through: the assistant reads each open item and takes your spoken answers`;
  const view = agendaCallView(props.call);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={hover}
      accessibilityState={{ busy: view === "pending", selected: view === "live" }}
      className="h-12 w-12 items-center justify-center"
      onPress={props.onPress}
    >
      <OrbDisc size={40} dimmed={view === "failed" || view === "paused"} />
    </Pressable>
  );
}

function usePhaseWords() {
  const gt = useGT();
  return {
    starting: gt`Starting`,
    listening: gt`Listening`,
    hearing: gt`Hearing you`,
    transcribing: gt`Writing it down`,
    thinking: gt`Thinking`,
    speaking: gt`Speaking`,
    paused: gt`Paused`,
    typing: gt`Waiting for your text`,
  } as const;
}

/** A 72 dp bar at the bottom of the list while a call runs. */
export function AgendaMiniBar(props: {
  readonly subject: string;
  readonly position: { readonly index: number; readonly total: number } | null;
  readonly kindIcon: Parameters<typeof SymbolView>[0]["name"];
  readonly call: CallState;
  readonly onOpen: () => void;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const words = usePhaseWords();
  const { failure, phase } = props.call;
  const line =
    failure?.message ??
    (props.subject !== ""
      ? props.subject.slice(0, 80)
      : (words[phase as keyof typeof words] ?? ""));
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
      >
        <OrbDisc size={32} dimmed={failure !== null} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt`Back to the item being spoken`}
        className="min-h-[48px] flex-1 flex-row items-center gap-2"
        onPress={props.onOpen}
      >
        <Text
          numberOfLines={2}
          className="flex-1"
          style={{ color: failure ? colors.red : colors.ink }}
        >
          {line}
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

/** The call row, 76 dp: orb with a ring, level bars, Type, Pause or Resume, and End. */
export function AgendaCallRow(props: {
  readonly call: CallState;
  /** Eight levels from 0 to 1; zeros while no sound is heard. */
  readonly levels: readonly number[];
  readonly onType: () => void;
  readonly onPause: () => void;
  readonly onEnd: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const words = usePhaseWords();
  const paused = props.call.phase === "paused";
  return (
    <View className="h-[76px] flex-row items-center gap-3 px-3">
      <View
        className="items-center justify-center rounded-full border-2"
        style={{ width: 68, height: 68, borderColor: paused ? colors.line : colors.zen }}
        accessibilityLabel={words[props.call.phase as keyof typeof words]}
      >
        <OrbDisc size={56} dimmed={paused} />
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
        icon={paused ? "play.fill" : "pause.fill"}
        label={paused ? gt`Resume` : gt`Pause`}
        onPress={props.onPause}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`End the call`}
        className="h-12 w-12 items-center justify-center rounded-full"
        style={{ backgroundColor: colors.red }}
        onPress={props.onEnd}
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
    >
      <SymbolView name={props.icon} size={20} tintColor={colors.ink} />
    </Pressable>
  );
}

/** The note field a call opens for Type: the call waits, Send or Close brings it back. */
export function AgendaCallTypeRow(props: {
  readonly value: string;
  readonly onChange: (text: string) => void;
  readonly onSend: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const canSend = props.value.trim() !== "";
  return (
    <View className="min-h-[76px] flex-row items-center gap-1 px-3">
      <TextInput
        autoFocus
        accessibilityLabel={gt`Type to the assistant`}
        placeholder={gt`Type to the assistant`}
        placeholderTextColor={colors.muted}
        value={props.value}
        onChangeText={props.onChange}
        multiline
        className="flex-1 px-2 py-2"
        style={{ color: colors.ink, maxHeight: 112 }}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Close`}
        className="h-12 w-12 items-center justify-center"
        onPress={props.onClose}
      >
        <SymbolView name="xmark" size={20} tintColor={colors.muted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Send`}
        accessibilityState={{ disabled: !canSend }}
        disabled={!canSend}
        className="h-12 w-12 items-center justify-center rounded-full"
        style={{ backgroundColor: canSend ? colors.zen : colors.line }}
        onPress={props.onSend}
      >
        <SymbolView
          name="arrow.up"
          size={20}
          tintColor={canSend ? colors.primaryText : colors.muted}
        />
      </Pressable>
    </View>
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
  readonly failure: NonNullable<CallState["failure"]>;
  readonly pending: boolean;
  readonly onAllow: () => void;
  readonly onRetry: () => void;
  readonly onPickVoice: () => void;
  readonly onEnd: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { failure } = props;
  return (
    <View className="min-h-[76px] flex-row items-center gap-3 px-3" accessibilityRole="alert">
      <OrbDisc size={40} dimmed />
      <SymbolView name={FAILURE_ICON[failure.kind]} size={18} tintColor={colors.red} />
      <Text className="flex-1" style={{ color: colors.ink }}>
        {failure.message}
      </Text>
      {failure.kind === "mic_denied" ? (
        <TextButton label={gt`Allow`} onPress={props.onAllow} />
      ) : (
        <>
          {failure.kind === "voice_unavailable" ? (
            <TextButton label={gt`Pick another voice`} onPress={props.onPickVoice} />
          ) : null}
          <TextButton label={gt`Retry`} disabled={props.pending} onPress={props.onRetry} />
        </>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`End the call`}
        className="h-12 w-12 items-center justify-center rounded-full"
        style={{ backgroundColor: colors.red }}
        onPress={props.onEnd}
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
