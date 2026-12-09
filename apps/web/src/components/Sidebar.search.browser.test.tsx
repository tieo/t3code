import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import * as primaryAuth from "~/environments/primary/auth";
import { getRouter } from "~/router";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const first = threadWithHistory("search-first", 1);
const second = threadWithHistory("search-second", 1);

// One test per behavior: each walk through the sidebar takes several seconds in a loaded
// browser, and the project timeout is per test.
async function mountSidebar() {
  const environment = installFakeEnvironment([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });
  useSearchQueryHistoryStore.getState().clear();
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${second.id}`] }),
  );
  await router.load();
  // AppRoot owns the application router.
  const screen = await render(<AppRoot router={router} />, { router: false });
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  return {
    router,
    screen,
    search: screen.getByRole("combobox", { name: "Search threads" }),
    results: screen.getByRole("listbox", { name: "Thread search results" }),
    recent: screen.getByRole("button", { name: "Recent searches" }),
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      auth.mockRestore();
      environment[Symbol.dispose]();
    },
  };
}

it("keeps the search query and results after opening a result", async () => {
  await using app = await mountSidebar();
  const { router, search, results } = app;
  await userEvent.fill(search, "search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await expect.element(search).toHaveValue("search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);
});

it("reopens and clears recent searches", async () => {
  await using app = await mountSidebar();
  const { screen, search, results, recent } = app;
  useSearchQueryHistoryStore.getState().remember("search-");
  await userEvent.fill(search, "no matching thread");
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await recent.click();
  await expect
    .element(page.getByRole("menuitem", { name: "no matching thread", exact: true }))
    .toBeVisible();
  await page.getByRole("menuitem", { name: "search-", exact: true }).click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toHaveFocus();
  await expect.element(results.getByRole("option")).toHaveLength(2);
  await screen.getByRole("button", { name: "Clear thread search" }).click();
  await recent.click();
  await expect
    .element(page.getByRole("menuitem", { name: "search-", exact: true }))
    .toHaveLength(1);
  await page.getByRole("menuitem", { name: "search-", exact: true }).click();
  await recent.click();
  await page.getByRole("menuitem", { name: "Clear search history" }).click();
  await expect.element(search).toHaveValue("");
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(recent).not.toBeInTheDocument();
});

it("follows other tabs and keeps searches in memory when storage is full", async () => {
  await using app = await mountSidebar();
  const { router, search, results, recent } = app;
  const storageKey = "t3code:thread-search-history:v1";
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await userEvent.fill(search, "current tab");
  await userEvent.keyboard("{Escape}");
  await recent.click();
  await expect
    .element(page.getByRole("menuitem", { name: "other tab", exact: true }))
    .toBeVisible();
  await page.getByRole("menuitem", { name: "current tab", exact: true }).click();
  localStorage.removeItem(storageKey);
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, storageArea: localStorage }));
  await expect.element(recent).not.toBeInTheDocument();

  const setItem = Storage.prototype.setItem;
  using _quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === storageKey) throw new DOMException("Storage is full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  await userEvent.fill(search, "search-");
  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await userEvent.fill(search, "session only");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await recent.click();
  await expect.element(page.getByRole("menuitem", { name: "search-", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "session only", exact: true }))
    .toBeVisible();
  await page.getByRole("menuitem", { name: "Clear search history" }).click();
  await expect.element(recent).not.toBeInTheDocument();
});
