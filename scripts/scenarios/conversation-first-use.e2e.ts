/// <reference lib="dom" />
import { expect } from "e2e";
import { test, WEB } from "./t3.ts";

test(
  "Conversation starts recording on a capable host on first use",
  WEB,
  async ({ t3, browser, screen }) => {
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
    const project = await t3.project("Conversation first use");
    const thread = await t3.thread({ project, title: "First conversation", messages: ["First"] });
    await t3.open();
    await expect(screen.getByRole("button", "Assistant")).toBeVisible({ timeout: 45_000 });
    await t3.open(thread);
    expect(
      await browser.evaluate(() => localStorage.getItem("t3code:voice-audio-grant:v1")),
    ).toBeNull();
    const composerLane = () =>
      browser.evaluate(() => {
        const lane = document.querySelector("[data-chat-composer-stack]")?.getBoundingClientRect();
        return lane ? { left: lane.left, right: lane.right } : null;
      });
    await expect(browser.locator("[data-chat-composer-stack]")).toBeVisible();
    const before = await composerLane();
    expect(before).not.toBeNull();
    await screen.getByRole("button", "Conversation mode").tap();
    const toolbar = screen.getByRole("toolbar", "Conversation mode");
    await expect(toolbar.getByRole("status")).toHaveText("Listening");
    const destination = await browser.evaluate(() => {
      const stored = localStorage.getItem("t3code:voice-audio-grant:v1");
      return stored ? JSON.parse(stored).destination.kind : null;
    });
    expect(destination).toBe("environment");
    await expect(browser.locator("[data-conversation-gutter]")).toBeVisible();
    expect(await composerLane()).toEqual(before);
    expect(
      await browser.evaluate(() => {
        const orb = document.querySelector("[data-conversation-gutter]")?.getBoundingClientRect();
        const lane = document.querySelector("[data-chat-composer-stack]")?.getBoundingClientRect();
        return Boolean(orb && lane && orb.left > lane.right);
      }),
    ).toBe(true);
    const composer = screen.getByTestId("composer-editor");
    await composer.tap();
    await composer.pressSequentially("Keep this draft");
    await screen.getByRole("button", "Zen").tap();
    await expect(browser.locator("[data-conversation-zen]")).toBeVisible();
    await expect(toolbar.getByRole("status")).toHaveText("Listening");
    await screen.getByRole("button", "Leave Zen").tap();
    await expect(browser.locator("[data-conversation-gutter]")).toBeVisible();
    await expect(composer).toHaveText("Keep this draft");
    expect(
      await browser.evaluate(() => document.documentElement.dataset.conversationMicStarts ?? null),
    ).toBe("1");
    await browser.setViewport({ width: 390, height: 844 });
    await expect(browser.locator("[data-conversation-gutter]")).toHaveCount(0);
    await expect(toolbar.getByRole("status")).toHaveText("Listening");
    await toolbar.getByRole("button", "Close").tap();
    await expect(toolbar).toHaveCount(0);
    await browser.setViewport({ width: 1862, height: 900 });
    const chatUrl = await browser.url();
    const assistant = screen.getByRole("button", "Assistant");
    await assistant.tap();
    await expect.poll(() => browser.url()).not.toBe(chatUrl);
    const assistantUrl = await browser.url();
    await screen.getByRole("button", "Conversation mode").tap();
    await expect(toolbar.getByRole("status")).toHaveText("Listening");
    await toolbar.getByRole("button", "Close").tap();
    await t3.open(thread);
    await expect(composer).toHaveText("Keep this draft");
    await assistant.tap();
    await expect.poll(() => browser.url()).toBe(assistantUrl);
  },
);

test(
  "Conversation offers a recovery action when transcription is off",
  WEB,
  async ({ t3, browser, screen }) => {
    await browser.addInitScript(() => {
      localStorage.setItem("t3code:voice-audio-grant:v1", JSON.stringify("off"));
    });
    const project = await t3.project("Conversation recovery");
    const thread = await t3.thread({ project, title: "Voice is off", messages: ["First"] });
    await t3.open(thread);
    await screen.getByRole("button", "Conversation mode").tap();
    const toolbar = screen.getByRole("toolbar", "Conversation mode");
    await toolbar.getByRole("button", "Choose where to transcribe. Off").tap();
    await expect(screen.getByRole("group", "Transcribe with")).toBeVisible();
  },
);

test(
  "Conversation waits for a configured destination without asking for retry",
  WEB,
  async ({ t3, browser, screen }) => {
    const statusGate = Promise.withResolvers<void>();
    await browser.route(/\/api\/voice\/status$/, async (route) => {
      await statusGate.promise;
      await route.fulfill({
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
      });
    });
    await browser.addInitScript(() => {
      const environmentId = location.pathname.split("/")[1];
      if (!environmentId || !location.pathname.split("/")[2]) return;
      localStorage.setItem(
        "t3code:voice-audio-grant:v1",
        JSON.stringify({
          id: "cold-conversation-fixture",
          destination: { kind: "environment", environmentId },
        }),
      );
      navigator.mediaDevices.getUserMedia = async () => {
        const context = new AudioContext();
        await context.resume();
        return context.createMediaStreamDestination().stream;
      };
    });
    try {
      const project = await t3.project("Conversation with delayed voice status");
      const thread = await t3.thread({
        project,
        title: "Configured conversation",
        messages: ["First"],
      });
      await t3.open(thread);
      await screen.getByRole("button", "Conversation mode").tap();
      const toolbar = screen.getByRole("toolbar", "Conversation mode");
      await toolbar.getByRole("status").waitFor();
      statusGate.resolve();
      await expect(toolbar.getByRole("status")).toHaveText("Listening");
      await toolbar.getByRole("button", "Close").tap();
      await expect(toolbar).toHaveCount(0);
    } finally {
      statusGate.resolve();
    }
  },
);
