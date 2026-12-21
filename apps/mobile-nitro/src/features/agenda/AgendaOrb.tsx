import { msg } from "gt-i18n";
import { type ReactNode, useRef, useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { ComposerEditor } from "../../ui/ComposerEditor.tsx";
import { agendaCall, useAgendaCall } from "./agendaCall.ts";
import { orbViewOf } from "./orbView.ts";

/** Whether the call sits in the mini bar; the call itself lives in the driver. */
let minimised = false;
const minimisedListeners = new Set<() => void>();
export const agendaOrb = {
  minimised: () => minimised,
  subscribe(listener: () => void) {
    minimisedListeners.add(listener);
    return () => void minimisedListeners.delete(listener);
  },
  setMinimised(value: boolean) {
    minimised = value;
    for (const listener of minimisedListeners) listener();
  },
};
export const useAgendaOrb = () => orbViewOf(useAgendaCall());
const useMinimised = () => useSyncExternalStore(agendaOrb.subscribe, agendaOrb.minimised);

const FAILURE_ICON = {
  mic_denied: "mic.slash",
  unreachable: "wifi.slash",
  voice_unavailable: "mic.slash",
  call_dropped: "wifi.slash",
} as const;

/** The round gradient orb in a 48 dp target. */
export function Orb(props: {
  readonly size: number;
  readonly dimmed?: boolean;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
}) {
  const theme = useTheme();
  const disc = (
    <View
      layout={{
        width: props.size,
        height: props.size,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{
        background: theme.primary,
        cornerRadius: props.size / 2,
        opacity: props.dimmed ? 0.4 : 1,
      }}
    >
      <Icon name="waveform" size={Math.round(props.size * 0.5)} color={theme.primaryForeground} />
    </View>
  );
  return props.onPress ? (
    <Pressable
      onPress={props.onPress}
      {...(props.onLongPress ? { onLongPress: props.onLongPress } : {})}
      layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
    >
      {disc}
    </Pressable>
  ) : (
    disc
  );
}

export function HeaderOrb(props: {
  readonly host: string | null;
  readonly onTip: (text: string) => void;
}) {
  const m = useMessages();
  const view = useAgendaOrb();
  return (
    <Orb
      size={40}
      dimmed={view.kind === "failed" || (view.kind === "idle" && props.host === null)}
      onPress={() => {
        if (view.kind === "idle" && props.host === null) props.onTip(m(msg("Unavailable")));
        else if (view.kind === "idle") agendaCall.begin(props.host);
        else agendaOrb.setMinimised(false);
      }}
      onLongPress={() =>
        props.onTip(
          m(
            msg(
              "Talk it through: the assistant reads each open item and takes your spoken answers",
            ),
          ),
        )
      }
    />
  );
}

/** A failed or live call, in place at the screen's bottom: the source's words and the one control that fixes it. */
export function CallRow(props: {
  readonly subject: string | null;
  readonly onTip: (text: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("bottom");
  const view = useAgendaOrb();
  const mini = useMinimised();
  const typed = useRef("");
  if (view.kind === "idle") return null;
  const shell = (children: ReactNode) => (
    <View
      layout={{
        marginLeft: 12,
        marginRight: 12,
        marginTop: 12,
        marginBottom: 12 + insets.bottom,
        padding: 10,
        minHeight: 72,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
      }}
      style={{ background: theme.card, cornerRadius: 20 }}
    >
      {children}
    </View>
  );
  const round = (icon: string, label: string, onPress: () => void, danger = false) => (
    <Pressable
      onPress={onPress}
      onLongPress={() => props.onTip(label)}
      layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
      style={{ background: danger ? theme.danger : theme.subtle, cornerRadius: 24 }}
    >
      <Icon name={icon} size={20} color={danger ? theme.primaryForeground : theme.foreground} />
    </Pressable>
  );
  if (view.kind === "failed") {
    return shell(
      <>
        <Orb size={32} dimmed />
        <Icon name={FAILURE_ICON[view.reason]} size={18} color={theme.warningForeground} />
        <Text fontSize={14} color={theme.foreground} layout={{ flex: 1 }}>
          {view.message}
        </Text>
        <Button
          label={view.reason === "mic_denied" ? m(msg("Allow")) : m(msg("Retry"))}
          compact
          onPress={() => agendaCall.begin(null)}
        />
        {round("xmark", m(msg("End the call")), () => agendaCall.end())}
      </>,
    );
  }
  if (mini) {
    return shell(
      <Pressable
        onPress={() => agendaOrb.setMinimised(false)}
        layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10 }}
      >
        <Orb size={32} />
        <Text fontSize={14} color={theme.foreground} numberOfLines={2} layout={{ flex: 1 }}>
          {props.subject ?? ""}
        </Text>
        <Icon name="chevron.up" size={16} color={theme.secondary} />
      </Pressable>,
    );
  }
  if (view.typing) {
    return shell(
      <>
        <ComposerEditor
          textColor={theme.foreground}
          placeholderColor={theme.muted}
          fontSize={16}
          lineHeight={21}
          contentInsetVertical={10}
          editable
          scrollEnabled
          enterBehavior="send"
          submitTitle={m(msg("Send"))}
          alternateSubmitTitle={m(msg("Send"))}
          textPasteThresholdBytes={0}
          maxInputChars={4000}
          onChange={({ text }) => {
            typed.current = text;
          }}
          onSelectionChange={() => {}}
          onSubmit={() => {
            const text = typed.current.trim();
            typed.current = "";
            if (text) void agendaCall.typed(text);
          }}
          layout={{ flex: 1, minHeight: 48, maxHeight: 120 }}
          placeholder={m(msg("Your own answer"))}
        />
        {round("xmark", m(msg("Close")), () => void agendaCall.typedClosed())}
      </>,
    );
  }
  return shell(
    <>
      <Orb size={64} dimmed={view.pending} />
      <View layout={{ flex: 1 }} />
      {round("keyboard", m(msg("Type")), () => agendaCall.type())}
      {round(
        view.paused ? "play.fill" : "pause.fill",
        view.paused ? m(msg("Resume")) : m(msg("Pause")),
        () => (view.paused ? void agendaCall.resume() : agendaCall.pause()),
      )}
      {round("xmark", m(msg("End the call")), () => agendaCall.end(), true)}
    </>,
  );
}
