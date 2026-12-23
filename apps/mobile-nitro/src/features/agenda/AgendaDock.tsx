import {
  answerComposeMessage,
  answerFlow,
  answerFlowStart,
  answerUndoRemainingMs,
  type AnswerFlowEffect,
  type AnswerFlowEvent,
  type AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";
import { agendaAnswerPrefix, type AgendaStageView } from "@t3tools/client-runtime/state/agenda-v3";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useReducer, useRef } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useSecondClock } from "../../lib/useSecondClock.ts";
import { useMessages } from "../../i18n/messages.ts";
import {
  addPastedImages,
  clearDraftAttachments,
  previewDraftAttachments,
  readDraftAttachments,
  removeDraftAttachment,
  pickDraftAttachments,
  uploadAttachmentsForSend,
  useDraftAttachments,
} from "../../state/composerAttachments.ts";
import { sendMessage } from "../../state/threads.ts";
import { AttachButton, AttachmentStrip } from "../thread/AttachmentStrip.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { ComposerEditor, type ComposerEditorHandle } from "../../ui/ComposerEditor.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useTheme } from "../../ui/theme.ts";
import { useDictation } from "../thread/dictation.ts";

type Action = { readonly event: AnswerFlowEvent } | { readonly reset: readonly string[] };

function reducer(
  state: { flow: AnswerFlowState; effect: AnswerFlowEffect | undefined },
  action: Action,
) {
  if ("reset" in action) return { flow: answerFlowStart(action.reset), effect: undefined };
  const next = answerFlow(state.flow, action.event);
  return { flow: next.state, effect: next.effect };
}

/**
 * Dock A: option rows, a rule, then the note row (field, mic, Send), one card. Picking never sends;
 * Send posts the answer as a chat message into the deciding thread after a 5 s Undo.
 */
export function DecisionDock(props: {
  readonly view: AgendaStageView;
  /** The option the flow holds picked, or null, reported after every change. */
  readonly onPick: (optionId: string | null) => void;
  /** A pick or unpick asked from the mock stage; each new `n` is one tap. */
  readonly pickCommand: { readonly id: string; readonly n: number } | null;
  readonly onAnswered: () => void;
  readonly onFocusChange: (focused: boolean) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const bottomInset = useBottomInset();
  const { view } = props;
  const optionIds = view.options.map((option) => option.id);
  const draftKey = `agenda:${view.flowKey}`;
  const attachments = useDraftAttachments(draftKey);
  const [{ flow, effect }, dispatch] = useReducer(reducer, null, () => ({
    flow: answerFlowStart(optionIds),
    effect: undefined as AnswerFlowEffect | undefined,
  }));
  const send = (event: AnswerFlowEvent) => dispatch({ event });
  const editor = useRef<ComposerEditorHandle | null>(null);
  const note = useRef(flow.note);
  useEffect(() => {
    note.current = flow.note;
  }, [flow.note]);

  const labels = new Map(view.options.map((option) => [option.id, option.label]));
  const post = useEffectEvent(async (posted: AnswerFlowEffect) => {
    const composed = answerComposeMessage(labels, posted.pick, posted.note);
    const text = composed === null ? null : `${agendaAnswerPrefix(view)}${composed}`;
    if (text === null || view.threadId === null)
      return dispatch({
        event: { type: "failed", reason: m(msg("The answer could not be written")) },
      });
    const drafts = readDraftAttachments(draftKey);
    let references: Parameters<typeof sendMessage>[0]["attachments"] = [];
    if (drafts.length > 0) {
      const uploaded = await uploadAttachmentsForSend(view.environmentId, drafts);
      if (uploaded._tag === "Failed") {
        dispatch({ event: { type: "failed", reason: uploaded.message } });
        return;
      }
      references = uploaded.references;
    }
    const result = await sendMessage({
      environmentId: view.environmentId,
      threadId: view.threadId as never,
      text,
      attachments: references,
    });
    if (result !== null && result._tag !== "Failure") {
      clearDraftAttachments(draftKey, view.environmentId);
      dispatch({ event: { type: "posted" } });
      props.onAnswered();
    } else {
      dispatch({
        event: {
          type: "failed",
          reason:
            result === null
              ? m(msg("This thread is still loading."))
              : m(msg("The message did not reach the thread")),
        },
      });
    }
  });
  useEffect(() => {
    if (effect) void post(effect);
  }, [effect]);
  // The 5 s Undo ring runs on a timer while the answer waits.
  useEffect(() => {
    if (flow.phase !== "undoable") return;
    const timer = setInterval(() => dispatch({ event: { type: "tick", now: Date.now() } }), 250);
    return () => clearInterval(timer);
  }, [flow.phase]);

  const editable = flow.phase === "draft" || flow.phase === "failed";
  const dictation = useDictation({
    disabled: !editable,
    ownerKey: `agenda:${view.flowKey}`,
    recordingHandler: null,
    environmentId: view.environmentId,
    label: m(msg("Agenda answer")),
    readDraft: () => ({
      ownerKey: `agenda:${view.flowKey}`,
      text: note.current,
      selection: { start: note.current.length, end: note.current.length },
    }),
    commitDraft: (text, selection) => {
      send({ type: "note", text });
      editor.current?.setDocument(
        { text, selectionStart: selection.start, selectionEnd: selection.end },
        [],
      );
    },
  });

  const onPick = useEffectEvent(props.onPick);
  useEffect(() => {
    onPick(flow.pick);
  }, [flow.pick]);
  const pickN = props.pickCommand?.n;
  const pickId = props.pickCommand?.id;
  useEffect(() => {
    if (pickN !== undefined && pickId !== undefined)
      dispatch({ event: { type: "pick", optionId: pickId } });
  }, [pickN, pickId]);

  const sendable = (flow.pick !== null || flow.note.trim() !== "") && editable;
  const undoNow = useSecondClock(flow.phase === "undoable");
  const remaining = Math.ceil(answerUndoRemainingMs(flow, undoNow) / 1000);
  const recording = dictation.state.phase === "recording";

  if (flow.phase === "undoable" || flow.phase === "posting" || flow.phase === "done") {
    const answer = flow.pick !== null ? (labels.get(flow.pick) ?? flow.note) : flow.note;
    return (
      <View
        layout={{
          marginLeft: 12,
          marginRight: 12,
          marginTop: 12,
          marginBottom: 12 + bottomInset,
          padding: 12,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
        }}
        style={{ background: theme.card, cornerRadius: 20 }}
      >
        <Icon name="checkmark.circle.fill" size={22} color={theme.done} />
        <View layout={{ flex: 1 }}>
          <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
            {answer}
          </Text>
          <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
            {view.subject}
          </Text>
        </View>
        {flow.phase === "undoable" ? (
          <Pressable
            onPress={() => send({ type: "undo", now: Date.now() })}
            layout={{
              minHeight: 48,
              minWidth: 64,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
            }}
          >
            <Text fontSize={15} color={theme.primaryText}>
              {m(msg("Undo"))}
            </Text>
            <Text fontSize={13} color={theme.secondary}>{`${remaining}`}</Text>
          </Pressable>
        ) : (
          <Text fontSize={13} color={theme.secondary}>
            {m(msg("Sending…"))}
          </Text>
        )}
      </View>
    );
  }

  return (
    <View
      layout={{ marginLeft: 12, marginRight: 12, marginTop: 12, marginBottom: 12 + bottomInset }}
      style={{ background: theme.card, cornerRadius: 20 }}
    >
      {flow.phase === "failed" && (
        <Pressable
          onPress={() => send({ type: "retry" })}
          layout={{
            minHeight: 48,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 14,
          }}
        >
          <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
          <Text fontSize={13} color={theme.warningForeground} layout={{ flex: 1 }}>
            {flow.failure}
          </Text>
          <Text fontSize={13} color={theme.primaryText}>
            {m(msg("Retry"))}
          </Text>
        </Pressable>
      )}
      {view.options.map((option) => {
        const on = flow.pick === option.id;
        return (
          <Pressable
            key={option.id}
            onPress={() => send({ type: "pick", optionId: option.id })}
            layout={{
              minHeight: 48,
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              paddingHorizontal: 14,
              paddingVertical: 6,
            }}
            style={{ background: on ? `${theme.done}22` : theme.screenClear }}
          >
            <Icon
              name={on ? "checkmark.circle.fill" : "circle"}
              size={20}
              color={on ? theme.done : theme.muted}
            />
            <View layout={{ flex: 1 }}>
              <Text fontSize={15} color={theme.foreground}>
                {option.label}
              </Text>
              {option.description && (
                <Text fontSize={13} color={theme.secondary}>
                  {option.description}
                </Text>
              )}
              {option.recommendation && (
                <Text fontSize={12} color={theme.secondary}>
                  {option.recommendation.percent === null
                    ? m(msg("Recommended, certainty unknown"))
                    : m(msg`Recommended ${{ percent: option.recommendation.percent }} %`)}
                </Text>
              )}
            </View>
          </Pressable>
        );
      })}
      <View layout={{ height: 1, marginHorizontal: 14 }} style={{ background: theme.separator }} />
      {attachments.length > 0 && (
        <View layout={{ paddingHorizontal: 14, paddingTop: 10 }}>
          <AttachmentStrip
            environmentId={view.environmentId}
            attachments={attachments}
            queued={[]}
            enabled={editable}
            onRemove={(id) => removeDraftAttachment(draftKey, view.environmentId, id)}
            onRemoveQueued={() => {}}
            onPreview={(id) => previewDraftAttachments(attachments, id)}
            onPreviewQueued={() => {}}
          />
        </View>
      )}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingLeft: 6,
          paddingRight: 6,
          minHeight: 56,
        }}
      >
        <AttachButton
          size={48}
          enabled={editable}
          supportsFiles
          onPick={(source) =>
            void pickDraftAttachments({
              key: draftKey,
              environmentId: view.environmentId,
              source,
              readExistingCount: () => 0,
            })
          }
        />
        <ComposerEditor
          onAttach={(handle) => {
            editor.current = handle;
            return () => {
              editor.current = null;
            };
          }}
          textColor={theme.foreground}
          placeholderColor={theme.muted}
          fontSize={16}
          lineHeight={21}
          contentInsetVertical={10}
          editable={editable}
          scrollEnabled
          enterBehavior="newline"
          submitTitle={m(msg("Send"))}
          alternateSubmitTitle={m(msg("Send"))}
          textPasteThresholdBytes={0}
          maxInputChars={4000}
          onChange={({ text }) => send({ type: "note", text })}
          onSelectionChange={() => {}}
          onFocusChange={props.onFocusChange}
          onPasteImages={(fileURLs) => {
            if (editable)
              void addPastedImages({
                key: draftKey,
                environmentId: view.environmentId,
                existingCount: 0,
                fileURLs,
                providerFailed: false,
                onFailure: () => {},
              });
          }}
          layout={{ flex: 1, minHeight: 48, maxHeight: 120 }}
          placeholder={flow.pick ? m(msg("Add a note")) : m(msg("Your own answer"))}
        />
        <Pressable
          onPress={() => (recording ? dictation.stop() : dictation.start())}
          layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
          style={{ opacity: dictation.isAvailable ? 1 : 0.4 }}
        >
          <Icon
            name={recording ? "waveform" : dictation.isAvailable ? "mic" : "mic.slash"}
            size={20}
            color={recording ? theme.done : theme.foreground}
          />
        </Pressable>
        <Pressable
          onPress={() => {
            if (sendable) send({ type: "send", now: Date.now() });
          }}
          layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
          style={{ background: sendable ? theme.primary : theme.subtle, cornerRadius: 24 }}
        >
          <Icon
            name="arrow.up"
            size={20}
            color={sendable ? theme.primaryForeground : theme.muted}
          />
        </Pressable>
      </View>
    </View>
  );
}
