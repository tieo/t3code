import { msg } from "gt-i18n";
import { type ReactNode, useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { type OrbEvent, type OrbState, orbIdle, orbStep } from "./agendaStage.ts";

/**
 * The conversation's state, shared by the header orb, the mini bar and the call row. The Agenda
 * conversation has no voice transport in this client yet, so starting it reports that in the
 * source's words instead of showing a call that is not there.
 */
let orb: OrbState = orbIdle;
const listeners = new Set<() => void>();
export const agendaOrb = {
  get: () => orb,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
  send(event: OrbEvent) {
    const next = event.type === "start" || event.type === "retry" ? orbStep(orbStep(orb, event), { type: "fail", reason: "voice_unavailable" }) : orbStep(orb, event);
    orb = next;
    for (const listener of listeners) listener();
  },
};
export const useAgendaOrb = () => useSyncExternalStore(agendaOrb.subscribe, agendaOrb.get);

const FAILURE_WORDS = {
  mic_denied: msg("Microphone access is off"),
  unreachable: msg("Cannot reach the host"),
  voice_unavailable: msg("The Agenda conversation is not available in this app yet"),
  call_dropped: msg("Call dropped"),
} as const;
const FAILURE_ICON = {
  mic_denied: "mic.slash",
  unreachable: "wifi.slash",
  voice_unavailable: "mic.slash",
  call_dropped: "wifi.slash",
} as const;

/** The round gradient orb in a 48 dp target. */
export function Orb(props: { readonly size: number; readonly dimmed?: boolean; readonly onPress?: () => void; readonly onLongPress?: () => void }) {
  const theme = useTheme();
  const disc = (
    <View
      layout={{ width: props.size, height: props.size, alignItems: "center", justifyContent: "center" }}
      style={{ background: theme.primary, cornerRadius: props.size / 2, opacity: props.dimmed ? 0.4 : 1 }}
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

export function HeaderOrb(props: { readonly onTip: (text: string) => void }) {
  const m = useMessages();
  const state = useAgendaOrb();
  return (
    <Orb
      size={40}
      dimmed={state.phase === "failed"}
      onPress={() => {
        if (state.phase === "idle") agendaOrb.send({ type: "start" });
        else if (state.phase === "live") agendaOrb.send({ type: "restore" });
      }}
      onLongPress={() => props.onTip(m(msg("Talk it through: the assistant reads each open item and takes your spoken answers")))}
    />
  );
}

/** A failed or live call, in place at the screen's bottom: the source's words and the one control that fixes it. */
export function CallRow(props: { readonly subject: string | null; readonly onTip: (text: string) => void }) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("bottom");
  const state = useAgendaOrb();
  if (state.phase === "idle") return null;
  const shell = (children: ReactNode) => (
    <View
      layout={{ marginLeft: 12, marginRight: 12, marginTop: 12, marginBottom: 12 + insets.bottom, padding: 10, minHeight: 72, flexDirection: "row", alignItems: "center", gap: 10 }}
      style={{ background: theme.card, cornerRadius: 20 }}
    >
      {children}
    </View>
  );
  if (state.phase === "failed") {
    const fix = state.reason === "mic_denied" ? m(msg("Allow")) : m(msg("Retry"));
    return shell(
      <>
        <Orb size={32} dimmed />
        <Icon name={FAILURE_ICON[state.reason]} size={18} color={theme.warningForeground} />
        <Text fontSize={14} color={theme.foreground} layout={{ flex: 1 }}>{m(FAILURE_WORDS[state.reason])}</Text>
        <Button label={fix} compact onPress={() => agendaOrb.send({ type: "retry" })} />
        <Pressable onPress={() => agendaOrb.send({ type: "end" })} onLongPress={() => props.onTip(m(msg("End the call")))} layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}>
          <Icon name="xmark" size={18} color={theme.secondary} />
        </Pressable>
      </>,
    );
  }
  if (state.minimised) {
    return shell(
      <>
        <Pressable onPress={() => agendaOrb.send({ type: "restore" })} layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Orb size={32} />
          <Text fontSize={14} color={theme.foreground} numberOfLines={2} layout={{ flex: 1 }}>{props.subject ?? ""}</Text>
          <Icon name="chevron.up" size={16} color={theme.secondary} />
        </Pressable>
      </>,
    );
  }
  const round = (icon: string, label: string, onPress: () => void, danger = false) => (
    <Pressable onPress={onPress} onLongPress={() => props.onTip(label)} layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }} style={{ background: danger ? theme.danger : theme.subtle, cornerRadius: 24 }}>
      <Icon name={icon} size={20} color={danger ? theme.primaryForeground : theme.foreground} />
    </Pressable>
  );
  return shell(
    <>
      <Orb size={64} />
      <View layout={{ flex: 1 }} />
      {round("keyboard", m(msg("Type")), () => agendaOrb.send({ type: "type" }))}
      {round(state.paused ? "play.fill" : "pause.fill", state.paused ? m(msg("Resume")) : m(msg("Pause")), () => agendaOrb.send({ type: "pause" }))}
      {round("xmark", m(msg("End the call")), () => agendaOrb.send({ type: "end" }), true)}
    </>,
  );
}
