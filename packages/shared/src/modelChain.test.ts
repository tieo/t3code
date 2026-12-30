import { describe, expect, it } from "vite-plus/test";

import { configureSeatRefusal, migrateModelChain } from "./modelChain.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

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
const geminiEntry = { driver: antigravity, model: "gemini-neon" };
const opusEntry = {
  driver: claudeAgent,
  model: "claude-opus",
  options: opus.options,
  seatGroup: "personal",
};

describe("model chain migration", () => {
  it("builds the chain from the default and fallback models once, in their seats' groups", () => {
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

  it("starts new threads on a seat of the first entry's group, never another group's", () => {
    const next = applyServerSettingsPatch(current, {
      modelChain: [{ driver: codex, model: "gpt-6", seatGroup: "personal" }, opusEntry],
    });
    expect(next.defaultModelSelection).toEqual({ instanceId: codexPersonal, model: "gpt-6" });
    expect(next.fallbackModelSelection).toEqual(opus);
    const emptied = applyServerSettingsPatch(current, { modelChain: [] });
    expect(emptied.defaultModelSelection).toBeNull();
    expect(emptied.fallbackModelSelection).toBeNull();
  });

  it("starts new threads on the seat an entry is pinned to", () => {
    const next = applyServerSettingsPatch(current, {
      modelChain: [{ driver: codex, model: "gpt-6", instanceId: codexWork }],
    });
    expect(next.defaultModelSelection).toEqual({ instanceId: codexWork, model: "gpt-6" });
  });

  it("serves an entry from a seat added to its group after the list was saved", () => {
    const saved = applyServerSettingsPatch(
      { ...current, providerInstances: { [alfred]: current.providerInstances[alfred]! } },
      { modelChain: [{ driver: codex, model: "gpt-6", seatGroup: "personal" }] },
    );
    // No seat of the group runs the driver yet: the driver's default instance stands in.
    expect(saved.defaultModelSelection?.instanceId).toBe("codex");
    const added = applyServerSettingsPatch(saved, {
      providerInstances: {
        ...saved.providerInstances,
        [codexPersonal]: { driver: codex, seatGroup: "personal" },
      },
    });
    expect(added.defaultModelSelection).toEqual({ instanceId: codexPersonal, model: "gpt-6" });
    expect(added.modelChain).toEqual(saved.modelChain);
  });

  it("keeps the seat the user chose for the default while it still serves the entry", () => {
    const codexPersonal2 = ProviderInstanceId.make("codex_personal_2");
    const twoPersonal = migrateModelChain(
      settings({
        providerInstances: {
          // Listed first, so a lookup by group alone lands here.
          [codexPersonal2]: { driver: codex, seatGroup: "personal" },
          [codexPersonal]: { driver: codex, seatGroup: "personal" },
        },
      }),
    );
    const chosen = applyServerSettingsPatch(twoPersonal, {
      defaultModelSelection: { instanceId: codexPersonal, model: "gpt-6" },
    });
    expect(chosen.defaultModelSelection).toEqual({ instanceId: codexPersonal, model: "gpt-6" });
    const added = applyServerSettingsPatch(chosen, {
      providerInstances: {
        ...chosen.providerInstances,
        [alfred]: { driver: claudeAgent, seatGroup: "personal" },
      },
    });
    expect(added.defaultModelSelection).toEqual({ instanceId: codexPersonal, model: "gpt-6" });
    const moved = applyServerSettingsPatch(added, {
      providerInstances: {
        ...added.providerInstances,
        [codexPersonal]: { driver: codex, seatGroup: "work" },
      },
    });
    expect(moved.defaultModelSelection).toEqual({ instanceId: codexPersonal2, model: "gpt-6" });
  });

  it("keeps the same model in two groups as two entries", () => {
    const next = applyServerSettingsPatch(current, {
      modelChain: [
        { driver: codex, model: "gpt-6", seatGroup: "personal" },
        { driver: codex, model: "gpt-6", seatGroup: "work" },
        { driver: codex, model: "gpt-6", seatGroup: "personal" },
      ],
    });
    expect(next.modelChain.map((entry) => entry.seatGroup)).toEqual(["personal", "work"]);
  });

  describe("an older client's writes", () => {
    const longer = applyServerSettingsPatch(current, {
      modelChain: [
        ...current.modelChain,
        { driver: claudeAgent, model: "claude-sonnet", seatGroup: "personal" },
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

// The 2026-12-27 seat-separation shape: a work thread reconfigured onto the
// personal muse seat (and onto muse-ember under the claudeAgent seat) after
// the work Claude seat exhausted.
// state:svc.capacity=room,memory-full
describe("configure seat refusal", () => {
  const workClaude = ProviderInstanceId.make("claudeWork");
  const muse = ProviderInstanceId.make("muse");
  const claudeAgentSeat = ProviderInstanceId.make("claudeAgent");
  const groups: Record<string, string | undefined> = {
    [workClaude]: "work",
    [muse]: "personal",
  };
  const seatGroupOf = (instanceId: string) => groups[instanceId];

  it("refuses moving a work thread to the personal muse seat", () => {
    expect(
      configureSeatRefusal({
        fromInstanceId: workClaude,
        toInstanceId: muse,
        toModel: "muse-ember-1.1",
        seatGroupOf,
        targetModels: [{ slug: "muse-ember-1.1" }],
      }),
    ).toMatch(/seat group/);
  });

  it("refuses an ungrouped imported seat moving to a grouped seat", () => {
    expect(
      configureSeatRefusal({
        fromInstanceId: claudeAgentSeat,
        toInstanceId: muse,
        toModel: "muse-ember-1.1",
        seatGroupOf,
        targetModels: [{ slug: "muse-ember-1.1" }],
      }),
    ).toMatch(/ungrouped/);
  });

  it("refuses a model the target seat does not offer", () => {
    expect(
      configureSeatRefusal({
        fromInstanceId: claudeAgentSeat,
        toInstanceId: claudeAgentSeat,
        toModel: "muse-ember-1.1",
        seatGroupOf,
        targetModels: [{ slug: "claude-sonnet" }],
      }),
    ).toMatch(/does not offer/);
  });

  it("allows same-group reconfigures and seats that have not listed models", () => {
    expect(
      configureSeatRefusal({
        fromInstanceId: workClaude,
        toInstanceId: workClaude,
        toModel: "claude-opus",
        seatGroupOf,
        targetModels: [{ slug: "claude-opus" }, { slug: "claude-sonnet" }],
      }),
    ).toBeNull();
    expect(
      configureSeatRefusal({
        fromInstanceId: workClaude,
        toInstanceId: workClaude,
        toModel: "claude-opus",
        seatGroupOf,
        targetModels: [],
      }),
    ).toBeNull();
  });
});
