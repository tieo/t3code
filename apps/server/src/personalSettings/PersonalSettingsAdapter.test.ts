import { describe, expect, it } from "vite-plus/test";

import { makePersonalSettingsAdapter } from "./PersonalSettingsAdapter.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelChainEntry,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

const step = (driver: string, model: string): ModelChainEntry => ({
  driver: ProviderDriverKind.make(driver),
  model,
});
const runsClaudeOnly = makePersonalSettingsAdapter((entry) => entry.driver === "claudeAgent");

const laptop: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("claudeWork")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
    },
  } as ServerSettings["providerInstances"],
};

describe("personal settings adapter", () => {
  it("keeps steps this machine cannot see where they stood among the ones it can", () => {
    const opus = step("claudeAgent", "opus");
    const sonnet = step("claudeAgent", "sonnet");
    const haiku = step("claudeAgent", "haiku");
    const gemini = step("antigravity", "gemini");
    const codex = step("codex", "gpt");
    const synced = [opus, gemini, sonnet, codex];
    // The laptop reorders the steps it sees and adds one.
    const edited = runsClaudeOnly.fromLocal("modelChain", [sonnet, opus, haiku], synced, laptop);
    expect(edited).toEqual([sonnet, codex, opus, gemini, haiku]);
  });

  it("applies favorites and model preferences only for instances this machine has", () => {
    const favorites = [
      { provider: "claudeWork", model: "opus" },
      { provider: "codexPersonal", model: "gpt" },
    ];
    const applied = runsClaudeOnly.toLocal("favorites", favorites, laptop);
    expect(applied).toEqual({ apply: true, value: [favorites[0]] });
    // An edit here keeps the other machines' favorites.
    expect(
      runsClaudeOnly.fromLocal(
        "favorites",
        [{ provider: "claudeWork", model: "sonnet" }],
        favorites,
        laptop,
      ),
    ).toEqual([{ provider: "claudeWork", model: "sonnet" }, favorites[1]]);

    const preferences = {
      claudeWork: { hiddenModels: [], modelOrder: ["opus"] },
      codexPersonal: { hiddenModels: ["gpt"], modelOrder: [] },
    };
    expect(runsClaudeOnly.toLocal("providerModelPreferences", preferences, laptop)).toEqual({
      apply: true,
      value: { claudeWork: preferences.claudeWork },
    });
  });
});
