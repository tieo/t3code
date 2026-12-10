import type { ThreadDigest } from "@t3tools/contracts";

export interface ZenRunFailureCard {
  readonly kind: "providerError" | "interrupted";
  /** The card offers a way to the thread: an interrupted run needs a look there. */
  readonly openThread: boolean;
  /** The provider's raw message, for the full-message view only; never on the card. */
  readonly rawMessage: string | null;
}

/**
 * What a card says for a run that failed. A usage limit is no card (the thread is paused and
 * resumes by itself), and a digest the model failed carries no run failure: both give none.
 */
export function zenRunFailureCard(digest: ThreadDigest | null): ZenRunFailureCard | null {
  const failure = digest?.runFailure;
  if (digest?.status !== "failed" || failure === undefined || failure.kind === "usageLimit")
    return null;
  return {
    kind: failure.kind,
    openThread: failure.kind === "interrupted",
    rawMessage: failure.message ?? null,
  };
}
