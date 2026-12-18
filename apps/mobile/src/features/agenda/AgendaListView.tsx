import type { AgendaBlockedTarget } from "@t3tools/client-runtime/state/agenda-stage-v3";
import type {
  AgendaScopeV3,
  AgendaSectionIdV3,
  AgendaSectionV3,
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
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaFlatItems } from "./agendaFlatItems";
import { KIND_ICON } from "./agendaModel";
import { AgendaRowView, AnswerUndoRow, type AgendaRowActions } from "./AgendaRowView";

function SectionHead(props: { readonly section: AgendaSectionV3 }) {
  const gt = useGT();
  const colors = useZenColors();
  const { section } = props;
  const label = {
    needs: gt`Needs you`,
    works: gt`In the works`,
    blocked: gt`Blocked`,
    answers: gt`Answers`,
  }[section.id];
  return (
    <View
      accessibilityRole="header"
      className="min-h-[40px] flex-row items-center gap-3 px-4 py-2"
      style={{ backgroundColor: colors.panel }}
    >
      <Text className="flex-1" style={{ color: colors.muted, fontSize: 13 }}>
        {label}
      </Text>
      {section.id === "needs" ? (
        <>
          <Count icon={KIND_ICON.decide} count={section.counts.decide} />
          <Count icon={KIND_ICON.act} count={section.counts.act} />
        </>
      ) : null}
      <Text style={{ color: colors.muted, fontSize: 13 }}>{section.total}</Text>
    </View>
  );
}
function Count(props: {
  readonly icon: Parameters<typeof SymbolView>[0]["name"];
  readonly count: number;
}) {
  const colors = useZenColors();
  if (props.count === 0) return null;
  return (
    <View className="flex-row items-center gap-1">
      <SymbolView name={props.icon} size={14} tintColor={colors.muted} />
      <Text style={{ color: colors.muted, fontSize: 13 }}>{props.count}</Text>
    </View>
  );
}

export type AgendaListViewProps = {
  readonly sections: readonly AgendaSectionV3[];
  readonly scope: AgendaScopeV3;
  readonly now: number;
  readonly litKey: string | null;
  readonly footerSpace: number;
  readonly emptyLabel: string;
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
      extraData={[props.litKey, dismiss.state]}
      keyExtractor={(item) => item.key}
      estimatedItemSize={72}
      getItemType={(item) => item.type}
      contentContainerStyle={{ paddingBottom: props.footerSpace }}
      ListEmptyComponent={
        <View accessibilityRole="text" className="items-center gap-2 px-8 py-16">
          <SymbolView name="checkmark.circle" size={32} tintColor={colors.muted} />
          <Text style={{ color: colors.muted }}>{props.emptyLabel}</Text>
        </View>
      }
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
            lit={row.key === props.litKey}
            eta={props.eta(row.key)}
            blockedTarget={props.blockedTarget(row.key)}
            project={props.scope === "all" ? props.projectName(row) : null}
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
