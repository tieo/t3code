import { agendaStageOrder } from "@t3tools/client-runtime/state/agenda-stage-v3";
import {
  agendaFirstOpenQuestion,
  agendaStageOf,
  type AgendaDecideView,
  type AgendaStageView,
} from "@t3tools/client-runtime/state/agenda-v3";
import type { AgendaRow } from "@t3tools/client-runtime/state/agenda";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useHardwareBack } from "../../lib/backHandler";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { useAgendaAction } from "./agendaActions";
import { useOpenAgendaThread } from "./AgendaNavigation";
import { PromisedTag } from "./AgendaRowView";
import { agendaKeyProps } from "./agendaKeys";
import { agendaRetryMock, mockRetryKey } from "./agendaRequestActions";
import { AgendaThreadChat } from "./AgendaThreadChat";
import { AgendaDock } from "./AgendaDock";
import { AgendaMockStage } from "./AgendaMockViewer";
import { TextButton } from "./AgendaOrb";
import { AgendaSwipeNav, type AgendaSwipe } from "./AgendaSwipeNav";
import { ThreadLine, type ThreadLineProps } from "./AgendaThreadLine";
import { useAgendaAnswerDock } from "./useAgendaAnswerDock";
import { useAgendaSource } from "./useAgendaSource";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

/** A decision: its questions in order, the first open one on the stage. */
export function AgendaDecisionView(props: {
  readonly row: AgendaDecideView;
  readonly raw: AgendaRow;
  readonly thread: ThreadLineProps;
  readonly swipe: AgendaSwipe;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const [chosen, setChosen] = useState<string | null>(null);
  const focus =
    props.row.questions.find((question) => question.id === chosen) ??
    agendaFirstOpenQuestion(props.row);
  const stage = agendaStageOf(props.row, focus);
  return (
    <View className="flex-1">
      {props.row.questions.length > 1 ? (
        <ScrollView
          horizontal
          className="max-h-14 grow-0"
          contentContainerClassName="gap-2 px-4 py-2"
          showsHorizontalScrollIndicator={false}
          accessibilityLabel={gt`Questions`}
        >
          {props.row.questions.map((question) => {
            const selected = question.id === focus.id;
            const done = question.state !== "open";
            return (
              <Pressable
                key={question.id}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={gt`Question ${{ number: question.number }}`}
                className="h-10 min-w-10 flex-row items-center justify-center gap-1 rounded-full px-3"
                style={{ backgroundColor: selected ? colors.panel : "transparent" }}
                onPress={() => setChosen(question.id)}
              >
                <Text style={{ color: selected ? colors.ink : colors.muted }}>
                  {question.number}
                </Text>
                {done ? <SymbolView name="checkmark" size={14} tintColor={colors.muted} /> : null}
                {question.partial ? (
                  <SymbolView name="quote.opening" size={14} tintColor={colors.muted} />
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
      <AgendaQuestionStage
        key={stage.flowKey}
        row={stage}
        raw={props.raw}
        thread={props.thread}
        swipe={props.swipe}
      />
    </View>
  );
}

/** What the user already said to a question that stays open; it opens that message, in its own thread. */
function PartialAnswer(props: { readonly row: AgendaStageView }) {
  const gt = useGT();
  const colors = useZenColors();
  const openThread = useOpenAgendaThread();
  const { row } = props;
  const { answer } = row;
  if (!row.partial || !answer) return null;
  const picked = row.options.find((option) => option.id === answer.optionId)?.label ?? null;
  const label = answer.elsewhere ? gt`Partly answered in another thread` : gt`Partly answered`;
  const quote = answer.quote;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={quote === null}
      className="min-h-[48px] flex-row items-center gap-2"
      onPress={() =>
        quote && openThread(EnvironmentId.make(row.environmentId), quote.threadId, quote.messageId)
      }
    >
      <SymbolView name="quote.opening" size={16} tintColor={colors.zen} />
      <View className="flex-1">
        <Text style={{ color: colors.ink, fontSize: 14 }}>{label}</Text>
        {picked ? <Text style={{ color: colors.muted, fontSize: 13 }}>{picked}</Text> : null}
      </View>
    </Pressable>
  );
}

/**
 * One question: the question, then either B's stage with every option's mock over Dock A, or,
 * where no option has a mock, the context and the option rows in Dock A.
 */
function AgendaQuestionStage(props: {
  readonly row: AgendaStageView;
  readonly raw: AgendaRow;
  readonly thread: ThreadLineProps;
  readonly swipe: AgendaSwipe;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { row, raw } = props;
  const ordered = agendaStageOrder(row.options);
  const hasMocks = ordered.some((option) => option.mock.state !== "none");
  const [shown, setShown] = useState<string | null>(null);
  const [fullScreen, setFullScreen] = useState(false);
  const [chatFront, setChatFront] = useState(false);
  // Back leaves the chat view before it leaves the item; a full screen mock closes itself first.
  useHardwareBack(chatFront, () => {
    setChatFront(false);
    return true;
  });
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
  const retry = useAgendaAction(mockRetryKey(row, row.questionId, option?.id ?? ""));
  const source = useAgendaSource(raw, { initialOpen: !raw.context && !hasMocks });
  const dockNode = <AgendaDock {...dock} />;
  // Esc: the chat gives the stage back, then an unfocused pick is dropped.
  const escape = agendaKeyProps(["Escape"], () => {
    if (chatFront) setChatFront(false);
    else if (flow.pick !== null) dock.onPick(flow.pick);
  });
  const heading = (
    <AgendaSwipeNav swipe={props.swipe}>
      <View className="gap-1 px-4 pb-2 pt-1">
        <View className="flex-row items-start gap-2">
          <Text
            numberOfLines={hasMocks ? 3 : undefined}
            className="flex-1 font-t3-medium"
            style={{ color: colors.ink, fontSize: 18 }}
          >
            {row.subject}
          </Text>
          {hasMocks ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={chatFront ? gt`Show the mocks` : gt`Show the chat`}
              accessibilityHint={
                chatFront
                  ? gt`Brings the mocks back over the chat`
                  : gt`Shrinks the mocks to one row and brings the chat forward`
              }
              accessibilityState={{ expanded: !chatFront }}
              className="h-12 w-12 items-center justify-center"
              onPress={() => setChatFront(!chatFront)}
            >
              <SymbolView
                name="bubble.left"
                size={20}
                tintColor={chatFront ? colors.zen : colors.muted}
              />
            </Pressable>
          ) : null}
        </View>
        <ThreadLine {...props.thread} />
        {row.promised ? <PromisedTag /> : null}
        <PartialAnswer row={row} />
      </View>
    </AgendaSwipeNav>
  );
  if (hasMocks) {
    if (chatFront) {
      return (
        <View className="flex-1" {...escape}>
          {heading}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Show the mocks`}
            className="min-h-[56px] flex-row items-center gap-3 px-4"
            style={{ backgroundColor: colors.panel }}
            onPress={() => setChatFront(false)}
          >
            <SymbolView name="photo" size={22} tintColor={colors.zen} />
            <View className="flex-1">
              <Text numberOfLines={1} style={{ color: colors.ink }}>
                {option?.label ?? row.subject}
              </Text>
              <Text style={{ color: colors.muted, fontSize: 12 }}>
                {gt`${{ count: ordered.length }} mocks`}
              </Text>
            </View>
            <SymbolView name="chevron.down" size={18} tintColor={colors.muted} />
          </Pressable>
          {row.threadId ? (
            <AgendaThreadChat environmentId={row.environmentId} threadId={row.threadId} />
          ) : (
            <View className="flex-1" />
          )}
          {dockNode}
        </View>
      );
    }
    return (
      <View className="flex-1" {...escape}>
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
          retry={retry}
          onRetry={() => option && agendaRetryMock(row, row.questionId, option.id)}
          onFullScreen={setFullScreen}
        />
      </View>
    );
  }
  return (
    <View className="flex-1" {...escape}>
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ flexGrow: 1 }}
        keyboardShouldPersistTaps="handled"
      >
        {heading}
        <AgendaSwipeNav swipe={props.swipe} horizontalOnly>
          <View className="flex-1">
            {raw.context ? (
              <Text className="px-4 pb-2" style={{ color: colors.ink }}>
                {raw.context}
              </Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: source.text !== undefined }}
              className="mx-4 mt-1 flex-row items-center gap-2 rounded-xl border px-3 py-2.5"
              style={{ backgroundColor: colors.panel, borderColor: colors.line }}
              onPress={source.toggle}
            >
              <SymbolView name="doc.text" size={16} tintColor={colors.zen} />
              <Text
                numberOfLines={1}
                className="flex-1"
                style={{ color: colors.ink, fontSize: 13 }}
              >
                {gt`Full message from ${{ thread: row.title ?? gt`the thread` }}`}
              </Text>
              <SymbolView
                name={source.text !== undefined ? "chevron.up" : "chevron.down"}
                size={14}
                tintColor={colors.muted}
              />
            </Pressable>
            {source.text !== undefined ? (
              <View className="px-4 pb-3 pt-2">
                <Text selectable style={{ color: source.text ? colors.ink : colors.muted }}>
                  {source.text === null ? gt`Source unavailable` : source.text || gt`Loading…`}
                </Text>
                {source.text === null ? (
                  <TextButton label={gt`Retry`} onPress={source.retry} />
                ) : null}
              </View>
            ) : null}
          </View>
        </AgendaSwipeNav>
      </ScrollView>
      {dockNode}
    </View>
  );
}
