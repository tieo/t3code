import { useMessages } from "gt-react-native";
import { TextInput, View } from "react-native";
import type { ReactNode } from "react";
import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import {
  ComposerDictationCancelAction,
  ComposerDictationError,
  ComposerDictationPrimaryAction,
  ComposerDictationStartAction,
  ComposerDictationStatus,
  ComposerDictationToolbar,
  useDictationAccessibilityFocus,
} from "./ComposerDictationControl";
import type { useVoiceInputController } from "./useVoiceInputController";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";
import { useSpeechInstallProgress } from "./speechInstall";

export function DictationField(props: {
  readonly placeholder: string;
  readonly label?: string;
  readonly compact?: boolean;
  readonly trailing?: ReactNode;
  readonly onSettings?: () => void;

  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly selection: ComposerEditorSelection;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
  readonly disabled: boolean;
  readonly voiceInput: ReturnType<typeof useVoiceInputController>;
}) {
  const m = useMessages();
  const voice = props.voiceInput;
  const speechInstall = useSpeechInstallProgress();
  const presentation = resolveVoiceComposerPresentation(
    voice.state,
    voice.elapsedSeconds,
    m,
    speechInstall,
  );
  const showsDictation = presentation.statusKind === "active";
  const showsIdleTrigger = (voice.isAvailable || props.onSettings) && !showsDictation;
  const {
    startRef: dictationStartRef,
    finishRef: dictationFinishRef,
    focusStart,
    focusFinish,
  } = useDictationAccessibilityFocus();

  return (
    <View className="gap-2">
      {" "}
      <View className="flex-row items-end">
        <TextInput
          accessibilityLabel={props.label ?? props.placeholder}
          value={props.value}
          onChangeText={props.onChange}
          selection={props.selection}
          onSelectionChange={({ nativeEvent }) => props.onChangeSelection(nativeEvent.selection)}
          readOnly={props.disabled || voice.freezesEditor}
          multiline
          scrollEnabled
          textAlignVertical={props.compact ? "center" : "top"}
          placeholder={props.placeholder}
          placeholderTextColorClassName="accent-foreground-muted"
          className={
            props.compact
              ? "max-h-32 min-h-11 min-w-0 flex-1 font-sans text-base text-foreground"
              : "max-h-40 min-h-24 min-w-0 flex-1 font-sans text-base text-foreground"
          }
        />
        {showsIdleTrigger ? (
          <ComposerDictationStartAction
            ref={dictationStartRef}
            unavailableReason={voice.unavailableReason}
            {...(props.onSettings ? { onOpenVoiceSettings: props.onSettings } : {})}
            state={voice.state}
            isAvailable={voice.isAvailable}
            disabled={props.disabled}
            onStart={voice.start}
            onCancel={voice.cancel}
          />
        ) : null}
        {showsDictation ? null : props.trailing}
      </View>
      <ComposerDictationError
        error={voice.state.phase === "error" ? voice.state.error : null}
        onDismiss={voice.cancel}
      />
      {showsDictation ? (
        <ComposerDictationToolbar showsDictation onShown={focusFinish} onHidden={focusStart}>
          <View className="h-11 flex-row items-center">
            <ComposerDictationCancelAction presentation={presentation} onCancel={voice.cancel} />
            <ComposerDictationStatus
              audioLevels={voice.audioLevels}
              elapsedSeconds={voice.elapsedSeconds}
              phase={voice.state.phase}
              presentation={presentation}
            />
            <ComposerDictationPrimaryAction
              ref={dictationFinishRef}
              state={voice.state}
              presentation={presentation}
              isAvailable={voice.isAvailable}
              disabled={props.disabled}
              onStart={voice.start}
              onConfirm={voice.stop}
              onCancel={voice.cancel}
            />
          </View>
        </ComposerDictationToolbar>
      ) : null}
    </View>
  );
}
