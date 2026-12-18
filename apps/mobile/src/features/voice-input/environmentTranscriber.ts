import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechUpload } from "@t3tools/shared/speech";

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly readM4a?: ((path: string) => Promise<Uint8Array>) | undefined;
  readonly decode: (uri: string) => Promise<Uint8Array>;
  readonly upload: (pcm: SpeechUpload, signal: AbortSignal) => Promise<string>;
  /**
   * Streams a recording to the environment while it is captured, so its words show before the
   * recording ends. Null when this recording or destination cannot stream.
   */
  readonly live?: (
    uri: string,
    signal: AbortSignal,
  ) => Promise<{ readonly finish: (signal: AbortSignal) => Promise<string> } | null>;
}): VoiceTranscriber {
  function check(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    if (!input.canSend()) {
      throw new VoiceTranscriptionError({
        code: "cancelled",
        ...translatableMessage(msg("Your transcription choice changed.")),
      });
    }
  }
  return {
    async prepare({ signal }) {
      check(signal);
      let locale = "auto";
      const ready = input.prepare(signal).then((resolved) => {
        check(signal);
        locale = resolved;
      });
      void ready.catch(() => {});
      let live: { readonly finish: (signal: AbortSignal) => Promise<string> } | null = null;
      return {
        get locale() {
          return locale;
        },
        get streaming() {
          const session = live;
          return session
            ? {
                finish: async ({ signal }: { readonly signal: AbortSignal }) => {
                  const text = await session.finish(signal);
                  check(signal);
                  return text;
                },
              }
            : undefined;
        },
        async start(uri, { signal }) {
          await ready;
          check(signal);
          live = (await input.live?.(uri, signal)) ?? null;
          return null;
        },
        async transcribe(uri, { signal }) {
          await ready;
          check(signal);
          const m4a = uri.endsWith(".m4a") ? input.readM4a : undefined;
          const decoded = await (m4a ?? input.decode)(uri);
          check(signal);
          if (!decoded.length || (!m4a && decoded.length % 2)) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const text = await input.upload(m4a ? { m4a: decoded } : { s16le: decoded }, signal);
          check(signal);
          return text;
        },
      };
    },
  };
}
