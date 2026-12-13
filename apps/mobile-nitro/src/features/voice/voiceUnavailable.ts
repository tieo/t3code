/** Why dictation cannot record; each one keeps the composer microphone, leading to Voice settings. */
export type VoiceUnavailableReason = "destination-unreachable" | "device-unsupported" | "busy";

/**
 * A chosen environment without a transcriber cannot be reached; this device without speech
 * recognition cannot transcribe, once it has answered. Before that answer the state is unknown,
 * so the microphone neither appears nor reports a reason.
 */
export function resolveVoiceUnavailableReason(input: {
  readonly hostReady?: boolean;
  readonly route: { readonly transcriber: unknown } | null;
  readonly localSpeech: "available" | "unavailable" | "unknown";
}): VoiceUnavailableReason | null {
  if (input.route !== null)
    return input.route.transcriber === null ? "destination-unreachable" : null;
  if (input.hostReady) return null;
  return input.localSpeech === "unavailable" ? "device-unsupported" : null;
}
