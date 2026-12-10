import type { ThreadDigest, ZenDigestPart } from "@t3tools/contracts";

export interface ZenDigestView {
  /** The part the card leads with: the one thing to know. */
  readonly lead: ZenDigestPart;
  /** His message the lead answers, quoted beside it. */
  readonly asked: { readonly messageId: string; readonly text: string } | null;
  /** The lead's evidence, shown as it is (a table stays a table). */
  readonly focus: string | null;
  /** Further answers, one line each. */
  readonly more: ReadonlyArray<ZenDigestPart>;
  /** What the work does now, as a quiet line; never shown as an answer. */
  readonly state: ZenDigestPart | null;
}

/**
 * The parts of a ready digest as the card shows them. A digest that is pending, failed or holds
 * only state has no view: the card then shows the message's first line with an unknown mark.
 */
export function zenDigestView(
  digest: ThreadDigest | null,
  userText: (messageId: string) => string | null,
): ZenDigestView | null {
  if (digest === null || digest.status !== "ready") return null;
  const lead = digest.parts.find((part) => part.kind !== "state");
  if (lead === undefined) return null;
  const ask =
    lead.answers === null ? undefined : digest.asks.find((entry) => entry.id === lead.answers);
  const text = ask === undefined ? null : userText(ask.messageId);
  return {
    lead,
    asked: ask === undefined || text === null ? null : { messageId: ask.messageId, text },
    focus:
      lead.focus === null
        ? null
        : (digest.blocks.find((block) => block.id === lead.focus)?.text ?? null),
    more: digest.parts.filter((part) => part !== lead && part.kind !== "state"),
    state: digest.parts.find((part) => part.kind === "state") ?? null,
  };
}

/** The first non-empty line of a message, for a card whose digest is not known. */
export function zenFirstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}
