import {
  answerUndoRemainingMs,
  type AnswerFlowState,
} from "@t3tools/client-runtime/state/agenda-answer-flow";
import type { AgendaDecideView } from "@t3tools/client-runtime/state/agenda-v3";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { convertPastedImagesToAttachments, pickComposerImages } from "../../lib/composerImages";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerEditorSelection,
} from "../../native/T3ComposerEditor";
import { ComposerDictationButton } from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { agendaDrafts } from "./agendaDraftsInstance";
import { AgendaDock } from "./AgendaDock";
import type { ComponentProps } from "react";

function useUndoSeconds(flow: AnswerFlowState) {
  const [now, setNow] = useState(() => Date.now());
  const undoable = flow.phase === "undoable";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the countdown ring reads the wall clock while an Undo window is open
  useEffect(() => {
    if (!undoable) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [undoable]);
  return Math.ceil(answerUndoRemainingMs(flow, now) / 1000);
}

type DockProps = ComponentProps<typeof AgendaDock>;

/**
 * Wires one decision's draft (pick, note, attachments, Undo) to the dock: the draft lives in
 * the shared store, the note field and dictation are the composer's own.
 */
export function useAgendaAnswerDock(input: {
  readonly row: AgendaDecideView;
  readonly layout: "rows" | "switch";
  readonly shownOption: string | null;
  readonly onShow: (id: string) => void;
}): { readonly dock: DockProps; readonly flow: AnswerFlowState } {
  const gt = useGT();
  const { row } = input;
  const target = {
    environmentId: row.environmentId,
    threadId: row.threadId ?? "",
    labels: new Map(row.options.map((option) => [option.id, option.label])),
  };
  const optionIds = row.options.map((option) => option.id);
  const flow = useSyncExternalStore(
    agendaDrafts.subscribe,
    () => agendaDrafts.get(row.key) ?? agendaDrafts.ensure(row.key, optionIds, target),
  );
  const seconds = useUndoSeconds(flow);
  const [selection, setSelection] = useState<ComposerEditorSelection>({ start: 0, end: 0 });
  const editor = useRef<ComposerEditorHandle>(null);
  const voice = useVoiceInputController({
    ownerKey: `agenda:${row.key}`,
    environmentId: row.environmentId,
    label: row.title ?? row.subject,
    readDraftMessage: () => agendaDrafts.get(row.key)?.note ?? "",
    selection,
    onChangeDraftMessage: (text) => agendaDrafts.dispatch(row.key, { type: "note", text }),
    onChangeSelection: setSelection,
  });
  const editable = flow.phase === "draft" || flow.phase === "failed";
  const send = () => agendaDrafts.dispatch(row.key, { type: "send", now: Date.now() });
  const attach = async () => {
    const result = await pickComposerImages({ existingCount: agendaDrafts.files(row.key).size });
    for (const image of result.images) agendaDrafts.attach(row.key, image.id, image);
  };
  const pasted = async (uris: ReadonlyArray<string>) => {
    const result = await convertPastedImagesToAttachments({
      uris,
      existingCount: agendaDrafts.files(row.key).size,
    });
    for (const image of result.attachments) agendaDrafts.attach(row.key, image.id, image);
  };
  const pick = (id: string) => {
    const unpicking = flow.pick === id;
    agendaDrafts.dispatch(row.key, { type: "pick", optionId: id });
    if (unpicking) editor.current?.focus();
  };
  const files = [...agendaDrafts.files(row.key).keys()];
  const sentLabel = row.options.find((option) => option.id === flow.pick)?.label ?? "";
  const dock: DockProps = {
    layout: input.layout,
    options: row.options,
    flow,
    shownOption: input.shownOption,
    question: row.subject,
    sentAnswer: [sentLabel, flow.note.trim()].filter(Boolean).join(" · ") || gt`Your answer`,
    remainingSeconds: seconds,
    attachmentCount: files.length,
    field: (
      <ComposerEditor
        ref={editor}
        value={flow.note}
        editable={editable && !voice.freezesEditor}
        onChangeText={(text) => agendaDrafts.dispatch(row.key, { type: "note", text })}
        onSelectionChange={setSelection}
        onPasteImages={(uris) => void pasted(uris)}
        enterBehavior="newline"
        multiline
        style={{ minHeight: 48, maxHeight: 112 }}
        contentInsetVertical={12}
        maxInputChars={4000}
        placeholder={flow.pick ? gt`Add a note` : gt`Your own answer`}
      />
    ),
    dictation: (
      <ComposerDictationButton
        state={voice.state}
        statusLabel={null}
        isAvailable={voice.isAvailable}
        unavailableReason={voice.unavailableReason}
        disabled={!editable}
        onStart={voice.start}
        onStop={voice.stop}
        onCancel={voice.cancel}
      />
    ),
    onPick: pick,
    onShow: (id) => {
      input.onShow(id);
      pick(id);
    },
    onAttach: () => void attach(),
    onRemoveAttachment: () => {
      const last = files.at(-1);
      if (last) agendaDrafts.detach(row.key, last);
    },
    onSend: () => (voice.isBusy ? void voice.queueSend(send) : send()),
    onUndo: () => agendaDrafts.dispatch(row.key, { type: "undo", now: Date.now() }),
    onRetry: () => agendaDrafts.dispatch(row.key, { type: "retry" }),
  };
  return { dock, flow };
}
