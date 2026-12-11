/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const THEME_STORAGE_KEY = "t3code:theme";
const PERSONAL_BASELINE_PREFIX = "t3code:personal-settings-baseline:v1:";

test(
  "A theme chosen in one client is taken by a fresh client of the same environment",
  WEB,
  async ({ t3, app, browser }) => {
    await t3.open();

    // Client A changes its theme the way another tab of it would: storage, then the change event.
    await browser.evaluate((key) => {
      window.localStorage.setItem(key, "dark");
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: "dark" }));
      return null;
    }, THEME_STORAGE_KEY);

    const heldByEnvironment = () =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          const document = yield* client["server.getPersonalSettings"]({});
          return document.entries["theme.theme"]?.value ?? null;
        }).pipe(Effect.scoped),
      );
    await expect.poll(heldByEnvironment, { timeout: 15_000 }).toBe("dark");

    // Client B: a browser profile that has never seen this environment's settings.
    await browser.evaluate(
      ({ key, prefix }) => {
        window.localStorage.removeItem(key);
        for (const stored of Object.keys(window.localStorage)) {
          if (stored.startsWith(prefix)) window.localStorage.removeItem(stored);
        }
        return null;
      },
      { key: THEME_STORAGE_KEY, prefix: PERSONAL_BASELINE_PREFIX },
    );
    await browser.reload();

    await expect
      .poll(() => browser.evaluate((key) => window.localStorage.getItem(key), THEME_STORAGE_KEY), {
        timeout: 15_000,
      })
      .toBe("dark");
    await app.screenshot("fresh-client-takes-the-synced-theme");
  },
);
