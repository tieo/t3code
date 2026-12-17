import { agendaStageOrder } from "@t3tools/client-runtime/state/agenda-stage-v3";
import type { AgendaDecideView } from "@t3tools/client-runtime/state/agenda-v3";
import type { AgendaRow } from "@t3tools/client-runtime/state/agenda";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { AgendaDock } from "./AgendaDock";
import { AgendaMockStage } from "./AgendaMockViewer";
import { TextButton } from "./AgendaOrb";
import { ThreadLine, type ThreadLineProps } from "./AgendaThreadLine";
import { useAgendaAnswerDock } from "./useAgendaAnswerDock";
import { useAgendaSource } from "./useAgendaSource";

/**
 * A decision: the question, then either B's stage with every option's mock over Dock A, or,
 * where no option has a mock, the context and the option rows in Dock A.
 */
export function AgendaDecisionView(props: {
  readonly row: AgendaDecideView;
  readonly raw: AgendaRow;
  readonly thread: ThreadLineProps;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { row, raw } = props;
  const ordered = agendaStageOrder(row.options);
  const hasMocks = ordered.some((option) => option.mock.state !== "none");
  const [shown, setShown] = useState<string | null>(null);
  const [fullScreen, setFullScreen] = useState(false);
  const [, setRetries] = useState(0);
  const shownId = shown ?? ordered[0]?.id ?? null;
  const shownIndex = Math.max(
    0,
    ordered.findIndex((option) => option.id === shownId),
  );
  const option = ordered[shownIndex] ?? null;
  const { dock, flow } = useAgendaAnswerDock({
    row,
    layout: hasMocks ? "switch" : "rows",
    shownOption: shownId,
    onShow: setShown,
  });
  const source = useAgendaSource(raw);
  const dockNode = <AgendaDock {...dock} />;
  const heading = (
    <View className="gap-1 px-4 pb-2 pt-1">
      <Text
        numberOfLines={hasMocks ? 3 : undefined}
        className="font-t3-medium"
        style={{ color: colors.ink, fontSize: 18 }}
      >
        {row.subject}
      </Text>
      <ThreadLine {...props.thread} />
    </View>
  );
  if (hasMocks) {
    return (
      <View className="flex-1">
        {fullScreen ? null : heading}
        <AgendaMockStage
          option={option}
          index={shownIndex}
          count={ordered.length}
          picked={option !== null && flow.pick === option.id}
          environmentId={EnvironmentId.make(row.environmentId)}
          threadId={row.threadId ? ThreadId.make(row.threadId) : null}
          fullScreen={fullScreen}
          dock={dockNode}
          onPick={() => option && dock.onPick(option.id)}
          onSwitch={(direction) => {
            const next = ordered[shownIndex + direction];
            if (next) setShown(next.id);
          }}
          onRetry={() => setRetries((count) => count + 1)}
          onFullScreen={setFullScreen}
        />
      </View>
    );
  }
  return (
    <View className="flex-1">
      <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">
        {heading}
        {raw.context ? (
          <Text className="px-4 pb-2" style={{ color: colors.ink }}>
            {raw.context}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: source.text !== undefined }}
          className="min-h-[48px] justify-center px-4"
          onPress={source.toggle}
        >
          <Text style={{ color: colors.zen }}>
            {gt`Full message from ${{ thread: row.title ?? gt`the thread` }}`}
          </Text>
        </Pressable>
        {source.text !== undefined ? (
          <View className="px-4 pb-3">
            <Text style={{ color: source.text ? colors.ink : colors.muted }}>
              {source.text === null ? gt`Source unavailable` : source.text || gt`Loading…`}
            </Text>
            {source.text === null ? <TextButton label={gt`Retry`} onPress={source.toggle} /> : null}
          </View>
        ) : null}
      </ScrollView>
      {dockNode}
    </View>
  );
}
