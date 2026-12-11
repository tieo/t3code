/**
 * What an agent reads when the user answers one of its cards: a leading line naming the question
 * the words settle, then the words exactly as the user gave them. Built on the server from the
 * card as it was when answered, and read back by clients to show the question as a header above
 * the words instead of a line of text.
 */

const CARD_ANSWER_QUESTION_LIMIT = 300;
const CARD_ANSWER_TITLE_LIMIT = 100;

export interface CardAnswerContext {
  readonly question: string;
  readonly openItem?: { readonly id: string; readonly title?: string | undefined } | undefined;
}

const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s+/gu, " ").trim();
  const points = Array.from(flat);
  return points.length <= limit ? flat : `${points.slice(0, limit - 1).join("")}…`;
};

const NOTE_HEAD = "[T3 Code: the user answered this card. Question: ";
const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
const NOTE = new RegExp(
  String.raw`^\[T3 Code: the user answered this card\. Question: (${QUOTED})(?: Open item: (${QUOTED})(?: (${QUOTED}))?)?\]\n\n`,
  "u",
);

/** The line that leads an answer to a card, with the question trimmed to a few hundred characters. */
export function cardAnswerNote(context: CardAnswerContext): string {
  const open =
    context.openItem === undefined
      ? ""
      : ` Open item: ${JSON.stringify(context.openItem.id)}${context.openItem.title === undefined ? "" : ` ${JSON.stringify(clip(context.openItem.title, CARD_ANSWER_TITLE_LIMIT))}`}`;
  return `${NOTE_HEAD}${JSON.stringify(clip(context.question, CARD_ANSWER_QUESTION_LIMIT))}${open}]`;
}

/** The text sent to the card's thread: the note, then the user's words unchanged. */
export function cardAnswerText(context: CardAnswerContext, words: string): string {
  return `${cardAnswerNote(context)}\n\n${words}`;
}

/** Splits a message back into the card it answered and the user's own words, or null for any other text. */
export function parseCardAnswerText(
  text: string,
): { readonly context: CardAnswerContext; readonly words: string } | null {
  const match = NOTE.exec(text);
  if (match === null) return null;
  try {
    const question: unknown = JSON.parse(match[1]!);
    const id: unknown = match[2] === undefined ? undefined : JSON.parse(match[2]);
    const title: unknown = match[3] === undefined ? undefined : JSON.parse(match[3]);
    if (typeof question !== "string") return null;
    return {
      context: {
        question,
        ...(typeof id === "string"
          ? { openItem: { id, ...(typeof title === "string" ? { title } : {}) } }
          : {}),
      },
      words: text.slice(match[0].length),
    };
  } catch {
    // Text that only looks like the note: it is shown as written.
    return null;
  }
}
