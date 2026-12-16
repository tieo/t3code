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
    for (const width of [390, 726, 1440]) {
      await browser.setViewport({ width, height: 900 });
      expect(
        await browser.evaluate(() => {
          const header = document.querySelector("[data-chat-header]");
          if (!header) return [];
          return ["Edit session", "Catch up"].map((label) => {
            const button = header.querySelector(`button[aria-label="${label}"]`);
            if (!button) return false;
            const rect = button.getBoundingClientRect();
            const top = document.elementFromPoint(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2,
            );
            return button.contains(top);
          });
        }),
      ).toEqual([true, true]);
    }
    const composer = browser.locator('[data-testid="composer-editor"]');
    await composer.fill("Continue from here");
    await screen.getByRole("button", "Edit session", { exact: true }).tap();
    const row = browser.locator('[data-row-uuid][data-kind="user"]').first();
    await row.hover();
    await row.getByRole("button", "Edit", { exact: true }).tap();
    await screen.getByRole("textbox", "Edit", { exact: true }).fill("A revised request");
    await app.screenshot("inline-edit");
    await screen.getByRole("button", "Save", { exact: true }).tap();
    await screen.getByRole("button", "Changes", { exact: true }).tap();
    await expect(screen.getByTestId("editor-review")).toBeVisible();
    await app.screenshot("review-changes");
    for (const width of [390, 726, 1440]) {
      await browser.setViewport({ width, height: 900 });
      const room = await browser.evaluate(() => {
        const panel = document.querySelector('[data-testid="editor-tools"]');
        const composer = document.querySelector("[data-chat-composer-overlay]");
        return panel && composer
          ? composer.getBoundingClientRect().top - panel.getBoundingClientRect().bottom
          : null;
      });
      expect(room).not.toBeNull();
      expect(room ?? -2).toBeGreaterThanOrEqual(-1);
    }
    await screen.getByRole("button", "Apply", { exact: true }).tap();
    await browser.locator('[data-testid="changes-bar"]').waitFor({ state: "hidden" });
    await screen.getByRole("button", "Edit session", { exact: true }).tap();
    await screen.getByText("A revised request").waitFor();
    await expect(composer).toHaveText("Continue from here");
    await app.screenshot("normal-chat-after-edit");
    await screen.getByRole("button", "Edit session", { exact: true }).tap();
    await screen.getByRole("button", "History", { exact: true }).tap();
    await screen.getByRole("button", "Put back", { exact: true }).first().tap();
    await browser
      .locator('[data-row-uuid][data-kind="user"]')
      .getByText("first", { exact: true })
      .waitFor();
  },
);
