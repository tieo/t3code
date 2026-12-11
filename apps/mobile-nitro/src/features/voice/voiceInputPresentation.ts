import {
  speechModelInstallFraction,
  type SpeechModelInstallProgress,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";

export type VoiceComposerPresentation = {
  readonly leadingAction: "cancel" | null;
  readonly trailingAction: "mic" | "confirm";
  readonly showsSend: boolean;
  readonly statusKind: "active" | "error" | null;
  readonly statusLabel: string | null;
  readonly confirmationEnabled: boolean;
};

export function formatVoiceElapsed(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  return `${Math.floor(clamped / 60)}:${String(clamped % 60).padStart(2, "0")}`;
}

export function installLabel(install: SpeechModelInstallProgress | null, resolve: MessageResolver) {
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
    case "recording":
      return {
        leadingAction: "cancel",
        trailingAction: "confirm",
        showsSend: false,
        statusKind: "active",
        statusLabel: resolve(msg`Recording ${{ time: formatVoiceElapsed(elapsedSeconds) }}`),
        confirmationEnabled: true,
      };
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
 * What a send tapped during dictation does on a phase change: it runs only once the transcript
 * reached the draft and the session is idle; a cancel or failure drops it.
 */
export function resolvePendingVoiceSend(
  phase: VoiceInputPhase,
  committed: boolean,
): "wait" | "fire" | "clear" {
  switch (phase) {
    case "idle":
      return committed ? "fire" : "clear";
    case "error":
      return "clear";
    case "preparing":
    case "recording":
    case "transcribing":
    case "post-processing":
      return "wait";
  }
}
