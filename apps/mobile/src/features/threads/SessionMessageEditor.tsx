import { useOpenThreadLink } from "./useOpenThreadLink";
import { useEffect, useEffectEvent } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  createNativeSessionEditor,
  sessionEditorControls,
  sessionEditorForMessage,
} from "@t3tools/client-runtime/state/sessionEditor";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react-native";
import { View, Pressable, ScrollView, type ColorValue } from "react-native";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { Menu } from "../../components/ui/Menu";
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
    sessionEditorForMessage(current, props.messageId),
  );
  if (!permitted || state === false) return null;
  const { action } = props;
  if (action) {
    if (state) return null;
    return (["edit", "rewind"] as const).map((kind) => (
      <Pressable
        key={kind}
        accessibilityRole="button"
        accessibilityLabel={kind === "edit" ? m(msg("Edit session")) : m(msg("Go back to here"))}
        onPress={() => editor.open(props.messageId, m, kind)}
        hitSlop={2}
        className="items-center justify-center active:opacity-50"
        style={{ width: action.button, height: action.button }}
      >
        <SymbolView
          name={kind === "edit" ? "pencil" : "arrow.uturn.backward"}
          size={action.icon}
          tintColor={action.tintColor}
        />
      </Pressable>
    ));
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
  const { lines, input, actions, menu } = sessionEditorControls(
    editor,
    state,
    m,
    writable,
    openThread,
  );
  return (
    <View className="gap-1.5 self-stretch">
      {lines.length ? (
        <ScrollView nestedScrollEnabled className="max-h-36">
          <Text selectable className="text-sm text-foreground-secondary">
            {lines.join("\n")}
          </Text>
        </ScrollView>
      ) : null}
      {input ? (
        <TextInput
          key={state.field?.insert ? "insert" : state.newFile?.editing ? "content" : "draft"}
          multiline
          autoFocus
          editable={!state.busy}
          value={input.value}
          onChangeText={input.onChange}
          className="min-h-20 max-h-36 rounded-xl bg-subtle p-3 text-foreground"
        />
      ) : null}
      <View className="flex-row flex-wrap items-center gap-1">
        {state.busy ? <AppActivityIndicator accessibilityLabel={m(msg("Loading…"))} /> : null}
        {actions.map(({ id, ...action }) => (
          <Button key={id} {...action} size="compact" disabled={state.busy && !state.cancelRead} />
        ))}
        {menu.length ? (
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={m(msg("More"))}
            actions={menu.map((action) => ({
              id: action.id,
              title: action.label,
              attributes: { destructive: action.tone === "danger" },
            }))}
            onPressAction={({ nativeEvent }) =>
              menu.find((action) => action.id === nativeEvent.event)?.onPress()
            }
          >
            <View className="size-10 items-center justify-center">
              <SymbolView name="ellipsis" size={18} tintColorClassName="accent-primary-text" />
            </View>
          </Menu>
        ) : null}
      </View>
    </View>
  );
}
