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

  it("takes a synced custom palette and its library once the environment selects it", () => {
    const library = [
      {
        id: "t3-code-copy",
        label: "T3 Code copy",
        appearance: "dark",
        colors: { canvas: "oklch(0.084673 0 0)" },
      },
    ];
    const plan = planMobileSettings(
      { lightThemeId: "t3-code", darkThemeId: "t3-code" },
      { "theme.theme": "t3-code-copy", "theme.customThemes": library },
      { "theme.light": "t3-code", "theme.dark": "t3-code" },
    );
    expect(plan.patch).toEqual({
      lightThemeId: "t3-code-copy",
      darkThemeId: "t3-code-copy",
      customThemes: library,
    });
    expect(plan.push).toEqual({});
  });

  it("takes a theme the environment publishes, which rides in neither built-in list nor the client library", () => {
    const plan = planMobileSettings(
      { lightThemeId: "t3-code", darkThemeId: "t3-code" },
      {
        "theme.theme": "graphite-zinc",
        "theme.light": null,
        "theme.dark": null,
        "theme.themeAppearanceMode": "dark",
      },
      {},
      true,
      [
        {
          id: "graphite-zinc",
          name: "Graphite Zinc",
          appearance: "dark",
          canvas: "#17181b",
          accent: "#e4e4e7",
        },
      ],
    );
    expect(plan.patch.lightThemeId).toBe("graphite-zinc");
    expect(plan.patch.darkThemeId).toBe("graphite-zinc");
    expect(plan.patch.themeMode).toBe("dark");
    expect(plan.patch.customThemes).toEqual([
      expect.objectContaining({ id: "graphite-zinc", label: "Graphite Zinc", appearance: "dark" }),
    ]);
    expect(plan.push).toEqual({});
  });

  it("sends a changed dark half and leaves the light palette and device fonts alone", () => {
    const plan = planMobileSettings({ darkThemeId: "ocean" }, {}, { "theme.dark": "grove" });
    expect(plan.push).toEqual({ "theme.dark": "ocean" });
  });
});
