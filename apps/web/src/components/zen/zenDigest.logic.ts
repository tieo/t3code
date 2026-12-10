import type { ThreadDigest, ZenDigestPart } from "@t3tools/contracts";

import { zenDedupeUrls } from "./zenDigestLinks";

/** One choice of a digest question: his pick sends its label as his reply. */
export interface ZenDigestChoice {
  readonly label: string;
  readonly detail: string | null;
  readonly recommended: boolean;
  /** The listing behind the choice; opens on its own button and never picks it. */
  readonly url?: string | undefined;
}

/** A question the agent put to him in its message, as the digest cut it. */
export interface ZenDigestQuestion {
  readonly id: string;
  readonly ask: string;
  /** One or two words for "Next: ..." while another question follows. */
  readonly short: string;
  /** What this question is for, from its own request or earlier choice; null when none. */
  readonly purpose: string | null;
  readonly facts: ReadonlyArray<{
    readonly label: string;
    readonly value: string;
    readonly url?: string | undefined;
  }>;
  readonly choices: ReadonlyArray<ZenDigestChoice>;
}

/**
 * The questions of a ready digest that carry their own ask and choices. A digest made before v3,
 * or whose question has no choices, gives none and the card shows its headline instead.
 */
export function zenDigestQuestions(digest: ThreadDigest | null): ReadonlyArray<ZenDigestQuestion> {
  if (digest === null || digest.status !== "ready") return [];
  return zenDedupeUrls(digest.parts).flatMap((part, index) => {
    const ask = part.ask?.trim() ?? "";
    const options = part.options ?? [];
    if (part.kind !== "question" || ask.length === 0 || options.length === 0) return [];
    const short = part.short?.trim() ?? "";
    return [
      {
        id: `digest-${index}`,
        ask,
        short: short.length > 0 ? short : part.topic.split(/\s+/).slice(0, 2).join(" "),
        purpose: part.for?.trim() ? part.for.trim() : null,
        facts: part.facts,
        choices: options.map((option) => ({
          label: option.label,
          detail: option.detail,
          recommended: option.recommended,
          ...(option.url === undefined ? {} : { url: option.url }),
        })),
      },
    ];
  });
}

/** What his picks send as one reply: the label alone for one question, ask and label for several. */
export function zenDigestReply(
  questions: ReadonlyArray<ZenDigestQuestion>,
  picks: Readonly<Record<string, string>>,
): string {
  if (questions.length === 1) return picks[questions[0]!.id] ?? "";
  return questions.map((question) => `${question.ask} ${picks[question.id] ?? ""}`).join("\n");
}

export interface ZenDigestView {
  /** The card this answer is about, shown above it; null unless it answers a follow-up. */
  readonly followUpOf: NonNullable<ThreadDigest["followUpOf"]> | null;
  /** What a card without a question is for, quiet above its title; null when none. */
  readonly context: string | null;
  /** The card's title: what it decides or the one thing to know. */
  readonly title: string;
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
  const parts = zenDedupeUrls(digest.parts);
  const lead = parts.find((part) => part.kind !== "state");
  if (lead === undefined) return null;
  const ask =
    lead.answers === null ? undefined : digest.asks.find((entry) => entry.id === lead.answers);
  const text = ask === undefined ? null : userText(ask.messageId);
  return {
    followUpOf: digest.followUpOf ?? null,
    context: digest.context?.trim() ? digest.context.trim() : null,
    title: digest.title ?? lead.headline,
    lead,
    asked: ask === undefined || text === null ? null : { messageId: ask.messageId, text },
    focus:
      lead.focus === null
        ? null
        : (digest.blocks.find((block) => block.id === lead.focus)?.text ?? null),
    more: parts.filter((part) => part !== lead && part.kind !== "state"),
    state: parts.find((part) => part.kind === "state") ?? null,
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
