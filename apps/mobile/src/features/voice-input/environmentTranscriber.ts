import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";

export function createEnvironmentTranscriber(input: {
  readonly canSend: () => boolean;
  readonly prepare: (signal: AbortSignal) => Promise<string>;
  readonly decode: (uri: string) => Promise<Uint8Array>;
  readonly upload: (pcm: Uint8Array, signal: AbortSignal) => Promise<string>;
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
        message: m(msg("Your transcription choice changed.")),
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
          const decoded = await input.decode(uri);
          check(signal);
          if (!decoded.length || decoded.length % 2) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              message: m(msg("This recording couldn’t be read. Try recording again.")),
            });
          }
          const samples =
            decoded.byteOffset % 2 === 0
              ? new Int16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength / 2)
              : new Int16Array(Uint8Array.from(decoded).buffer);
          const pcm = new Float32Array(samples.length);
          for (let i = 0; i < samples.length; i++) pcm[i] = samples[i]! / 32768;
          const text = await input.upload(new Uint8Array(pcm.buffer), signal);
          check(signal);
          return text;
        },
      };
    },
  };
}
