import {
  speechModelInstallFraction,
  type SpeechModelInstallProgress,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export type VoiceComposerPresentation = {
  readonly leadingAction: "cancel" | null;
  readonly trailingAction: "mic" | "confirm";
  readonly showsSend: boolean;
  readonly statusKind: "active" | "error" | null;
  readonly statusLabel: string | null;
  readonly confirmationEnabled: boolean;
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
  elapsedSeconds: number,
  resolve: MessageResolver = m,
  install: SpeechModelInstallProgress | null = null,
): VoiceComposerPresentation {
  const installing = installLabel(install, resolve);
  switch (state.phase) {
    case "idle":
      return {
        leadingAction: null,
        trailingAction: "mic",
        showsSend: true,
        statusKind: null,
        statusLabel: null,
        confirmationEnabled: false,
      };
    case "error":
      return {
        leadingAction: null,
        trailingAction: "mic",
        showsSend: true,
        statusKind: "error",
        statusLabel: state.error,
        confirmationEnabled: false,
      };
    case "preparing":
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel: resolve(msg({ context: "voice input status" })`Preparing`),
        confirmationEnabled: false,
      };
    case "recording": {
      const seconds = Math.max(0, Math.floor(elapsedSeconds));
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel: resolve(
          msg`Recording ${{ time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` }}`,
        ),
        confirmationEnabled: true,
      };
    }
    case "transcribing":
    case "post-processing":
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel: installing ?? resolve(msg({ context: "voice input status" })`Transcribing`),
        confirmationEnabled: false,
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
