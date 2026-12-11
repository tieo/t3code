import { describe, expect, it } from "vite-plus/test";

import { planPersonalSettingsSync } from "./personalSettingsSync.ts";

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
