import type { AgendaRowSource } from "@t3tools/client-runtime/state/agenda";
import {
  AGENDA_PROMISED_LABEL,
  agendaScopeLabelsV3,
  type AgendaScopeV3,
  type AgendaThreadChip,
} from "@t3tools/client-runtime/state/agenda-v3";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  type AgendaEtaDisplay,
  agendaBlockedChip,
  agendaThreadChipView,
  etaIsWarning,
  SCOPE_ICONS,
} from "./agendaPresentation.ts";
import { agendaScopeAvailability } from "./agendaScope.ts";

/** Host/project label: muted host and slash, normal-colour project, single-line truncated. */
export function SourceChip(props: {
  readonly source: AgendaRowSource;
  readonly onTip?: ((text: string) => void) | undefined;
}) {
  const theme = useTheme();
  const { source } = props;
  const content = (
    <View layout={{ flexDirection: "row", alignItems: "center", flexShrink: 1 }}>
      {source.host ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {source.host}
        </Text>
      ) : null}
      {source.host && source.project ? (
        <Text fontSize={12} color={theme.muted}>
          /
        </Text>
      ) : null}
      {source.project ? (
        <Text fontSize={12} color={theme.foreground} numberOfLines={1} layout={{ flexShrink: 1 }}>
          {source.project}
        </Text>
      ) : null}
    </View>
  );
  if (!props.onTip) return content;
  return (
    <Pressable
      onPress={() => {}}
      onLongPress={() => props.onTip?.(source.full)}
      layout={{ flexShrink: 1 }}
    >
      {content}
    </Pressable>
  );
}

/** Marks a row the agent promised on its own. */
export function PromisedTag() {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="hand.raised" size={13} color={theme.secondary} />
      <Text fontSize={12} color={theme.secondary}>
        {m(AGENDA_PROMISED_LABEL)}
      </Text>
    </View>
  );
}

/** A long press shows the element's own hover text for two seconds; there is no other long press action. */
export function useTip() {
  const [tip, setTip] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const show = (text: string) => {
    if (timer.current) clearTimeout(timer.current);
    setTip(text);
    timer.current = setTimeout(() => setTip(null), 2000);
  };
  return { tip, show };
}

export function TipBar({ tip, bottom }: { tip: string | null; bottom: number }) {
  const theme = useTheme();
  if (tip === null) return null;
  return (
    <View layout={{ position: "absolute", left: 16, right: 16, bottom, alignItems: "center" }}>
      <View
        layout={{ paddingHorizontal: 14, paddingVertical: 8 }}
        style={{ background: theme.foreground, cornerRadius: 14 }}
      >
        <Text fontSize={13} color={theme.screen}>
          {tip}
        </Text>
      </View>
    </View>
  );
}

export function formatClock(iso: string, locale: string) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
}

/** The scope switch: three equal siblings under the label Scope, icon only in item headers. */
export function ScopeSegments(props: {
  readonly current: ScopedThreadRef | null;
  readonly selected: AgendaScopeV3;
  readonly onSelect: (scope: AgendaScopeV3) => void;
  readonly iconOnly: boolean;
  readonly onTip: (text: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const segments = agendaScopeAvailability(props.current);
  return (
    <View
      layout={{ flexDirection: "row", padding: 2, gap: 2, flexShrink: 1 }}
      style={{ background: theme.subtle, cornerRadius: 18 }}
    >
      {segments.map(({ scope, disabled }) => {
        const label = m(agendaScopeLabelsV3[scope]);
        const on = props.selected === scope;
        const color = disabled ? theme.muted : on ? theme.foreground : theme.secondary;
        const select = () => {
          if (!disabled && !on) props.onSelect(scope);
        };
        const tipText = disabled ? m(msg("No chat is open")) : label;
        const frame = {
          minHeight: 44,
          minWidth: 44,
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "center" as const,
          gap: 6,
          paddingHorizontal: props.iconOnly ? 8 : 10,
          flexShrink: 1,
        };
        const look = {
          background: on ? theme.card : theme.screenClear,
          cornerRadius: 16,
          opacity: disabled ? 0.45 : 1,
        };
        const content = (
          <>
            <Icon name={SCOPE_ICONS[scope]} size={16} color={color} />
            {!props.iconOnly && (
              <Text fontSize={13} color={color} numberOfLines={1} layout={{ flexShrink: 1 }}>
                {label}
              </Text>
            )}
          </>
        );
        // An icon-only segment carries its full label as the accessible name of a native overlay,
        // whose long press lists the same label.
        return props.iconOnly ? (
          <View key={scope} layout={frame} style={look}>
            {content}
            <MenuOverlay
              accessibilityTitle={tipText}
              items={[{ id: scope, title: tipText, group: "", on: false }]}
              onSelect={() => {}}
              onPress={select}
            />
          </View>
        ) : (
          <Pressable
            key={scope}
            onPress={select}
            onLongPress={() => props.onTip(tipText)}
            layout={frame}
            style={look}
          >
            {content}
          </Pressable>
        );
      })}
    </View>
  );
}

export function EtaText(props: { readonly eta: AgendaEtaDisplay; readonly onPress?: () => void }) {
  const m = useMessages();
  const theme = useTheme();
  const locale = useFormattingLocale();
  const { eta } = props;
  const text =
    eta.kind === "time"
      ? formatClock(eta.at, locale)
      : eta.kind === "late"
        ? m(msg`late, now ${{ time: formatClock(eta.at, locale) }}`)
        : eta.kind === "overdue"
          ? m(msg`overdue since ${{ time: formatClock(eta.since, locale) }}`)
          : eta.kind === "asked"
            ? m(msg("ETA asked"))
            : m(msg("No ETA"));
  const body = (
    <Text
      fontSize={13}
      color={etaIsWarning(eta) ? theme.warningForeground : theme.secondary}
      numberOfLines={1}
    >
      {text}
    </Text>
  );
  return props.onPress ? (
    <Pressable onPress={props.onPress} layout={{ minHeight: 48, justifyContent: "center" }}>
      {body}
    </Pressable>
  ) : (
    body
  );
}

function Chip(props: {
  readonly icon: string;
  readonly label: string;
  readonly color: string;
  readonly outlined?: boolean;
  readonly onPress: () => void;
  readonly onLongPress?: () => void;
  readonly pending?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      {...(props.onLongPress ? { onLongPress: props.onLongPress } : {})}
      layout={{
        minHeight: 48,
        justifyContent: "center",
        alignSelf: "flex-start",
        maxWidth: "100%",
      }}
    >
      <View
        layout={{
          height: 28,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          borderWidth: props.outlined ? 1 : 0,
          flexShrink: 1,
        }}
        style={{
          background: props.outlined ? theme.screenClear : theme.subtle,
          borderColor: theme.border,
          cornerRadius: 14,
          opacity: props.pending ? 0.5 : 1,
        }}
      >
        <Icon name={props.icon} size={14} color={props.color} />
        <Text fontSize={13} color={theme.foreground} numberOfLines={1} layout={{ flexShrink: 1 }}>
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

export function BlockedChipView(props: {
  readonly blockedOn: Parameters<typeof agendaBlockedChip>[0];
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const chip = agendaBlockedChip(props.blockedOn);
  if (!chip) return null;
  return (
    <Chip
      icon={chip.icon}
      label={chip.label}
      color={theme.warningForeground}
      onPress={props.onPress}
    />
  );
}

const STATE_WORDS = {
  running: msg("Running"),
  waiting_on_you: msg("Waiting on you"),
  idle: msg("Idle"),
  done: msg("Done"),
  unknown: msg("State unknown"),
} as const;

/** The thread of a request: its state icon and name, or a passive No thread when it has none. */
export function ThreadChipView(props: {
  readonly chip: AgendaThreadChip;
  readonly onOpen: () => void;
  readonly onTip: (text: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const view = agendaThreadChipView(props.chip);
  if (view.kind === "start") {
    return (
      <View
        layout={{
          height: 28,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          borderWidth: 1,
          alignSelf: "flex-start",
        }}
        style={{ borderColor: theme.border, cornerRadius: 14 }}
      >
        <Icon name="plus.bubble" size={14} color={theme.muted} />
        <Text fontSize={13} color={theme.muted}>
          {m(msg("No thread"))}
        </Text>
      </View>
    );
  }
  const tone =
    view.tone === "mint"
      ? theme.done
      : view.tone === "gold"
        ? theme.warningForeground
        : theme.muted;
  const name = props.chip.name ?? "";
  return (
    <Chip
      icon={view.icon}
      label={name}
      color={tone}
      onPress={props.onOpen}
      onLongPress={() => props.onTip(`${m(STATE_WORDS[view.state])}: ${m(msg`open ${{ name }}`)}`)}
    />
  );
}

export function Row(props: { readonly children: ReactNode; readonly gap?: number }) {
  return (
    <View
      layout={{ flexDirection: "row", alignItems: "center", gap: props.gap ?? 8, flexWrap: "wrap" }}
    >
      {props.children}
    </View>
  );
}

/** Starts the thread of a request that has none. */
export function StartThreadButton(props: {
  readonly pending: boolean;
  readonly onStart: () => void;
}) {
  const m = useMessages();
  return (
    <Button
      label={m(msg("Start thread"))}
      icon="plus.bubble"
      tone="primary"
      disabled={props.pending}
      onPress={props.onStart}
    />
  );
}
