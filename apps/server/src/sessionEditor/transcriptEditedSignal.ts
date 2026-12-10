// The session editor rewrites a Claude transcript while a live Claude process may still hold the
// old conversation. The editor marks the native thread here; the Claude adapter's next turn
// replaces its process with one that resumes from the changed file.
import * as Effect from "effect/Effect";

const edited = new Set<string>();

export const markTranscriptEdited = (nativeThreadId: string): void => {
  edited.add(nativeThreadId);
};

export const consumeTranscriptEdited = (nativeThreadId: string): boolean =>
  edited.delete(nativeThreadId);

// A live Claude process that runs background work or holds a scheduled wakeup is kept, so a
// rewrite would never reach it. Adapters register a probe that tells the editor.
type LiveWorkProbe = (nativeThreadId: string) => Effect.Effect<boolean>;
const probes = new Set<LiveWorkProbe>();

export const registerLiveWorkProbe = (probe: LiveWorkProbe): (() => void) => {
  probes.add(probe);
  return () => void probes.delete(probe);
};

export const liveWorkOf = (nativeThreadId: string): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    for (const probe of probes) {
      if (yield* probe(nativeThreadId)) return true;
    }
    return false;
  });
