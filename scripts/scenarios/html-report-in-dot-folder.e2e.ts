import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "An explicitly opened HTML report in a dot-prefixed folder renders its contents",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await browser.setViewport({ width: 1440, height: 900 });
    const project = await t3.project("demo", {
      ".reports/report.html": "<!doctype html><html><body><h1>Quarterly report</h1></body></html>",
    });
    const thread = await t3.thread({ project, title: "Review report", messages: ["Start"] });
    await t3.open(thread);
    await expect(screen.getByText("fixture turn complete", { exact: false })).toBeVisible();

    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("report.html");
    await expect(screen.getByRole("option", "report.html", { exact: false })).toBeVisible();
    await browser.keyboard.press("Enter");
    await expect(screen.getByPlaceholder("Search files…")).not.toBeVisible();

    const report = browser.frameLocator('iframe[title=".reports/report.html"]');
    try {
      await expect(report.locator("body")).toContainText("Quarterly report");
      const toolbarsVisible = () =>
        browser.evaluate(() =>
          ["[data-right-panel-tabbar]", "[data-surface-subheader]"].map((selector) =>
            Boolean(document.querySelector(selector)?.getClientRects().length),
          ),
        );
      const explorer = screen.getByRole("complementary", "File explorer");
      await expect(explorer).toBeVisible();
      await expect.poll(toolbarsVisible).toEqual([true, true]);

      await screen.getByRole("button", "Maximize panel").tap();
      await expect.poll(toolbarsVisible).toEqual([false, false]);
      await expect(explorer).not.toBeVisible();
      await expect
        .poll(() =>
          browser.evaluate(() => {
            const frame = document.querySelector('iframe[title=".reports/report.html"]');
            if (!frame) return null;
            const { x, y, width, height } = frame.getBoundingClientRect();
            return [x, y, width, height];
          }),
        )
        .toEqual([0, 0, 1440, 900]);
      await expect(report.locator("body")).toContainText("Quarterly report");
      const restore = screen.getByRole("button", "Restore panel size");
      await expect(restore).toBeVisible();
      await app.screenshot("report-preview-maximized");

      await restore.tap();
      await expect(explorer).toBeVisible();
      await expect.poll(toolbarsVisible).toEqual([true, true]);
      await expect(report.locator("body")).toContainText("Quarterly report");
    } finally {
      await app.screenshot("report-preview");
    }
  },
);
