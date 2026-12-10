import type { ThreadDigestStatus } from "@t3tools/contracts";

import { zenFirstLine } from "./zenDigest.logic";

/** A message this short needs no summary: the server's gate skips it, and so does the card. */
const SHORT_MESSAGE = 400;

export type ZenCardWords =
  | { readonly mode: "plain"; readonly text: string }
  | { readonly mode: "unknown"; readonly line: string }
  | { readonly mode: "pending"; readonly line: string };

/**
 * What a card without a digest to show says. A skipped digest, or none for a short message, is
 * the message itself, plain. The first line with a mark is for a digest that failed (unknown) or
 * is still being made (pending), and for a long message with none.
 */
export function zenCardWords(status: ThreadDigestStatus | null, text: string): ZenCardWords {
  if (status === "skipped" || (status === null && text.length <= SHORT_MESSAGE))
    return { mode: "plain", text };
  const line = zenFirstLine(text);
  return status === "pending" ? { mode: "pending", line } : { mode: "unknown", line };
}
