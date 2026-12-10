// The session editor rewrites a Claude transcript while a live Claude process may still hold the
// old conversation. The editor marks the native thread here; the Claude adapter's next turn
// replaces its process with one that resumes from the changed file.
const edited = new Set<string>();

export const markTranscriptEdited = (nativeThreadId: string): void => {
  edited.add(nativeThreadId);
};

export const consumeTranscriptEdited = (nativeThreadId: string): boolean =>
  edited.delete(nativeThreadId);
