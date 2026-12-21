import type { AgendaRow } from "@t3tools/client-runtime/state/agenda";
import type { AgendaActView, AgendaAnswerView } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, TextInput, View } from "react-native";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { useAgendaAnswerText } from "./useAgendaAnswerText";
import type { useActionDone } from "./useAnswerDismiss";
import { useAgendaSource } from "./useAgendaSource";
import { ThreadLine, type ThreadLineProps } from "./AgendaThreadLine";
import { TextButton } from "./AgendaOrb";
import { AgendaSwipeNav, type AgendaSwipe } from "./AgendaSwipeNav";

/**
 * An answer: his question in his words and, under it, a dock with Open thread, which opens the
 * thread that answered, and a follow-up field that goes to that session.
 */
export function AgendaAnswerDetail(props: {
  readonly row: AgendaAnswerView;
  readonly environmentId: string;
  /** The message that answers; its whole text is fetched when the row opens. */
  readonly answerQuote: { readonly threadId: string; readonly messageId: string } | null;
  readonly thread: ThreadLineProps;
  readonly swipe: AgendaSwipe;
  readonly onOpenThread: () => void;
  readonly onFollowUp: (text: string) => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const [text, setText] = useState("");
  const answer = useAgendaAnswerText(props.environmentId, props.answerQuote);
  return (
    <View className="flex-1">
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ flexGrow: 1 }}
        keyboardShouldPersistTaps="handled"
      >
        <AgendaSwipeNav swipe={props.swipe}>
          <View className="gap-2 px-4 pb-2 pt-1">
            <Text className="font-t3-medium" style={{ color: colors.ink, fontSize: 18 }}>
              {props.row.subject}
            </Text>
            <ThreadLine {...props.thread} />
          </View>
        </AgendaSwipeNav>
        <AgendaSwipeNav swipe={props.swipe} horizontalOnly>
          <View className="flex-1 gap-2 px-4 pb-2">
            {props.answerQuote && answer.state.phase === "loading" ? (
              <AppActivityIndicator />
            ) : null}
            {answer.state.phase === "ready" ? (
              <>
                <Text selectable style={{ color: colors.ink }}>
                  {answer.state.text}
                </Text>
                {answer.state.truncated ? (
                  <Text style={{ color: colors.muted, fontSize: 12 }}>
                    {gt`The answer is longer; open the thread for all of it.`}
                  </Text>
                ) : null}
              </>
            ) : null}
            {answer.state.phase === "failed" ? (
              <View className="flex-row items-center gap-2">
                <Text className="flex-1" style={{ color: colors.red }}>
                  {answer.state.reason}
                </Text>
                <TextButton label={gt`Retry`} onPress={answer.retry} />
              </View>
            ) : null}
          </View>
        </AgendaSwipeNav>
      </ScrollView>
      <View
        className="flex-row items-center gap-2 border-t px-3 py-2"
        style={{ borderColor: colors.line }}
      >
        <TextButton label={gt`Open thread`} onPress={props.onOpenThread} />
        <FollowUpField
          value={text}
          onChange={setText}
          onSend={() => {
            props.onFollowUp(text);
            setText("");
          }}
        />
      </View>
    </View>
  );
}

function FollowUpField(props: {
  readonly value: string;
  readonly onChange: (text: string) => void;
  readonly onSend: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const canSend = props.value.trim() !== "";
  return (
    <View className="min-h-[48px] flex-1 flex-row items-center gap-1">
      <TextInput
        accessibilityLabel={gt`Follow-up`}
        placeholder={gt`Follow up`}
        placeholderTextColor={colors.muted}
        value={props.value}
        onChangeText={props.onChange}
        multiline
        className="flex-1 px-2 py-2"
        style={{ color: colors.ink, maxHeight: 112 }}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Send`}
        accessibilityState={{ disabled: !canSend }}
        disabled={!canSend}
        className="h-12 w-12 items-center justify-center rounded-full"
        style={{ backgroundColor: canSend ? colors.zen : colors.line }}
        onPress={props.onSend}
      >
        <SymbolView
          name="arrow.up"
          size={20}
          tintColor={canSend ? colors.primaryText : colors.muted}
        />
      </Pressable>
    </View>
  );
}

export function AgendaActDetail(props: {
  readonly row: AgendaActView;
  readonly done: ReturnType<typeof useActionDone>["control"];
  readonly raw: AgendaRow;
  readonly thread: ThreadLineProps;
  readonly swipe: AgendaSwipe;
  readonly host: string | null;
  readonly onOpenHost: (() => void) | null;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const source = useAgendaSource(props.raw, { initialOpen: !props.raw.context });
  return (
    <View className="flex-1">
      <ScrollView className="flex-1" contentContainerStyle={{ flexGrow: 1 }}>
        <AgendaSwipeNav swipe={props.swipe}>
          <View className="gap-2 px-4 pb-2 pt-1">
            <Text className="font-t3-medium" style={{ color: colors.ink, fontSize: 18 }}>
              {props.row.subject}
            </Text>
            <ThreadLine {...props.thread} />
          </View>
        </AgendaSwipeNav>
        <AgendaSwipeNav swipe={props.swipe} horizontalOnly>
          <View className="flex-1">
            {props.raw.context ? (
              <Text className="px-4 pb-2" style={{ color: colors.ink }}>
                {props.raw.context}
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
                style={{ color: colors.ink, fontSize: 14 }}
              >
                {gt`Full message from ${{ thread: props.row.title ?? gt`the thread` }}`}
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
      {props.onOpenHost || props.done ? (
        <View className="border-t px-3 py-2" style={{ borderColor: colors.line }}>
          {props.done?.error ? <Text style={{ color: colors.red }}>{props.done.error}</Text> : null}
          <View className="flex-row items-center justify-end gap-2">
            {props.onOpenHost ? (
              <Pressable
                accessibilityRole="button"
                className="min-h-[48px] flex-1 items-center justify-center rounded-full"
                style={{ backgroundColor: colors.zen }}
                onPress={props.onOpenHost}
              >
                <Text style={{ color: colors.primaryText }}>
                  {props.host ? gt`Open ${{ host: props.host }}` : gt`Open`}
                </Text>
              </Pressable>
            ) : null}
            {props.done ? (
              <TextButton
                label={props.done.error ? gt`Retry` : props.done.undo ? gt`Undo` : gt`Done`}
                disabled={props.done.pending}
                onPress={props.done.press}
              />
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}
