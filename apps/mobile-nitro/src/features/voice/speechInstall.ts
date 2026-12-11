import {
  createSpeechModelInstallStore,
  type SpeechModelInstallProgress,
} from "@t3tools/client-runtime/voice-input";
import { useSyncExternalStore } from "react";

/** The environment installing its transcription model for the running dictation. */
export const speechInstallStore = createSpeechModelInstallStore();

export function useSpeechInstallProgress(): SpeechModelInstallProgress | null {
  return useSyncExternalStore(speechInstallStore.subscribe, speechInstallStore.get);
}
