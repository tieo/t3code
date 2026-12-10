import type { ThreadDigest } from "@t3tools/contracts";

export interface ZenSessionSummary {
  /** What the session did or decides, from its digest; null when none is known. */
  readonly headline: string | null;
  /** What it does now, as its source words it; null when unknown. */
  readonly state: string | null;
}

/**
 * What a session shows in the picker and its live view: the headline of its digest and its
 * state, from the digest's state line or else the run's own status. Nothing is guessed: a
 * session with neither is unknown.
 */
export function zenSessionSummary(
  digest: ThreadDigest | undefined,
  runStatus: string | null,
): ZenSessionSummary {
  if (digest === undefined || digest.status !== "ready")
    return { headline: null, state: runStatus };
  const lead = digest.parts.find((part) => part.kind !== "state");
  const state = digest.parts.find((part) => part.kind === "state");
  return {
    headline: digest.title ?? lead?.headline ?? null,
    state: state?.headline ?? runStatus,
  };
}
