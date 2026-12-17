import type {
  AgendaEtaDisplay,
  AgendaBlockedTarget,
} from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { AgendaRowViewV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useZenColors } from "../zen-overview/ZenStyle";
import {
  BLOCKED_ICON,
  THREAD_STATE_ICON,
  agendaRowChips,
  etaText,
  formatClock,
} from "./agendaModel";
import { showTooltip } from "./agendaPresentation";

export type AgendaRowActions = {
  readonly onOpen: () => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onBlocked: (target: AgendaBlockedTarget) => void;
  readonly onEta: () => void;
  readonly onStartThread: () => void;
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
  readonly onOpenThread: (threadId: string) => void;
  readonly onStartThread: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { thread } = props;
  if (thread.state === "none") {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Start thread`}
        className="min-h-[48px] justify-center self-start"
        onPress={props.onStartThread}
        onLongPress={() =>
          showTooltip(gt`Start a thread for this request; your text is its first message`)
        }
      >
        <View
          className="h-7 flex-row items-center gap-1 rounded-full border px-3"
          style={{ borderColor: colors.line }}
        >
          <SymbolView name={THREAD_STATE_ICON.none} size={14} tintColor={colors.muted} />
          <Text style={{ color: colors.muted, fontSize: 13 }}>{gt`Start thread`}</Text>
        </View>
      </Pressable>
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
      onLongPress={() => showTooltip(hover)}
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
      onLongPress={() => showTooltip(text)}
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
      onLongPress={() => showTooltip(props.label)}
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
        onLongPress={() => showTooltip(hover)}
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
          <ThreadChip
            thread={row.thread}
            onOpenThread={props.onOpenThread}
            onStartThread={props.onStartThread}
          />
        </View>
      ) : null}
    </View>
  );
}
