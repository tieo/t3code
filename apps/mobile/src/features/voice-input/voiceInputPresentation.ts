import {
  speechModelInstallFraction,
  type SpeechModelInstallProgress,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

type VoiceComposerPresentation = {
  readonly statusLabel: string | null;
};

function installLabel(install: SpeechModelInstallProgress | null, resolve: MessageResolver) {
  if (!install) return null;
  const fraction = speechModelInstallFraction(install);
  return fraction === null
    ? resolve(msg("Preparing the speech model…"))
    : resolve(
        msg`Downloading speech model ${{ percent: Math.min(99, Math.floor(fraction * 100)) }}%`,
      );
}

export function resolveVoiceComposerPresentation(
  state: VoiceInputState,
  resolve: MessageResolver = mSource,
  install: SpeechModelInstallProgress | null = null,
  rawAudio = false,
): VoiceComposerPresentation {
  const installing = installLabel(install, resolve);
  switch (state.phase) {
    case "idle":
      return {
        statusLabel: null,
      };
    case "error":
      return {
        statusLabel: state.error,
      };
    case "preparing":
      return {
        statusLabel: resolve(msg({ context: "voice input status" })`Preparing`),
      };
    case "recording":
      return {
        statusLabel: resolve(msg({ context: "voice input status" })`Recording`),
      };
    case "transcribing":
    case "post-processing":
      return {
        statusLabel: rawAudio
          ? resolve(msg("Saving…"))
          : (installing ?? resolve(msg({ context: "voice input status" })`Transcribing`)),
      };
  }
}

/**
 * A send tapped during dictation waits for the transcript to reach the draft. Any other way out
 * of dictation (cancel, failure, no speech, a stale draft) drops it so the old draft never sends.
 */
export function resolvePendingDictationSend(input: {
  readonly phase: VoiceInputPhase;
  readonly committed: boolean;
  readonly sameOwner: boolean;
}): "wait" | "send" | "clear" {
  if (!input.sameOwner || input.phase === "error") return "clear";
  if (input.phase !== "idle") return "wait";
  return input.committed ? "send" : "clear";
}
