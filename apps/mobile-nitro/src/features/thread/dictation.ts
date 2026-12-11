import {
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useLayoutEffect, useRef } from "react";

import type { EnvironmentId } from "@t3tools/contracts";

import { adoptHostVoiceDestination } from "../../state/voice.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { resolvePendingVoiceSend } from "../voice/voiceInputPresentation.ts";
import { prewarmVoiceDestination, voicePrewarmConnectionAtom } from "../../state/voice.ts";
import { globalVoiceSession, useGlobalVoiceInput } from "../voice/voiceSession.ts";
import type { VoiceUnavailableReason } from "../voice/voiceUnavailable.ts";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const EMPTY_LEVELS: ReadonlyArray<number> = [];

export type Dictation = {
  readonly state: VoiceInputState;
  readonly isAvailable: boolean;
  readonly unavailableReason: VoiceUnavailableReason | null;
  readonly levels: ReadonlyArray<number>;
  /** The draft already had text when this recording began. */
  readonly draftHadText: boolean;
  readonly start: () => void;
  readonly stop: () => void;
  readonly dismissError: () => void;
  /** A send tapped while dictating waits for the transcript. */
  readonly sendQueued: boolean;
  /** The queued send's transcript is in the draft; claim it with `takeQueuedSend`. */
  readonly sendReady: boolean;
  /** Stops recording and sends once the transcript is committed; false when it cannot queue. */
  readonly queueSend: () => boolean;
  readonly takeQueuedSend: () => boolean;
};

/**
 * Dictation into one draft, backed by the app-wide GlobalVoiceSession so recording and
 * transcription keep running if the user navigates away (with GlobalVoiceInputControl showing
 * the floating edge pill).
 */
export function useDictation(draft: {
  readonly ownerKey: string;
  /** The host this thread runs on; dictation goes there until a destination is chosen. */
  readonly environmentId?: EnvironmentId | null;
  readonly label: string;
  readonly read: () => VoiceDraftSnapshot;
  readonly commit: (text: string, selection: VoiceDraftSnapshot["selection"]) => void;
}): Dictation {
  const global = useGlobalVoiceInput();
  const isFocused = useIsFocused();
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  });

  useEffect(() => {
    if (!isFocused) return;
    globalVoiceSession.setOwnerFocused(draft.ownerKey, true);
    return () => globalVoiceSession.setOwnerFocused(draft.ownerKey, false);
  }, [draft.ownerKey, isFocused]);

  const isOwner = global.ownerKey === draft.ownerKey;
  const state = isOwner ? global.state : IDLE_STATE;
  const busyElsewhere = global.isBusy && !isOwner;
  const isAvailable = global.isAvailable && !busyElsewhere;
  const micVisible = global.isAvailable && isFocused;
  const prewarmConnection = useAtomValue(voicePrewarmConnectionAtom);
  useEffect(() => {
    if (micVisible && prewarmConnection) prewarmVoiceDestination(prewarmConnection);
  }, [micVisible, prewarmConnection]);
  const pendingSend = global.pendingSend?.ownerKey === draft.ownerKey ? global.pendingSend : null;

  return {
    state,
    isAvailable,
    unavailableReason: busyElsewhere && global.dictationEnabled ? "busy" : global.unavailableReason,
    levels: isOwner ? global.levels : EMPTY_LEVELS,
    draftHadText: isOwner && global.draftHadText,
    start: () => {
      const captured = draftRef.current;
      if (voiceInputBlocksSubmission(globalVoiceSession.getSnapshot().state)) return;
      const startSnapshot = captured.read();
      const begin = () =>
        globalVoiceSession.start({
          ownerKey: captured.ownerKey,
          label: captured.label,
          readDraft: () => ({
            ownerKey: captured.ownerKey,
            text:
              draftRef.current.ownerKey === captured.ownerKey
                ? draftRef.current.read().text
                : captured.read().text,
            selection: startSnapshot.selection,
          }),
          commitDraft: (text, selection) => {
            captured.commit(text, selection);
          },
        });
      void (captured.environmentId
        ? adoptHostVoiceDestination(captured.environmentId).then(begin, begin)
        : begin());
    },
    stop: () => globalVoiceSession.stop(),
    dismissError: () => globalVoiceSession.cancel(draft.ownerKey),
    sendQueued: pendingSend !== null,
    sendReady:
      pendingSend !== null &&
      resolvePendingVoiceSend(state.phase, pendingSend.committed) === "fire",
    queueSend: () => globalVoiceSession.queueSend(draft.ownerKey),
    takeQueuedSend: () => globalVoiceSession.takePendingSend(draft.ownerKey),
  };
}
