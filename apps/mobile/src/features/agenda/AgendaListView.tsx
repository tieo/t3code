import { agendaRowSource } from "@t3tools/client-runtime/state/agenda";
import type { AgendaBlockedTarget } from "@t3tools/client-runtime/state/agenda-stage-v3";
import {
  agendaSectionLabelsV3,
  type AgendaScopeV3,
  type AgendaSectionIdV3,
  type AgendaSectionV3,
} from "@t3tools/client-runtime/state/agenda-v3";
import type { AgendaEtaDisplay } from "@t3tools/client-runtime/state/agenda-stage-v3";
import {
  answerDismissTarget,
  answerRowDismiss,
  answerUndoSlot,
  type AnswerDismissEvent,
  type AnswerDismissState,
} from "@t3tools/client-runtime/state/agenda-answer-dismiss";
import { LegendList } from "@legendapp/list/react-native";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaFlatItems } from "./agendaFlatItems";
import { AgendaRowView, AnswerUndoRow, type AgendaRowActions } from "./AgendaRowView";

function SectionHead(props: { readonly section: AgendaSectionV3 }) {
  const m = useMessages();
  const colors = useZenColors();
  const { section } = props;
  const label = m(agendaSectionLabelsV3[section.id]);
  return (
    <View
      accessibilityRole="header"
      className="min-h-[40px] flex-row items-center gap-3 px-4 py-2"
      style={{ backgroundColor: colors.panel }}
    >
      <Text className="flex-1" style={{ color: colors.muted, fontSize: 13 }}>
        {label}
      </Text>
      <Text style={{ color: colors.muted, fontSize: 13 }}>{section.total}</Text>
    </View>
  );
}
export type AgendaListViewProps = {
  readonly sections: readonly AgendaSectionV3[];
  readonly scope: AgendaScopeV3;
  readonly now: number;
  readonly footerSpace: number;
  readonly emptyLabel: string;
  readonly known?: boolean;
  readonly loading?: boolean;
  readonly projectName: (row: { environmentId: string; projectId: string | null }) => string | null;
  readonly eta: (key: string) => AgendaEtaDisplay | null;
  readonly blockedTarget: (key: string) => AgendaBlockedTarget;
  readonly age: (at: string) => string;
  readonly onLoadMore: (section: AgendaSectionIdV3, count: number) => void;
  readonly dismiss: {
    readonly state: AnswerDismissState;
    readonly dispatch: (event: AnswerDismissEvent) => void;
  };
} & Omit<AgendaRowActions, "onOpen" | "onOpenThread" | "onBlocked" | "onEta"> & {
    readonly onOpenRow: (key: string) => void;
    readonly onOpenThread: (key: string, threadId: string) => void;
    readonly onBlocked: (key: string, target: AgendaBlockedTarget) => void;
    readonly onEta: (key: string) => void;
  };

/** The four sections as one scrolling list; a 300 row section pages through "n more". */
export function AgendaListView(props: AgendaListViewProps) {
  const gt = useGT();
  const colors = useZenColors();
  const { dismiss } = props;
  const answers = props.sections.find((section) => section.id === "answers")?.rows ?? [];
  const slot = answerUndoSlot(
    dismiss.state,
    answers.map((row) => row.key),
  );
  const items = agendaFlatItems(props.sections, slot);
  const focusKey = dismiss.state.phase === "idle" ? dismiss.state.focus : null;
  const settle = () => dismiss.dispatch({ type: "settle" });
  return (
    <LegendList
      renderScrollComponent={NativeScrollView}
      key={props.scope}
      data={items}
      extraData={dismiss.state}
      keyExtractor={(item) => item.key}
      estimatedItemSize={72}
      getItemType={(item) => item.type}
      contentContainerStyle={{ paddingBottom: props.footerSpace }}
      ListEmptyComponent={
        props.loading ? (
          <PlaceholderRows count={4} />
        ) : props.known !== false ? (
          <View accessibilityRole="text" className="items-center gap-2 px-8 py-16">
            <SymbolView name="checkmark.circle" size={32} tintColor={colors.muted} />
            <Text style={{ color: colors.muted }}>{props.emptyLabel}</Text>
          </View>
        ) : null
      }
      ListFooterComponent={props.loading && items.length > 0 ? <PlaceholderRows count={2} /> : null}
      renderItem={({ item }) => {
        if (item.type === "head") return <SectionHead section={item.section} />;
        if (item.type === "more") {
          return (
            <Pressable
              accessibilityRole="button"
              className="min-h-[48px] items-center justify-center"
              onPress={() => props.onLoadMore(item.section, item.loaded + 50)}
            >
              <Text style={{ color: colors.zen }}>{gt`${{ count: item.more }} more`}</Text>
            </Pressable>
          );
        }
        if (item.type === "undo") {
          if (!slot) return null;
          const { state } = slot;
          return (
            <AnswerUndoRow
              pending={state.phase === "undoing" || state.phase === "dismissing"}
              error={state.phase === "failed" ? state.error : null}
              onUndo={() => dismiss.dispatch({ type: state.phase === "failed" ? "retry" : "undo" })}
            />
          );
        }
        const { row } = item;
        const dismissible = item.section === "answers" && row.kind === "answer";
        const own = dismissible ? answerRowDismiss(dismiss.state, row.key) : null;
        return (
          <AgendaRowView
            row={row}
            eta={props.eta(row.key)}
            blockedTarget={props.blockedTarget(row.key)}
            source={
              props.scope === "all" ? agendaRowSource(row.host, props.projectName(row)) : null
            }
            age={props.age(row.at)}
            now={props.now}
            onOpen={() => props.onOpenRow(row.key)}
            onOpenThread={(threadId) => props.onOpenThread(row.key, threadId)}
            onBlocked={(target) => props.onBlocked(row.key, target)}
            onEta={() => props.onEta(row.key)}
            focus={row.key === focusKey}
            onFocused={settle}
            dismiss={
              dismissible
                ? {
                    pending: own?.pending ?? false,
                    error: own?.error ?? null,
                    onDismiss: () => {
                      const target = answerDismissTarget(answers, row.key);
                      if (target) dismiss.dispatch({ type: "dismiss", target });
                    },
                  }
                : undefined
            }
          />
        );
      }}
    />
  );
}

const PLACEHOLDER_TITLE = ["72%", "55%", "64%"] as const;
const PLACEHOLDER_SUB = ["28%", "22%", "34%"] as const;

/** Still placeholder rows (no shimmer) holding space for hosts that have not answered yet. */
function PlaceholderRows({ count }: { count: number }) {
  const colors = useZenColors();
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" pointerEvents="none">
      {Array.from({ length: count }, (_, i) => (
        <View
          key={i}
          className="min-h-[48px] justify-center gap-1.5 border-b px-4 py-2"
          style={{ borderColor: colors.line }}
        >
          <View
            className="h-2.5 rounded"
            style={{
              width: PLACEHOLDER_TITLE[i % PLACEHOLDER_TITLE.length],
              backgroundColor: colors.panel,
            }}
          />
          <View
            className="h-2 rounded"
            style={{
              width: PLACEHOLDER_SUB[i % PLACEHOLDER_SUB.length],
              backgroundColor: colors.panel,
            }}
          />
        </View>
      ))}
    </View>
  );
}
