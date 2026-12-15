import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ZenListen } from "./ZenListen";

it.each([320, 720, 1280])(
  "keeps playback reachable at %d px when a card starts at the top",
  async (width) => {
    const voices = vi.spyOn(window.speechSynthesis, "getVoices").mockReturnValue([]);
    try {
      await using screen = await render(
        <article className="relative max-w-full" style={{ width }}>
          <h2>Decision</h2>
          <div className="flex flex-wrap items-center">
            <ZenListen
              id="decision"
              lines={["Read the decision first.", "Then choose an option."]}
            />
          </div>
        </article>,
      );
      const listen = screen.getByRole("button", { name: "Listen" });
      const buttonBounds = listen.element().getBoundingClientRect();
      await listen.click();
      const playback = screen.getByRole("status").element();
      expect(playback.getBoundingClientRect().top).toBeGreaterThanOrEqual(buttonBounds.bottom);
      await expect.element(screen.getByRole("button", { name: "Close" })).toBeVisible();
      await screen.getByRole("button", { name: "Close" }).click();
      await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
    } finally {
      voices.mockRestore();
    }
  },
);
