import type { AnswerFlowState } from "@t3tools/client-runtime/state/agenda-answer-flow";
import type { AgendaOptionV3 } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Image, Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useZenColors } from "../zen-overview/ZenStyle";
import { agendaDockModel } from "./agendaModel";
import { TextButton } from "./AgendaOrb";

export const MAX_OPTIONS = 6;

export function RecommendationGauge(props: {
  readonly recommendation: NonNullable<AgendaOptionV3["recommendation"]>;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { percent, cells } = props.recommendation;
  return (
    <View className="flex-row items-center gap-1" accessibilityElementsHidden={false}>
      <View className="flex-row gap-0.5">
        {Array.from({ length: 5 }, (_, index) => (
          <View
            key={index}
            className="h-2 w-2 rounded-sm"
            style={{ backgroundColor: index < cells ? colors.mint : colors.line }}
          />
        ))}
      </View>
      <Text style={{ color: colors.muted, fontSize: 12 }}>
        {percent === null ? gt`certainty unknown` : gt`Recommended ${{ percent }} %`}
      </Text>
    </View>
  );
}

/** Option rows for a decision shown without a stage, each wrapped whole at 48 dp or more. */
function OptionRows(props: {
  readonly options: readonly AgendaOptionV3[];
  readonly pick: string | null;
  readonly locked: boolean;
  readonly onPick: (id: string) => void;
}) {
  const colors = useZenColors();
  return (
    <ScrollView style={{ maxHeight: 280 }} keyboardShouldPersistTaps="handled">
      {props.options.slice(0, MAX_OPTIONS).map((option) => {
        const picked = option.id === props.pick;
        return (
          <Pressable
            key={option.id}
            accessibilityRole="radio"
            accessibilityState={{ selected: picked, disabled: props.locked }}
            disabled={props.locked}
            className="min-h-[48px] flex-row items-center gap-3 rounded-xl px-3 py-2"
            style={{ backgroundColor: picked ? colors.selected : undefined }}
            onPress={() => props.onPick(option.id)}
            accessibilityHint={option.label}
          >
            <SymbolView
              name={picked ? "checkmark.circle.fill" : "circle"}
              size={20}
              tintColor={picked ? colors.mint : colors.muted}
            />
            <View className="flex-1">
              <Text style={{ color: picked ? colors.mint : colors.ink }}>{option.label}</Text>
              {option.description ? (
                <Text style={{ color: colors.muted, fontSize: 13 }}>{option.description}</Text>
              ) : null}
              {option.recommendation ? (
                <RecommendationGauge recommendation={option.recommendation} />
              ) : null}
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/** One segmented switch of the options for a dock under a stage; picking a segment shows its mock. */
function OptionSwitch(props: {
  readonly options: readonly AgendaOptionV3[];
  readonly pick: string | null;
  readonly shown: string | null;
  readonly locked: boolean;
  readonly onShow: (id: string) => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ gap: 6 }}
    >
      {props.options.slice(0, MAX_OPTIONS).map((option) => {
        const picked = option.id === props.pick;
        const shown = option.id === props.shown;
        return (
          <Pressable
            key={option.id}
            accessibilityRole="radio"
            accessibilityState={{ selected: picked, disabled: props.locked }}
            disabled={props.locked}
            className="min-h-[48px] max-w-[200px] justify-center rounded-xl border px-3 py-1"
            style={{
              borderColor: shown ? colors.zen : colors.line,
              backgroundColor: picked ? colors.selected : undefined,
            }}
            onPress={() => props.onShow(option.id)}
            accessibilityHint={option.label}
          >
            <View className="flex-row items-center gap-1">
              {picked ? <SymbolView name="checkmark" size={14} tintColor={colors.mint} /> : null}
              <Text
                numberOfLines={2}
                style={{ color: picked ? colors.mint : colors.ink, fontSize: 14 }}
              >
                {option.label}
              </Text>
            </View>
            {option.description ? (
              <Text numberOfLines={2} style={{ color: colors.muted, fontSize: 12 }}>
                {option.description}
              </Text>
            ) : null}
            {option.recommendation ? (
              <Text style={{ color: colors.muted, fontSize: 11 }}>
                {option.recommendation.percent === null
                  ? gt`Recommended`
                  : gt`Recommended ${{ percent: option.recommendation.percent }} %`}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function SentBar(props: {
  readonly flow: AnswerFlowState;
  readonly question: string;
  readonly answer: string;
  readonly remainingSeconds: number;
  readonly onUndo: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const undoable = props.flow.phase === "undoable";
  return (
    <View
      className="min-h-[56px] flex-row items-center gap-3 rounded-xl px-3"
      style={{ backgroundColor: colors.selected }}
    >
      <SymbolView name="checkmark.circle.fill" size={22} tintColor={colors.mint} />
      <View className="flex-1">
        <Text numberOfLines={2} style={{ color: colors.ink }}>
          {props.answer}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 12 }}>
          {props.question}
        </Text>
      </View>
      {undoable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Undo`}
          className="min-h-[48px] flex-row items-center gap-2 px-2"
          onPress={props.onUndo}
        >
          <View
            className="h-8 w-8 items-center justify-center rounded-full border-2"
            style={{ borderColor: colors.zen }}
          >
            <Text style={{ color: colors.zen, fontSize: 12 }}>{props.remainingSeconds}</Text>
          </View>
          <Text style={{ color: colors.zen }}>{gt`Undo`}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * Dock A: choices, a rule, then attach, the note field, dictation and Send in one card. Picking
 * never sends. A send shows as sent at once with a 5 s Undo; a failed post reopens the decision
 * with pick and note intact.
 */
export function AgendaDock(props: {
  readonly layout: "rows" | "switch";
  readonly options: readonly AgendaOptionV3[];
  readonly flow: AnswerFlowState;
  readonly shownOption: string | null;
  readonly question: string;
  readonly sentAnswer: string;
  readonly remainingSeconds: number;
  readonly attachments: readonly { readonly id: string; readonly uri: string }[];
  readonly field: ReactNode;
  readonly dictation: ReactNode;
  /** A dictation failure in the recorder's words, with its dismiss. */
  readonly dictationError?: ReactNode;
  readonly onPick: (id: string) => void;
  readonly onShow: (id: string) => void;
  readonly onAttach: () => void;
  readonly onRemoveAttachment: (id: string) => void;
  readonly onSend: () => void;
  readonly onUndo: () => void;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const { flow } = props;
  const { editable, sendEnabled, failure } = agendaDockModel(flow, 0);
  if (!editable) {
    return (
      <View className="px-3 pb-2 pt-2" style={{ backgroundColor: colors.bg }}>
        <SentBar
          flow={flow}
          question={props.question}
          answer={props.sentAnswer}
          remainingSeconds={props.remainingSeconds}
          onUndo={props.onUndo}
        />
      </View>
    );
  }
  const canSend = sendEnabled;
  return (
    <View
      className="mx-2 mb-2 gap-2 rounded-2xl border p-2"
      style={{ borderColor: colors.line, backgroundColor: colors.panel }}
    >
      {props.layout === "rows" ? (
        <OptionRows
          options={props.options}
          pick={flow.pick}
          locked={!editable}
          onPick={props.onPick}
        />
      ) : (
        <OptionSwitch
          options={props.options}
          pick={flow.pick}
          shown={props.shownOption}
          locked={!editable}
          onShow={props.onShow}
        />
      )}
      {failure !== null ? (
        <View className="flex-row items-center gap-2">
          <Text className="flex-1" style={{ color: colors.red, fontSize: 13 }}>
            {gt`The answer did not reach the thread: ${{ reason: failure }}`}
          </Text>
          <TextButton label={gt`Retry`} onPress={props.onRetry} />
        </View>
      ) : null}
      {props.dictationError}
      <View className="h-px" style={{ backgroundColor: colors.line }} />
      <View className="flex-row items-end gap-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Attach`}
          className="h-12 w-12 items-center justify-center"
          onPress={props.onAttach}
          accessibilityHint={gt`Attach a picture`}
        >
          <SymbolView name="plus" size={22} tintColor={colors.muted} />
        </Pressable>
        <View className="min-h-[48px] flex-1 justify-center">{props.field}</View>
        {props.attachments.map((attachment) => (
          <Pressable
            key={attachment.id}
            accessibilityRole="button"
            accessibilityLabel={gt`Remove the attachment`}
            className="h-12 w-12 items-center justify-center"
            onPress={() => props.onRemoveAttachment(attachment.id)}
          >
            <Image
              source={{ uri: attachment.uri }}
              accessibilityIgnoresInvertColors
              style={{ width: 32, height: 32, borderRadius: 6 }}
            />
            <View
              className="absolute right-1 top-1 rounded-full"
              style={{ backgroundColor: colors.bg }}
            >
              <SymbolView name="xmark" size={10} tintColor={colors.ink} />
            </View>
          </Pressable>
        ))}
        {props.dictation}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Send`}
          accessibilityState={{ disabled: !canSend }}
          disabled={!canSend}
          className="h-12 w-12 items-center justify-center rounded-full"
          style={{ backgroundColor: canSend ? colors.zen : colors.line }}
          onPress={props.onSend}
          accessibilityHint={gt`Send the picked option and your note as a message in the thread`}
        >
          <SymbolView
            name="arrow.up"
            size={20}
            tintColor={canSend ? colors.primaryText : colors.muted}
          />
        </Pressable>
      </View>
    </View>
  );
}
