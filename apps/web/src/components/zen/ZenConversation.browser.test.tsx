import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { readAloudController } from "~/speech/readAloud";
import { render } from "../../../test/render";
import { ZenConversation } from "./ZenConversation";

it.each([320, 720, 1280])(
  "opens a Zen-level player at %d px without hiding the decision",
  async (width) => {
    const start = vi.spyOn(readAloudController, "start").mockResolvedValue();
    const step = vi.fn();
    try {
      await using screen = await render(
        <article className="relative max-w-full" style={{ width }}>
          <h2>Decision</h2>
          <ZenConversation
            cardKey="decision:first"
            lines={["Read the decision first.", "Then choose an option."]}
            optionCount={1}
            canStep
            onStep={step}
          />
        </article>,
      );
      await screen.getByRole("button", { name: "Conversation mode" }).click();
      expect(start).toHaveBeenCalledWith(
        "zen-conversation:decision:first",
        "Read the decision first.\n\nThen choose an option.",
        expect.objectContaining({ provider: "system" }),
      );
      const heading = screen.getByRole("heading", { name: "Decision" }).element();
      const toolbar = screen.getByRole("toolbar", { name: "Conversation mode" }).element();
      expect(toolbar.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        heading.getBoundingClientRect().bottom,
      );
      await screen.getByRole("button", { name: "Next" }).click();
      expect(step).toHaveBeenCalledWith(1);
      await screen.getByRole("button", { name: "Previous" }).click();
      expect(step).toHaveBeenCalledWith(-1);
      await screen.getByRole("button", { name: "Close" }).click();
      await expect
        .element(screen.getByRole("toolbar", { name: "Conversation mode" }))
        .not.toBeInTheDocument();
    } finally {
      start.mockRestore();
    }
  },
);
