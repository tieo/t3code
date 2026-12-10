import { describe, expect, it } from "vite-plus/test";

import { planPersonalSettingsSync, planMobileSettings } from "./personalSettingsSync.ts";

const keys = ["theme.theme", "client.chatWidth"];
const defaults = { "theme.theme": "system", "client.chatWidth": "normal" };

describe("planPersonalSettingsSync", () => {
  it("takes the environment's value on a key's first sync", () => {
    const plan = planPersonalSettingsSync({
      keys,
      local: { "theme.theme": "system", "client.chatWidth": "normal" },
      remote: { "theme.theme": "tundra" },
      baseline: {},
      defaults,
    });
    expect(plan.apply).toEqual({ "theme.theme": "tundra" });
    expect(plan.push).toEqual({});
  });

  it("offers a first-sync value the environment lacks only when it is not the default", () => {
    const plan = planPersonalSettingsSync({
      keys,
      local: { "theme.theme": "tundra", "client.chatWidth": "normal" },
      remote: {},
      baseline: {},
      defaults,
    });
    expect(plan.push).toEqual({ "theme.theme": "tundra" });
    expect(plan.apply).toEqual({});
  });

  it("applies what only the environment changed", () => {
    const plan = planPersonalSettingsSync({
      keys,
      local: { "theme.theme": "system", "client.chatWidth": "normal" },
      remote: { "theme.theme": "tundra" },
      baseline: { "theme.theme": "system", "client.chatWidth": "normal" },
      defaults,
    });
    expect(plan.apply).toEqual({ "theme.theme": "tundra" });
    expect(plan.push).toEqual({});
  });

  it("pushes what only this client changed", () => {
    const plan = planPersonalSettingsSync({
      keys,
      local: { "theme.theme": "dusk", "client.chatWidth": "normal" },
      remote: { "theme.theme": "system" },
      baseline: { "theme.theme": "system", "client.chatWidth": "normal" },
      defaults,
    });
    expect(plan.push).toEqual({ "theme.theme": "dusk" });
    expect(plan.apply).toEqual({});
    expect(plan.baseline["theme.theme"]).toBe("dusk");
  });

  it("lets the edit made here win when both sides changed, since it is the later write", () => {
    const plan = planPersonalSettingsSync({
      keys,
      local: { "theme.theme": "dusk", "client.chatWidth": "normal" },
      remote: { "theme.theme": "tundra" },
      baseline: { "theme.theme": "system", "client.chatWidth": "normal" },
      defaults,
    });
    expect(plan.push).toEqual({ "theme.theme": "dusk" });
    expect(plan.apply).toEqual({});
  });

  it("skips a key this client cannot read", () => {
    const plan = planPersonalSettingsSync({
      keys,
      local: {},
      remote: { "theme.theme": "tundra" },
      baseline: {},
      defaults,
    });
    expect(plan.apply).toEqual({});
    expect(plan.push).toEqual({});
  });
});

describe("mobile personal settings", () => {
  it("uses a web palette on both halves and keeps unsupported palettes local", () => {
    const plan = planMobileSettings(
      {},
      { "theme.theme": "grove", "theme.dark": "custom", "theme.themeAppearanceMode": "dark" },
      {},
    );
    expect(plan.patch).toEqual({ lightThemeId: "grove", themeMode: "dark" });
    expect(plan.push).toEqual({});
  });

  it("keeps a custom web theme on first contact with a phone using another palette", () => {
    const plan = planMobileSettings(
      { darkThemeId: "iris", lightThemeId: "grove" },
      { "theme.theme": "custom" },
      {},
    );
    expect(plan.push).toEqual({});
    expect(plan.patch).toEqual({});
  });

  it("sends a changed dark half and leaves the light palette and device fonts alone", () => {
    const plan = planMobileSettings({ darkThemeId: "ocean" }, {}, { "theme.dark": "grove" });
    expect(plan.push).toEqual({ "theme.dark": "ocean" });
  });
});
