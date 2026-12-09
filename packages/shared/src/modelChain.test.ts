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
const codex = ProviderDriverKind.make("codex");
const agySeat = ProviderInstanceId.make("antigravity");
const alfred = ProviderInstanceId.make("seat-alfred");
const codexWork = ProviderInstanceId.make("codex_work");
const codexPersonal = ProviderInstanceId.make("codex_personal");
const settings = (overrides: Partial<ServerSettings>): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [alfred]: { driver: claudeAgent, seatGroup: "personal" },
    // Listed first, so a lookup by driver alone lands here.
    [codexWork]: { driver: codex, seatGroup: "work" },
    [codexPersonal]: { driver: codex, seatGroup: "personal" },
  },
  ...overrides,
});
const gemini = { instanceId: agySeat, model: "gemini-neon" };
const opus = {
  instanceId: alfred,
  model: "claude-opus",
  options: [{ id: "effort", value: "high" }],
};
const geminiEntry = { instanceId: agySeat, driver: antigravity, model: "gemini-neon" };
const opusEntry = {
  instanceId: alfred,
  driver: claudeAgent,
  model: "claude-opus",
  options: opus.options,
};

describe("model chain migration", () => {
  it("builds the chain from the default and fallback models once, on their seats", () => {
    const migrated = migrateModelChain(
      settings({ defaultModelSelection: gemini, fallbackModelSelection: opus }),
    );
    expect(migrated.modelChain).toEqual([geminiEntry, opusEntry]);
    expect(migrated.modelChainMigrated).toBe(true);
    // Moving limited threads down the chain stays off: the user never asked for it.
    expect(migrated.continueLimitedThreadsDownModelChain).toBe(false);
    // A chain the user emptied later is not rebuilt.
    expect(migrateModelChain({ ...migrated, modelChain: [] }).modelChain).toEqual([]);
  });

  it("skips empty models and repeats", () => {
    expect(
      migrateModelChain(settings({ defaultModelSelection: null, fallbackModelSelection: opus }))
        .modelChain,
    ).toEqual([opusEntry]);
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

  it("starts new threads on the first entry's own seat, never another seat of its driver", () => {
    const next = applyServerSettingsPatch(current, {
      modelChain: [
        { instanceId: codexPersonal, driver: codex, model: "gpt-6" },
        opusEntry,
      ],
    });
    expect(next.defaultModelSelection).toEqual({ instanceId: codexPersonal, model: "gpt-6" });
    expect(next.fallbackModelSelection).toEqual(opus);
    const emptied = applyServerSettingsPatch(current, { modelChain: [] });
    expect(emptied.defaultModelSelection).toBeNull();
    expect(emptied.fallbackModelSelection).toBeNull();
  });

  it("keeps the same model on two seats as two entries", () => {
    const next = applyServerSettingsPatch(current, {
      modelChain: [
        { instanceId: codexPersonal, driver: codex, model: "gpt-6" },
        { instanceId: codexWork, driver: codex, model: "gpt-6" },
        { instanceId: codexPersonal, driver: codex, model: "gpt-6" },
      ],
    });
    expect(next.modelChain.map((entry) => entry.instanceId)).toEqual([codexPersonal, codexWork]);
  });

  describe("an older client's writes", () => {
    const longer = applyServerSettingsPatch(current, {
      modelChain: [
        ...current.modelChain,
        { instanceId: alfred, driver: claudeAgent, model: "claude-sonnet" },
      ],
    });

    it("puts a default model on top and pushes the old first entry down", () => {
      const next = applyServerSettingsPatch(longer, {
        defaultModelSelection: { instanceId: agySeat, model: "claude-opus" },
      });
      expect(next.modelChain.map((entry) => entry.model)).toEqual([
        "claude-opus",
        "claude-opus",
        "gemini-neon",
        "claude-sonnet",
      ]);
      expect(next.modelChain[1]).toEqual(opusEntry);
      expect(next.defaultModelSelection).toEqual({ instanceId: agySeat, model: "claude-opus" });
    });

    it("leaves the chain as is when it clears the fallback or default model", () => {
      for (const patch of [{ fallbackModelSelection: null }, { defaultModelSelection: null }]) {
        const next = applyServerSettingsPatch(longer, patch);
        expect(next.modelChain).toEqual(longer.modelChain);
        expect(next.fallbackModelSelection).toEqual(gemini);
      }
    });

    it("puts a fallback model second", () => {
      const next = applyServerSettingsPatch(longer, {
        fallbackModelSelection: { instanceId: alfred, model: "claude-sonnet" },
      });
      expect(next.modelChain.map((entry) => entry.model)).toEqual([
        "claude-opus",
        "claude-sonnet",
        "gemini-neon",
      ]);
    });
  });
});
