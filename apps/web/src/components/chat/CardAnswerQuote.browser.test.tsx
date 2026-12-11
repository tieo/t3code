import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { CardAnswerQuote } from "./CardAnswerQuote";

const question = `${"Should the pilot rename wait for the release? ".repeat(7)}`.slice(0, 300);
const title = "A very long request title without any break ".repeat(4).trim();

describe("CardAnswerQuote", () => {
  it("shows the question and the open item it belongs to", async () => {
    await using screen = await render(
      <CardAnswerQuote
        context={{
          question: "May T3 stop for the rename?",
          openItem: { id: "open-item:1", title: "Pilot rename" },
        }}
      />,
    );
    await expect.element(screen.getByText("May T3 stop for the rename?")).toBeVisible();
    await expect.element(screen.getByText("Pilot rename")).toBeVisible();
  });

  it.each([412, 960])("stays inside a %ipx bubble with a 300 character question", async (width) => {
    const container = document.createElement("div");
    container.style.width = `${width === 412 ? 412 - 48 : 600}px`;
    await using screen = await render(
      <CardAnswerQuote context={{ question, openItem: { id: "open-item:1", title } }} />,
      { container },
    );
    const quote = container.querySelector<HTMLElement>("[data-card-answer-quote]")!;
    expect(quote.scrollWidth).toBeLessThanOrEqual(quote.clientWidth);
    for (const part of quote.querySelectorAll<HTMLElement>("span, blockquote")) {
      expect(part.getBoundingClientRect().right).toBeLessThanOrEqual(
        quote.getBoundingClientRect().right + 0.5,
      );
    }
    expect(screen.container).toBe(container);
  });
});
