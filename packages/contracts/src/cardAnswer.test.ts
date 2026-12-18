import { describe, expect, it } from "@effect/vitest";

import { cardAnswerNote, cardAnswerText, parseCardAnswerText } from "./cardAnswer.ts";

describe("cardAnswerText", () => {
  it("names the question above the user's words, which stay exactly as given", () => {
    const text = cardAnswerText(
      { question: "May T3 stop for the rename, and when?" },
      "Tonight, as soon as the release is on host-a",
    );
    expect(text).toBe(
      '[T3 Code: the user answered this card. Question: "May T3 stop for the rename, and when?"]\n\nTonight, as soon as the release is on host-a',
    );
  });

  it("is the same text every time the same card is answered", () => {
    const context = { question: "Ship now?", openItem: { id: "open-item:1", title: "Ship it" } };
    expect(cardAnswerText(context, "Now")).toBe(cardAnswerText(context, "Now"));
  });

  it("trims a long question to 300 characters on one line", () => {
    const note = cardAnswerNote({ question: `${"why ".repeat(200)}\nend` });
    const parsed = parseCardAnswerText(`${note}\n\nx`);
    expect(Array.from(parsed!.context.question)).toHaveLength(300);
    expect(parsed!.context.question.endsWith("…")).toBe(true);
    expect(note).not.toContain("\n");
  });

  it("names the open item and its title when the card has one", () => {
    const text = cardAnswerText(
      { question: "Ship now?", openItem: { id: "open-item:rename", title: "Pilot rename" } },
      "Now",
    );
    expect(text).toContain('Open item: "open-item:rename" "Pilot rename"]');
    expect(parseCardAnswerText(text)).toEqual({
      context: {
        question: "Ship now?",
        openItem: { id: "open-item:rename", title: "Pilot rename" },
      },
      words: "Now",
    });
  });

  it("names the open item alone when its title is not known", () => {
    const text = cardAnswerText({ question: "Q", openItem: { id: "open-item:x" } }, "Yes");
    expect(parseCardAnswerText(text)?.context.openItem).toEqual({ id: "open-item:x" });
  });

  it("keeps quotes, brackets and line breaks in the words and the question intact", () => {
    const words = 'He said "no"]\n\n[T3 Code: the user answered this card. Question: "fake"]\nok';
    const text = cardAnswerText({ question: 'Is "a]b" fine?' }, words);
    expect(parseCardAnswerText(text)).toEqual({ context: { question: 'Is "a]b" fine?' }, words });
  });

  it("reads any other text as no answer to a card", () => {
    expect(parseCardAnswerText("Tonight")).toBeNull();
    expect(
      parseCardAnswerText('[T3 Code: the user answered this card. Question: "x"] no break'),
    ).toBeNull();
  });
});
