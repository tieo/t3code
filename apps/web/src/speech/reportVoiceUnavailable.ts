import * as Effect from "effect/Effect";

import { runtime } from "../lib/runtime";

let lastReported: string | null = null;

/**
 * Sends why voice input cannot record to the primary environment's trace log, once per change
 * across every mounted editor, so a missing microphone can be read from the server afterwards.
 */
export function reportVoiceUnavailable(reason: string | null, environmentId: string | null): void {
  const key = reason === null ? null : `${reason}:${environmentId ?? ""}`;
  if (key === lastReported) return;
  lastReported = key;
  if (reason === null) return;
  runtime.runFork(
    Effect.logWarning("Voice input is unavailable", { reason, environmentId }).pipe(
      Effect.withSpan("web.voiceInput.unavailable", {
        attributes: { "voice.unavailable.reason": reason, "voice.environment_id": environmentId },
      }),
    ),
  );
}
