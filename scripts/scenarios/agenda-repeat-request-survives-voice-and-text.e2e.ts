/// <reference lib="dom" />
import { expect } from "e2e";
import { test, WEB } from "./t3.ts";

// Live replay of the dropped-repeat failure; item dedupe needs a pack
// and real model, so it stays unit-tested (assistantShadow.test.ts).
test(
  "Repeated text request, voice starts, and Agenda panel opens on the thread",
  WEB,
  async ({ app, t3, browser, screen }) => {
    await browser.setViewport({ width: 1862, height: 900 });
    await browser.route(/\/api\/voice\/status$/, (route) =>
      route.fulfill({
        json: {
          supported: true,
          state: "ready",
          modelId: "scenario-speech",
          model: "Scenario speech",
          size: 1024,
          supportsStreaming: false,
          supportsTranslation: false,
          acceleration: "cpu",
          benchmarkTier: "cpu",
          modelUnloadTimeout: "never",
          gpuDevices: [],
        },
      }),
    );
    await browser.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const page = document.documentElement.dataset;
        page.conversationMicStarts = String(Number(page.conversationMicStarts ?? 0) + 1);
        const context = new AudioContext();
        await context.resume();
        return context.createMediaStreamDestination().stream;
      };
    });
    const request = "Please fix the sidebar scroll on mobile.";
    const project = await t3.project("Agenda replay");
    const thread = await t3.thread({
      project,
      title: "Repeated request",
      messages: [request, request],
    });
    await t3.open(thread);
    await expect(screen.getByTestId("composer-editor")).toBeVisible({ timeout: 180_000 });

    // Voice leg: Conversation mode starts listening on a capable host.
    await screen.getByRole("button", "Conversation mode").tap();
    const toolbar = screen.getByRole("toolbar", "Conversation mode");
    await expect(toolbar.getByRole("status")).toHaveText("Listening");
    await toolbar.getByRole("button", "Close").tap();
    await expect(toolbar).toHaveCount(0);

    // Text/Agenda leg: the panel opens on the thread that received the
    // repeated request (empty here: no pack or model in a scenario home).
    await screen.getByRole("button", "Agenda").tap();
    const panel = browser.locator("[data-agenda-panel]");
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading", "Agenda")).toBeVisible();
    await app.screenshot("agenda-panel-on-repeated-request-thread");
  },
);
