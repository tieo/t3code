import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import { useThreadLinkPress } from "./MessageMarkdown.tsx";
import { useEffect, useEffectEvent } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  createNativeSessionEditor,
  sessionEditorControls,
  sessionEditorForMessage,
} from "@t3tools/client-runtime/state/sessionEditor";
import { msg } from "gt-i18n";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import {
  View,
  Text,
  ScrollView,
  ScrollViewContent,
  TextInput,
  type TextInputRef,
} from "nitro-ui-renderer";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

const sessions = createNativeSessionEditor(connectionAtomRuntime, appAtomRegistry);

export function SessionMessageEditor(
  props: ScopedThreadRef & {
    readonly messageId: string;
    /** Renders the pencil as a message action beside Copy instead of its own row. */
    readonly action?: number;
  },
) {
  const m = useMessages();
  const theme = useTheme();

  const permitted = useAtomValue(sessions.permission(props.environmentId));
  const editor = sessions.forThread(props);
  const state = useAtomValue(editor.atom, (current) =>
    sessionEditorForMessage(current, props.messageId),
  );
  if (!permitted) return null;
  const { action } = props;
  if (action) {
    if (state) return null;
    const open = () => editor.open(props.messageId, m);
    return (
      <Pressable
        onPress={open}
        layout={{ width: action, height: action, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="pencil" size={13} color={theme.iconSubtle} />
      </Pressable>
    );
  }
  if (state === false) return <View layout={{ height: 40 }} />;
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
  useEffect(() => {
    if (!state.pending || state.error) return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [state.pending, state.error]);
  const theme = useTheme();
  const openLink = useThreadLinkPress(threadRef);
  const openThread = (target: ScopedThreadRef) => openLink(hostedThreadLink(target));
  const { lines, input, actions, menu } = sessionEditorControls(
    editor,
    state,
    m,
    writable,
    openThread,
  );
  return (
    <View layout={{ gap: 6, alignSelf: "stretch" }}>
      {lines.length ? (
        <ScrollView isNestedScrollingEnabled layout={{ maxHeight: 144 }}>
          <ScrollViewContent>
            <Text fontSize={14} color={theme.secondary}>
              {lines.join("\n")}
            </Text>
          </ScrollViewContent>
        </ScrollView>
      ) : null}
      {input ? (
        <TextInput
          key={state.field?.insert ? "insert" : state.newFile?.editing ? "content" : "draft"}
          multiline
          ref={focusOnMount}
          defaultValue={input.value}
          onTextChanged={({ text }) => input.onChange(text)}
          onBeforeTextChange={(edit) => (state.busy ? edit.text : edit.proposedText)}
          layout={{ height: 112 }}
        />
      ) : null}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
        {state.busy ? <ActivityIndicator /> : null}
        {actions.map(({ id, ...action }) => (
          <Button key={id} {...action} compact disabled={state.busy && !state.cancelRead} />
        ))}
        {menu.length ? (
          <View layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}>
            <Icon name="ellipsis" size={18} color={theme.primaryText} />
            <MenuOverlay
              accessibilityTitle={m(msg("More"))}
              items={menu.map((action) => ({
                id: action.id,
                title: action.label,
                on: false,
                group: "",
                destructive: action.tone === "danger",
              }))}
              onSelect={(id) => menu.find((action) => action.id === id)?.onPress()}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}
