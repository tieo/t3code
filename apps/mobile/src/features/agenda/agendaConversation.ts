import type { AgendaCallFailure } from "@t3tools/client-runtime/state/agenda-stage-v3";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";

export type AgendaConversationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly cause: AgendaCallFailure; readonly words: string };

/**
 * Opens the assistant's spoken conversation. The microphone comes first; the call itself needs
 * a conversation service, which no server this client talks to offers yet, so it reports that in
 * its own words rather than showing a call that is not running.
 */
export async function startAgendaConversation(): Promise<AgendaConversationResult> {
  const current = await getRecordingPermissionsAsync();
  const permission = current.granted ? current : await requestRecordingPermissionsAsync();
  if (!permission.granted) {
    return { ok: false, cause: "mic_denied", words: "Microphone access is off" };
  }
  return {
    ok: false,
    cause: "voice_unavailable",
    words: "The assistant's voice call is not offered by this server",
  };
}
