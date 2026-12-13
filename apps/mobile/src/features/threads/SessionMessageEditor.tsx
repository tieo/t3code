import { useOpenThreadLink } from "./useOpenThreadLink";
import { useEffect, useEffectEvent } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  createNativeSessionEditor,
  sessionEditorControls,
} from "@t3tools/client-runtime/state/sessionEditor";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react-native";
import { View, Pressable, type ColorValue } from "react-native";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SymbolView } from "../../components/ui/AppSymbol";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";

const sessions = createNativeSessionEditor(connectionAtomRuntime, appAtomRegistry);

export function SessionMessageEditor(
  props: ScopedThreadRef & {
    readonly messageId: string;
    readonly action?: {
      readonly button: number;
      readonly icon: number;
      readonly tintColor: ColorValue;
    };
  },
) {
  const m = useMessages();

  const permitted = useAtomValue(sessions.permission(props.environmentId));
  const editor = sessions.forThread(props);
  const state = useAtomValue(editor.atom, (current) =>
    current?.messageId === props.messageId ? current : null,
  );
  if (!permitted) return null;
  const { action } = props;
  if (action) {
    if (state) return null;
    const open = () => editor.open(props.messageId, m);
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={m(msg("Edit session"))}
        onPress={open}
        hitSlop={6}
        className="items-center justify-center"
        style={{ width: action.button, height: action.button }}
      >
        <SymbolView name="pencil" size={action.icon} tintColor={action.tintColor} />
      </Pressable>
    );
  }
  if (!state) return null;
  return <ActiveEditor threadRef={props} editor={editor} state={state} />;
}

function ActiveEditor({
  threadRef,
  editor,
  state,
}: {
  threadRef: ScopedThreadRef;
  editor: Parameters<typeof sessionEditorControls>[0];
  state: Parameters<typeof sessionEditorControls>[1];
}) {
  const m = useMessages();
  const writable = useAtomValue(sessions.memoryPermission(threadRef.environmentId));
  const refresh = useEffectEvent(() => {
    if (!state.busy) void editor.status();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observe the server until it resolves the pending write
  useEffect(() => {
    if (!state.pending || state.error) return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [state.pending, state.error]);
  const openThread = useOpenThreadLink(threadRef.environmentId);
  const { lines, input, actions } = sessionEditorControls(editor, state, m, writable, openThread);
  return (
    <View className="gap-1.5 self-stretch">
      {lines.length ? (
        <Text selectable className="text-sm text-foreground-secondary">
          {lines.join("\n")}
        </Text>
      ) : null}
      {input ? (
        <TextInput
          key={state.newFile?.editing ? "content" : "draft"}
          multiline
          autoFocus
          editable={!state.busy}
          value={input.value}
          onChangeText={input.onChange}
          className="min-h-24 max-h-56 rounded-xl bg-subtle p-3 text-foreground"
        />
      ) : null}
      <View className="flex-row flex-wrap gap-1">
        {actions.map(({ id, ...action }) => (
          <Button key={id} {...action} size="compact" disabled={state.busy} />
        ))}
      </View>
    </View>
  );
}
