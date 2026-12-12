/// <reference lib="dom" />
import { expect } from "e2e";
import { test, WEB } from "./t3.ts";

test(
  "Editing a session keeps the composer and updates the normal conversation",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Edit a session", messages: ["first"] });
    await t3.open(thread);
    await screen.getByText("first fixture turn complete").waitFor({ timeout: 90_000 });
    const composer = screen.getByRole("textbox");
    await composer.fill("Continue from here");
    await screen.getByRole("button", "Edit session", { exact: true }).tap();
    const row = browser.locator('[data-row-uuid][data-kind="user"]').first();
    await row.hover();
    await row.getByRole("button", "Edit", { exact: true }).tap();
    await screen.getByRole("textbox", "Edit", { exact: true }).fill("A revised request");
    await app.screenshot("inline-edit");
    await screen.getByRole("button", "Save", { exact: true }).tap();
    await screen.getByRole("button", "Changes", { exact: true }).tap();
    await app.screenshot("review-changes");
    expect(
      await browser.evaluate(() => {
        const panel = document.querySelector('[data-testid="editor-side-panel"]');
        const composer = document.querySelector("[data-chat-composer-overlay]");
        return Boolean(
          panel &&
          composer &&
          panel.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top + 1,
        );
      }),
    ).toBe(true);
    await screen.getByRole("button", "Apply", { exact: true }).tap();
    await browser.locator('[data-testid="changes-bar"]').waitFor({ state: "hidden" });
    await screen.getByRole("button", "Edit session", { exact: true }).tap();
    await screen.getByText("A revised request").waitFor();
    expect(
      await browser.evaluate(() => document.querySelector('[contenteditable="true"]')?.textContent),
    ).toContain("Continue from here");
    await app.screenshot("normal-chat-after-edit");
    await screen.getByRole("button", "Edit session", { exact: true }).tap();
    const changes = screen.getByRole("button", "Changes", { exact: true });
    const editorPanel = browser.locator('[data-testid="editor-side-panel"]');
    if (!(await editorPanel.isVisible())) await changes.tap();
    await editorPanel.getByRole("button", "Put back", { exact: true }).first().tap();
    await browser
      .locator('[data-row-uuid][data-kind="user"]')
      .getByText("first", { exact: true })
      .waitFor();
  },
);
