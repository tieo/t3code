import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { migrateModelChain } from "./modelChain.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

const antigravity = ProviderDriverKind.make("antigravity");
const claudeAgent = ProviderDriverKind.make("claudeAgent");
const settings = (overrides: Partial<ServerSettings>): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("seat-alfred")]: { driver: claudeAgent, seatGroup: "personal" },
  },
  ...overrides,
});
const gemini = { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-neon" };
const opus = {
  instanceId: ProviderInstanceId.make("seat-alfred"),
  model: "claude-opus",
  options: [{ id: "effort", value: "high" }],
};

describe("model chain migration", () => {
  it("builds the chain from the default and fallback models once, by driver", () => {
    const migrated = migrateModelChain(
      settings({ defaultModelSelection: gemini, fallbackModelSelection: opus }),
    );
    expect(migrated.modelChain).toEqual([
      { driver: antigravity, model: "gemini-neon" },
      { driver: claudeAgent, model: "claude-opus", options: opus.options },
    ]);
    expect(migrated.modelChainMigrated).toBe(true);
    // A chain the user emptied later is not rebuilt.
    expect(migrateModelChain({ ...migrated, modelChain: [] }).modelChain).toEqual([]);
  });

  it("skips empty models and repeats", () => {
    expect(
      migrateModelChain(settings({ defaultModelSelection: null, fallbackModelSelection: opus }))
        .modelChain,
    ).toEqual([{ driver: claudeAgent, model: "claude-opus", options: opus.options }]);
    expect(
      migrateModelChain(
        settings({
          defaultModelSelection: opus,
          fallbackModelSelection: { ...opus, options: [] },
        }),
      ).modelChain,
    ).toHaveLength(1);
  });
});

describe("model chain patches", () => {
  const current = migrateModelChain(
    settings({ defaultModelSelection: opus, fallbackModelSelection: gemini }),
  );

  it("mirrors the chain's first two entries into the default and fallback models", () => {
    const next = applyServerSettingsPatch(current, {
      modelChain: [
        { driver: antigravity, model: "claude-opus" },
        { driver: claudeAgent, model: "claude-opus" },
      ],
    });
    expect(next.defaultModelSelection).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "claude-opus",
    });
    // The account a mirror names keeps its instance while it runs the entry's driver.
    expect(next.fallbackModelSelection).toEqual({
      instanceId: ProviderInstanceId.make("seat-alfred"),
      model: "claude-opus",
    });
    const emptied = applyServerSettingsPatch(current, { modelChain: [] });
    expect(emptied.defaultModelSelection).toBeNull();
    expect(emptied.fallbackModelSelection).toBeNull();
  });

  it("puts an older client's default and fallback models at the top of the chain", () => {
    const longer = applyServerSettingsPatch(current, {
      modelChain: [...current.modelChain, { driver: claudeAgent, model: "claude-sonnet" }],
    });
    const next = applyServerSettingsPatch(longer, {
      defaultModelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "claude-opus",
      },
    });
    expect(next.modelChain).toEqual([
      { driver: antigravity, model: "claude-opus" },
      { driver: antigravity, model: "gemini-neon" },
      { driver: claudeAgent, model: "claude-sonnet" },
    ]);
  });
});
