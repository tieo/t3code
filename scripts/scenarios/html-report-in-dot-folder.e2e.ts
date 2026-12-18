import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "An explicitly opened HTML report in a dot-prefixed folder renders its contents",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await browser.setViewport({ width: 1440, height: 900 });
    const project = await t3.project("demo", {
      ".reports/report.html":
        '<!doctype html><html><body style="background:#e0eefa"><h1>Quarterly report</h1></body></html>',
    });
    const thread = await t3.thread({
      project,
      title: "Review report",
      messages: ["Open [report.html](./.reports/report.html)"],
    });
    await t3.open(thread);
    const message = screen.getByRole("button", /^Agent Open/);
    await message.waitFor({ timeout: 60_000 });
    await message.tap();
    await screen.getByRole("link", /^report\.html/).tap();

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

      await expect
        .poll(() =>
          browser.evaluate(() => {
            const bar = document.querySelector("[data-right-panel-tabbar]");
            const tabs = bar?.querySelector("[data-right-panel-tab-list]");
            const maximize = bar?.querySelector('[aria-label="Maximize panel"]');
            if (!tabs || !maximize) return false;
            return tabs.getBoundingClientRect().right <= maximize.getBoundingClientRect().left;
          }),
        )
        .toBe(true);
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
      await screen.getByRole("button", "Open file in preview browser").tap();
      const address = screen.getByRole("textbox", "Search or enter URL");
      await expect(address).toBeVisible();
      const canvasBounds = () =>
        browser.evaluate(() => {
          const canvas = document.querySelector("[data-server-browser-surface] canvas");
          if (!canvas) return null;
          const { x, y, width, height } = canvas.getBoundingClientRect();
          return [x, y, width, height];
        });
      const reportPainted = () =>
        browser.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>(
            "[data-server-browser-surface] canvas",
          );
          const pixel = canvas?.getContext("2d")?.getImageData(5, 5, 1, 1).data;
          if (!pixel) return false;
          return [224, 238, 250].every((channel, index) => Math.abs(pixel[index]! - channel) <= 5);
        });
      await expect.poll(reportPainted, { timeout: 45_000 }).toBe(true);
      await expect(screen.getByRole("button", "Refresh", { exact: true })).toBeVisible();
      const browserSplit = await canvasBounds();

      await address.hover();
      await screen.getByRole("button", "Open in system browser").hover();
      await expect(browser.locator('[data-slot="tooltip-viewport"]')).toContainText(
        "Open in system browser",
      );
      await expect
        .poll(() =>
          browser.evaluate(() => {
            const maximize = document.querySelector(
              '[data-right-panel-tabbar] [aria-label="Maximize panel"]',
            );
            if (!maximize) return false;
            const { x, y, width, height } = maximize.getBoundingClientRect();
            const top = document.elementFromPoint(x + width / 2, y + height / 2);
            return top !== null && maximize.contains(top);
          }),
        )
        .toBe(true);

      await screen.getByRole("button", "Maximize panel").tap();
      await expect.poll(canvasBounds).toEqual([0, 0, 1440, 900]);
      await expect(address).not.toBeVisible();
      await expect.poll(reportPainted, { timeout: 45_000 }).toBe(true);
      await app.screenshot("preview-browser-maximized");

      await screen.getByRole("button", "Restore panel size").tap();
      await expect(address).toBeVisible();
      await expect.poll(canvasBounds).toEqual(browserSplit);
      await expect.poll(reportPainted).toBe(true);
    } finally {
      await app.screenshot("report-preview");
    }
  },
);
