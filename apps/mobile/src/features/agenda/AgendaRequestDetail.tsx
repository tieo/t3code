import type { AgendaBlockedTarget } from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { AgendaEtaDisplay } from "@t3tools/client-runtime/state/agenda-stage-v3";
import {
  AGENDA_LINE_LABEL,
  AGENDA_LINE_TONE,
  type AgendaLineTone,
  type AgendaRequestView,
} from "@t3tools/client-runtime/state/agenda-v3";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { BlockedChip, EtaChip, PromisedTag, StartThreadButton, ThreadChip } from "./AgendaRowView";
import { ThreadLine, type ThreadLineProps } from "./AgendaThreadLine";
import { TextButton } from "./AgendaOrb";
import { AgendaSwipeNav, type AgendaSwipe } from "./AgendaSwipeNav";
import type { AgendaLineStatus } from "@t3tools/contracts/infoItems";

const LINE_ICON = {
  met: "checkmark.circle.fill",
  claimed: "checkmark.circle",
  open: "circle",
  rejected: "xmark.circle",
  waived: "slash.circle",
  failing: "exclamationmark.triangle",
  unverified: "circle.dashed",
  deferred: "calendar.badge.clock",
} as const satisfies Record<AgendaLineStatus, string>;

const lineColor = (colors: ReturnType<typeof useZenColors>, tone: AgendaLineTone) =>
  tone === "success"
    ? colors.mint
    : tone === "info"
      ? colors.zen
      : tone === "error"
        ? colors.red
        : colors.muted;

/**
 * An opened request: the request in his words, the thread doing the work with its state and the
 * thread chip in the header row, ETA, what it is blocked on, its lines, every ask, and Start thread at the end.
 */
export function AgendaRequestDetail(props: {
  readonly row: AgendaRequestView;
  readonly eta: AgendaEtaDisplay | null;
  readonly blockedTarget: AgendaBlockedTarget;
  readonly now: number;
  readonly thread: ThreadLineProps;
  readonly asks: ReadonlyArray<{
    readonly at: string;
    readonly label: string;
    readonly open: () => void;
  }>;
  readonly onEta: () => void;
  readonly onBlocked: (target: AgendaBlockedTarget) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly swipe: AgendaSwipe;
  readonly onOpenSource: (threadId: string, messageId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const colors = useZenColors();
  const { row } = props;
  const [open, setOpen] = useState(true);
  const sameName = (a: string | null | undefined, b: string | null | undefined) =>
    Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
  const chipName = row.thread.state !== "none" ? row.thread.name : null;
  const showThreadLine = !sameName(props.thread.threadTitle, chipName);
  const showOwner =
    Boolean(row.owner) &&
    !sameName(row.owner, props.thread.threadTitle) &&
    !sameName(row.owner, chipName);
  const metCount = row.lines.filter(
    (line) => line.status === "met" || line.status === "claimed",
  ).length;
  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ flexGrow: 1, paddingBottom: 16 }}
      keyboardShouldPersistTaps="handled"
    >
      <AgendaSwipeNav swipe={props.swipe}>
        <View className="gap-2 px-4 pb-2 pt-1">
          <Text className="font-t3-medium" style={{ color: colors.ink, fontSize: 18 }}>
            {row.subject}
          </Text>
          {showThreadLine ? <ThreadLine {...props.thread} /> : null}
          {row.promised ? <PromisedTag /> : null}
          <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
            <ThreadChip thread={row.thread} request={row} onOpenThread={props.onOpenThread} />
            {props.eta ? <EtaChip eta={props.eta} now={props.now} onPress={props.onEta} /> : null}
            {row.blockedOn ? (
              <BlockedChip
                kind={row.blockedOn.kind}
                label={row.blockedOn.label}
                onPress={() => props.onBlocked(props.blockedTarget)}
              />
            ) : null}
            {!showThreadLine && props.thread.age ? (
              <Text style={{ color: colors.muted, fontSize: 12 }}>{props.thread.age}</Text>
            ) : null}
          </View>
          {showOwner ? (
            <Text style={{ color: colors.muted, fontSize: 13 }}>{row.owner}</Text>
          ) : null}
          {row.reopened > 0 ? (
            <View className="flex-row items-center gap-1">
              <SymbolView name="arrow.uturn.backward" size={14} tintColor={colors.gold} />
              <Text style={{ color: colors.gold, fontSize: 13 }}>{row.reopened}</Text>
            </View>
          ) : null}
          {row.stall?.kind === "waiting" && row.stall.waitingFor ? (
            <Text style={{ color: colors.muted }}>{row.stall.waitingFor}</Text>
          ) : null}
        </View>
      </AgendaSwipeNav>
      <AgendaSwipeNav swipe={props.swipe} horizontalOnly>
        <View className="flex-1">
          {row.lines.length > 0 ? (
            <View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                className="min-h-[48px] flex-row items-center gap-2 px-4"
                onPress={() => setOpen(!open)}
              >
                {row.lines.map((line) => (
                  <View
                    key={line.id}
                    className="h-1.5 flex-1 rounded-full"
                    style={{
                      backgroundColor:
                        line.status === "open"
                          ? colors.line
                          : lineColor(colors, AGENDA_LINE_TONE[line.status]),
                      opacity: line.status === "unverified" ? 0.45 : 1,
                    }}
                  />
                ))}
                <Text style={{ color: colors.muted, fontSize: 12 }}>
                  {`${metCount} / ${row.lines.length}`}
                </Text>
                <SymbolView
                  name={open ? "chevron.up" : "chevron.down"}
                  size={14}
                  tintColor={colors.muted}
                />
              </Pressable>
              {open
                ? row.lines.map((line) => (
                    <Pressable
                      key={line.id}
                      accessibilityRole="button"
                      disabled={line.source === null}
                      className="min-h-[48px] flex-row items-center gap-3 px-4 py-2"
                      onPress={() =>
                        line.source &&
                        props.onOpenSource(line.source.threadId, line.source.messageId)
                      }
                    >
                      <SymbolView
                        name={LINE_ICON[line.status]}
                        size={18}
                        accessibilityLabel={m(AGENDA_LINE_LABEL[line.status])}
                        tintColor={lineColor(colors, AGENDA_LINE_TONE[line.status])}
                      />
                      <Text className="flex-1" style={{ color: colors.ink }}>
                        {line.quote}
                      </Text>
                    </Pressable>
                  ))
                : null}
            </View>
          ) : null}
          {props.asks.length > 0 ? (
            <View className="pt-2">
              <Text className="px-4" style={{ color: colors.muted, fontSize: 13 }}>
                {gt`Asked`}
              </Text>
              <View className="px-2">
                {props.asks.map((ask) => (
                  <TextButton key={ask.at} label={ask.label} onPress={ask.open} />
                ))}
              </View>
            </View>
          ) : null}
          {row.thread.state === "none" ? <StartThreadButton request={row} /> : null}
        </View>
      </AgendaSwipeNav>
    </ScrollView>
  );
}
