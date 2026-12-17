import type { AgendaActView, AgendaAnswerView } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, TextInput, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { ThreadLine, type ThreadLineProps } from "./AgendaThreadLine";
import { TextButton } from "./AgendaOrb";
import { AgendaSwipeNav, type AgendaSwipe } from "./AgendaSwipeNav";

/**
 * An answer: his question in his words and, under it, a dock with Open thread, which opens the
 * thread that answered, and a follow-up field that goes to that session.
 */
export function AgendaAnswerDetail(props: {
  readonly row: AgendaAnswerView;
  /** The whole answer, as the server sends it; absent from servers that do not. */
  readonly answerText: string | null;
  readonly thread: ThreadLineProps;
  readonly swipe: AgendaSwipe;
  readonly onOpenThread: () => void;
  readonly onFollowUp: (text: string) => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const [text, setText] = useState("");
  return (
    <View className="flex-1">
      <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">
        <AgendaSwipeNav swipe={props.swipe}>
          <View className="gap-2 px-4 pb-2 pt-1">
            <Text className="font-t3-medium" style={{ color: colors.ink, fontSize: 18 }}>
              {props.row.subject}
            </Text>
            <ThreadLine {...props.thread} />
            {props.answerText ? (
              <Text selectable style={{ color: colors.ink }}>
                {props.answerText}
              </Text>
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

/** An act step: what the user must do, with Open <host> as the dock's one action. */
export function AgendaActDetail(props: {
  readonly row: AgendaActView;
  readonly thread: ThreadLineProps;
  readonly swipe: AgendaSwipe;
  readonly host: string | null;
  readonly onOpenHost: (() => void) | null;
}) {
  const gt = useGT();
  const colors = useZenColors();
  return (
    <View className="flex-1">
      <ScrollView className="flex-1">
        <AgendaSwipeNav swipe={props.swipe}>
          <View className="gap-2 px-4 pb-2 pt-1">
            <Text className="font-t3-medium" style={{ color: colors.ink, fontSize: 18 }}>
              {props.row.subject}
            </Text>
            <ThreadLine {...props.thread} />
          </View>
        </AgendaSwipeNav>
      </ScrollView>
      {props.onOpenHost ? (
        <View className="border-t px-3 py-2" style={{ borderColor: colors.line }}>
          <Pressable
            accessibilityRole="button"
            className="min-h-[48px] items-center justify-center rounded-full"
            style={{ backgroundColor: colors.zen }}
            onPress={props.onOpenHost}
          >
            <Text style={{ color: colors.primaryText }}>
              {props.host ? gt`Open ${{ host: props.host }}` : gt`Open`}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
