import {
  createVoiceValueStore,
  type SpeechModelInstallProgress,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechStreamText } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

/** The environment installing its transcription model for the running dictation. */
export const speechInstallStore = createVoiceValueStore<SpeechModelInstallProgress | null>(null);

/** Words the environment heard so far in the running dictation, before it is finished. */
export const speechPreviewStore = createVoiceValueStore<SpeechStreamText | null>(null);

export function useSpeechInstallProgress(): SpeechModelInstallProgress | null {
  return useSyncExternalStore(speechInstallStore.subscribe, speechInstallStore.get);
}

export function useSpeechPreview(): SpeechStreamText | null {
  return useSyncExternalStore(speechPreviewStore.subscribe, speechPreviewStore.get);
}
