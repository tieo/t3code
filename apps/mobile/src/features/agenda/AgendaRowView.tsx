import type {
  AgendaEtaDisplay,
  AgendaBlockedTarget,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import { AGENDA_PROMISED_LABEL, type AgendaRowViewV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useZenColors } from "../zen-overview/ZenStyle";
import { useAgendaAction } from "./agendaActions";
import { agendaRetryStartThread, agendaStartThread, startThreadKey } from "./agendaRequestActions";
import { TextButton } from "./AgendaOrb";
import {
  BLOCKED_ICON,
  THREAD_STATE_ICON,
  agendaRowChips,
  etaText,
  formatClock,
} from "./agendaModel";

export type AgendaRowActions = {
  readonly onOpen: () => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onBlocked: (target: AgendaBlockedTarget) => void;
  readonly onEta: () => void;
};

export function useEtaWords() {
  const gt = useGT();
  return {
    time: (time: string) => time,
    late: (time: string) => gt`late, now ${{ time }}`,
    overdueSince: (time: string) => gt`overdue since ${{ time }}`,
    overdue: gt`Overdue`,
    asked: gt`ETA asked`,
    none: gt`No ETA`,
  };
}

export function ThreadChip(props: {
  readonly thread: Extract<AgendaRowViewV3, { kind: "request" }>["thread"];
  readonly request: { readonly key: string; readonly environmentId: string; readonly id: string };
  readonly onOpenThread: (threadId: string) => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { thread, request } = props;
  const start = useAgendaAction(startThreadKey(request));
  if (thread.state === "none" && start.phase === "done") {
    return (
      <ThreadChip
        thread={{
          state: "unknown",
          threadId: start.result,
          name: gt`New thread`,
          startable: false,
        }}
        request={request}
        onOpenThread={props.onOpenThread}
      />
    );
  }
  if (thread.state === "none") {
    return (
      <View
        accessibilityRole="text"
        accessibilityLabel={gt`Thread: none yet`}
        className="h-7 flex-row items-center gap-1 self-start rounded-full border px-3"
        style={{ borderColor: colors.line }}
      >
        <SymbolView name={THREAD_STATE_ICON.none} size={14} tintColor={colors.muted} />
        <Text style={{ color: colors.muted, fontSize: 13 }}>{gt`No thread`}</Text>
      </View>
    );
  }
  const tint =
    thread.state === "running" || thread.state === "done"
      ? colors.mint
      : thread.state === "waiting_on_you"
        ? colors.gold
        : colors.muted;
  const name = thread.name;
  const hover = {
    running: gt`Running: open ${{ name }}`,
    waiting_on_you: gt`Waiting on you: open ${{ name }}`,
    idle: gt`Idle: open ${{ name }}`,
    done: gt`Done: open ${{ name }}`,
    unknown: gt`State unknown: open ${{ name }}`,
  }[thread.state];
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={hover}
      className="min-h-[48px] justify-center self-start"
      onPress={() => props.onOpenThread(thread.threadId)}
    >
      <View
        className="h-7 max-w-full flex-row items-center gap-1 rounded-full px-3"
        style={{ backgroundColor: colors.panel }}
      >
        <SymbolView name={THREAD_STATE_ICON[thread.state]} size={14} tintColor={tint} />
        <Text numberOfLines={1} style={{ color: colors.ink, fontSize: 13, flexShrink: 1 }}>
          {name}
        </Text>
      </View>
    </Pressable>
  );
}

export function StartThreadButton(props: {
  readonly request: { readonly key: string; readonly environmentId: string; readonly id: string };
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { request } = props;
  const start = useAgendaAction(startThreadKey(request));
  if (start.phase === "done") return null;
  const pending = start.phase === "pending";
  return (
    <View className="flex-row flex-wrap items-center gap-x-2 px-4 py-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Start thread`}
        accessibilityState={{ busy: pending, disabled: pending }}
        accessibilityHint={gt`Start a thread for this request; your text is its first message`}
        disabled={pending}
        className="min-h-[48px] justify-center self-start"
        onPress={() => agendaStartThread(request)}
      >
        <View
          className="h-9 flex-row items-center gap-2 rounded-full px-4"
          style={{ backgroundColor: colors.zen }}
        >
          {pending ? <AppActivityIndicator /> : null}
          <Text style={{ color: colors.bg, fontSize: 14 }}>{gt`Start thread`}</Text>
        </View>
      </Pressable>
      {start.phase === "failed" ? (
        <>
          <Text style={{ color: colors.red, fontSize: 13 }}>{start.reason}</Text>
          <TextButton label={gt`Retry`} onPress={() => agendaRetryStartThread(request)} />
        </>
      ) : null}
    </View>
  );
}

export function EtaChip(props: {
  readonly eta: AgendaEtaDisplay;
  readonly now: number;
  readonly onPress: () => void;
}) {
  const colors = useZenColors();
  const words = useEtaWords();
  const locale = useFormattingLocale();
  const warn = props.eta.kind === "late" || props.eta.kind === "overdue";
  const text = etaText(props.eta, words, (iso) => formatClock(iso, props.now, locale));
  return (
    <Pressable
      accessibilityRole="button"
      className="min-h-[48px] justify-center"
      onPress={props.onPress}
      accessibilityHint={text}
    >
      <View
        className="h-7 flex-row items-center gap-1 rounded-full px-3"
        style={{ backgroundColor: colors.panel }}
      >
        <SymbolView
          name={warn ? "clock.badge.exclamationmark" : "clock"}
          size={14}
          tintColor={warn ? colors.gold : colors.muted}
        />
        <Text style={{ color: warn ? colors.gold : colors.ink, fontSize: 13 }}>{text}</Text>
      </View>
    </Pressable>
  );
}

/** Marks a row the agent promised on its own. */
export function PromisedTag() {
  const colors = useZenColors();
  const m = useMessages();
  return (
    <View
      accessible
      accessibilityLabel={m(AGENDA_PROMISED_LABEL)}
      className="flex-row items-center gap-1"
    >
      <SymbolView name="hand.raised" size={13} tintColor={colors.muted} />
      <Text style={{ color: colors.muted, fontSize: 12 }}>{m(AGENDA_PROMISED_LABEL)}</Text>
    </View>
  );
}

export function BlockedChip(props: {
  readonly kind: keyof typeof BLOCKED_ICON;
  readonly label: string;
  readonly onPress: () => void;
}) {
  const colors = useZenColors();
  return (
    <Pressable
      accessibilityRole="button"
      className="min-h-[48px] justify-center"
      onPress={props.onPress}
      accessibilityHint={props.label}
    >
      <View
        className="h-7 max-w-full flex-row items-center gap-1 rounded-full px-3"
        style={{ backgroundColor: colors.panel }}
      >
        <SymbolView name={BLOCKED_ICON[props.kind]} size={14} tintColor={colors.gold} />
        <Text numberOfLines={1} style={{ color: colors.ink, fontSize: 13, flexShrink: 1 }}>
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

export function AgendaRowView(
  props: {
    readonly row: AgendaRowViewV3;
    readonly eta: AgendaEtaDisplay | null;
    readonly blockedTarget: AgendaBlockedTarget;
    readonly project: string | null;
    readonly age: string;
    readonly now: number;
    readonly lit?: boolean;
  } & AgendaRowActions,
) {
  const { row } = props;
  const colors = useZenColors();
  const gt = useGT();
  const hover = row.subject;
  const chips = agendaRowChips(row, props.eta, props.blockedTarget);
  return (
    <View style={{ backgroundColor: props.lit ? colors.selected : undefined }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={row.subject}
        className="min-h-[48px] flex-row items-start gap-3 px-4 pt-2"
        onPress={props.onOpen}
        accessibilityHint={hover}
      >
        <View className="pt-0.5">
          <SymbolView
            name={chips.kindIcon}
            size={16}
            tintColor={row.available ? colors.zen : colors.muted}
          />
        </View>
        <View className="flex-1 pb-1">
          <Text numberOfLines={2} style={{ color: colors.ink }}>
            {row.subject}
          </Text>
          <View className="flex-row items-center gap-2">
            {props.project ? (
              <Text numberOfLines={1} style={{ color: colors.zen, fontSize: 12, flexShrink: 1 }}>
                {props.project}
              </Text>
            ) : null}
            {row.kind !== "request" && row.title ? (
              <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 12, flexShrink: 1 }}>
                {row.title}
              </Text>
            ) : null}
            {!row.available ? (
              <Text style={{ color: colors.gold, fontSize: 12 }}>{gt`Unavailable`}</Text>
            ) : null}
            <Text style={{ color: colors.muted, fontSize: 12 }}>{props.age}</Text>
          </View>
          {row.promised ? <PromisedTag /> : null}
        </View>
      </Pressable>
      {row.kind === "request" ? (
        <View className="flex-row flex-wrap items-center gap-x-2 pl-11 pr-4">
          {chips.eta ? (
            <EtaChip eta={chips.eta.display} now={props.now} onPress={props.onEta} />
          ) : null}
          {chips.blocked ? (
            <BlockedChip
              kind={chips.blocked.kind}
              label={chips.blocked.label}
              onPress={() => props.onBlocked(chips.blocked!.target)}
            />
          ) : null}
          {row.thread.state === "none" ? null : (
            <ThreadChip thread={row.thread} request={row} onOpenThread={props.onOpenThread} />
          )}
        </View>
      ) : null}
    </View>
  );
}
