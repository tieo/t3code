import {
  agendaAnsweredEntryView,
  loadingAgendaAnswered,
  settleAgendaAnswered,
} from "@t3tools/client-runtime/state/agenda-answered";
import { LegendList } from "@legendapp/list/react-native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useHardwareBack } from "../../lib/backHandler";
import { useNowMinuteMs } from "../../lib/clock";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useZenColors } from "../zen-overview/ZenStyle";
import { useCompactAge } from "./useCompactAge";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** The decisions already answered, newest first; an entry opens its thread. */
export function AgendaAnswered(props: {
  readonly environmentId: EnvironmentId;
  readonly back: () => void;
  readonly openThread: (threadId: string) => void;
}) {
  const { environmentId, back, openThread } = props;
  const gt = useGT();
  const colors = useZenColors();
  const insets = useSafeAreaInsets();
  const compactAge = useCompactAge();
  const read = useAtomCommand(serverEnvironment.agendaAnswered);
  const [{ list, phase }, setView] = useState(loadingAgendaAnswered);
  useHardwareBack(true, () => {
    back();
    return true;
  });

  const loadMore = () => {
    setView({ list, phase: "loading" });
    void read({ environmentId, input: list.next ? { before: list.next } : {} }).then((result) =>
      setView(settleAgendaAnswered(list, result)),
    );
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the first page from the server for this environment; the request is the outside system
  useEffect(() => {
    let current = true;
    void read({ environmentId, input: {} }).then((result) => {
      if (current) setView(settleAgendaAnswered(loadingAgendaAnswered.list, result));
    });
    return () => {
      current = false;
    };
  }, [read, environmentId]);

  const now = useNowMinuteMs();
  return (
    <View className="absolute inset-0" style={{ backgroundColor: colors.bg }}>
      <AppBar title={gt`Answered`} onBack={back} />
      {phase === "loading" ? <ActivityIndicator accessibilityLabel={gt`Loading`} /> : null}
      {phase === "failed" ? (
        <Pressable
          accessibilityRole="button"
          className="mx-4 mt-2 mb-1 flex-row items-center gap-2 rounded-xl border px-3 py-2.5"
          style={{ backgroundColor: colors.panel, borderColor: colors.line }}
          onPress={() => loadMore()}
        >
          <SymbolView name="exclamationmark.triangle" size={16} tintColor={colors.gold} />
          <Text className="flex-1" style={{ color: colors.ink, fontSize: 13 }}>
            {gt`The answered decisions could not be read. Retry`}
          </Text>
          <SymbolView name="arrow.clockwise" size={14} tintColor={colors.muted} />
        </Pressable>
      ) : null}
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={list.items}
        keyExtractor={(item) => item.id}
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        ListEmptyComponent={
          phase === "idle" ? (
            <Text className="px-4 py-3" style={{ color: colors.muted }}>
              {gt`No answered decisions`}
            </Text>
          ) : null
        }
        ListFooterComponent={
          list.next ? (
            <Pressable
              accessibilityRole="button"
              disabled={phase === "loading"}
              className="min-h-[48px] items-center justify-center"
              onPress={() => loadMore()}
            >
              <Text style={{ color: colors.zen }}>{gt`Show more`}</Text>
            </Pressable>
          ) : null
        }
        renderItem={({ item }) => {
          const view = agendaAnsweredEntryView(item);
          return (
            <Pressable
              accessibilityRole="button"
              className="gap-1 px-4 py-2"
              onPress={() => openThread(view.threadId)}
            >
              <View className="flex-row items-baseline gap-2">
                <Text className="flex-1" numberOfLines={1} style={{ color: colors.ink }}>
                  {view.title ?? gt`Untitled`}
                </Text>
                <Text style={{ fontSize: 13, color: colors.muted }}>
                  {compactAge((now - Date.parse(view.answeredAt)) / 60000)}
                </Text>
              </View>
              {view.questions.map((question) => (
                <View key={question.id} className="flex-row gap-2">
                  {view.questions.length > 1 ? (
                    <Text style={{ color: colors.muted }}>{question.number}</Text>
                  ) : null}
                  <Text className="flex-1" numberOfLines={1} style={{ color: colors.muted }}>
                    {question.subject}
                  </Text>
                  <Text className="max-w-[50%]" numberOfLines={1} style={{ color: colors.ink }}>
                    {question.picked ?? (question.answered ? gt`Answered` : gt`Open`)}
                  </Text>
                </View>
              ))}
            </Pressable>
          );
        }}
      />
    </View>
  );
}
