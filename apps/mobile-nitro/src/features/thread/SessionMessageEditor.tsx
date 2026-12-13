import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import { useThreadLinkPress } from "./MessageMarkdown.tsx";
import { useEffect, useEffectEvent } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  createNativeSessionEditor,
  sessionEditorControls,
} from "@t3tools/client-runtime/state/sessionEditor";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { View, Text, TextInput } from "nitro-ui-renderer";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

const sessions = createNativeSessionEditor(connectionAtomRuntime, appAtomRegistry);

export function SessionMessageEditor(
  props: ScopedThreadRef & { readonly messageId: string; readonly action?: 28 | 30 },
) {
  const m = useMessages();
  const theme = useTheme();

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
        onPress={open}
        layout={{ width: action, height: action, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="pencil" size={13} color={theme.iconSubtle} />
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
  useEffect(() => {
    if (!state.pending || state.error) return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [state.pending, state.error]);
  const theme = useTheme();
  const openLink = useThreadLinkPress(threadRef);
  const openThread = (target: ScopedThreadRef) => openLink(hostedThreadLink(target));
  const { lines, input, actions } = sessionEditorControls(editor, state, m, writable, openThread);
  return (
    <View layout={{ gap: 6, alignSelf: "stretch" }}>
      {lines.length ? (
        <Text fontSize={14} color={theme.secondary}>
          {lines.join("\n")}
        </Text>
      ) : null}
      {input ? (
        <TextInput
          key={state.newFile?.editing ? "content" : "draft"}
          multiline
          defaultValue={input.value}
          onTextChanged={({ text }) => input.onChange(text)}
          onBeforeTextChange={(edit) => (state.busy ? edit.text : edit.proposedText)}
          layout={{ height: 144 }}
        />
      ) : null}
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
        {actions.map(({ id, ...action }) => (
          <Button key={id} {...action} compact disabled={state.busy} />
        ))}
      </View>
    </View>
  );
}
