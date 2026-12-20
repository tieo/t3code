import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  requiredScopesForServerSettingsUpdate,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { instanceUpdate, SETTABLE_KEYS, valueOf } from "../serverSettingsChange.ts";
import { settingsChangeRequest } from "./settings.ts";

const patchOf = Effect.fn(function* (key: string, raw: string) {
  const request = yield* settingsChangeRequest(key, raw);
  assert.strictEqual(request.kind, "patch");
  return request.kind === "patch" ? request.update.patch : {};
});

it.effect("settings set turns a key and a JSON value into a checked settings patch", () =>
  Effect.gen(function* () {
    assert.include(SETTABLE_KEYS, "delegateCompactWindowTokens");
    assert.include(SETTABLE_KEYS, "agendaAssistant");

    const window = yield* patchOf("delegateCompactWindowTokens", "300000");
    assert.deepStrictEqual(window, { delegateCompactWindowTokens: 300_000 });
    assert.deepStrictEqual(requiredScopesForServerSettingsUpdate({ patch: window }), [
      "settings:write",
    ]);
    assert.deepStrictEqual(yield* patchOf("delegateCompactWindowTokens", "null"), {
      delegateCompactWindowTokens: null,
    });
    assert.deepStrictEqual(yield* patchOf("agendaAssistant.packPath", '"/packs/agenda"'), {
      agendaAssistant: { packPath: "/packs/agenda" },
    });
    assert.deepStrictEqual(yield* patchOf("agendaAssistant.modelSelection", "null"), {
      agendaAssistant: { modelSelection: null },
    });

    for (const [key, raw, message] of [
      ["noSuchSetting", "1", "Unknown setting noSuchSetting"],
      ["delegateCompactWindowTokens", "50000", "Invalid value for delegateCompactWindowTokens"],
      ["delegateCompactWindowTokens", "{", "is not JSON"],
      ["agendaAssistant.noSuchField", "1", "Invalid value for agendaAssistant.noSuchField"],
      ["providerInstances", '{"extra":{"driver":"opencode"}}', "Name a field of the instance"],
      ["providerInstances.codex", "{}", "Name a field of the instance"],
    ] as const) {
      const refused = yield* Effect.flip(settingsChangeRequest(key, raw));
      assert.include(refused.message, message, key);
    }

    const settings = { ...DEFAULT_SERVER_SETTINGS, delegateCompactWindowTokens: 300_000 };
    assert.strictEqual(valueOf(settings, ["delegateCompactWindowTokens"]), 300_000);
    assert.isNull(valueOf(DEFAULT_SERVER_SETTINGS, ["delegateCompactWindowTokens"]));
  }),
);

it.effect("settings set changes one field of a provider instance and keeps the rest", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex-work");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Work",
          seatGroup: "openai",
          enabled: true,
        },
      },
    };
    const update = Effect.fn(function* (key: string, raw: string) {
      const request = yield* settingsChangeRequest(key, raw);
      assert.strictEqual(request.kind, "instance");
      if (request.kind !== "instance") return yield* Effect.die("not an instance change");
      return yield* instanceUpdate(settings, request);
    });

    const regrouped = yield* update(`providerInstances.${instanceId}.seatGroup`, '"team"');
    assert.deepStrictEqual(regrouped.providerInstanceMutation, {
      operation: "upsert",
      instanceId,
      instance: {
        driver: ProviderDriverKind.make("codex"),
        displayName: "Work",
        seatGroup: "team",
        enabled: true,
      },
    });
    assert.deepStrictEqual(requiredScopesForServerSettingsUpdate(regrouped), ["providers:manage"]);

    const disabled = yield* update(`providerInstances.${instanceId}.enabled`, "false");
    assert.isFalse(disabled.providerInstanceMutation.instance.enabled);

    const ungrouped = yield* update(`providerInstances.${instanceId}.seatGroup`, "null");
    assert.notProperty(ungrouped.providerInstanceMutation.instance, "seatGroup");

    for (const [key, raw, message] of [
      ["providerInstances.missing.enabled", "true", "No provider instance missing"],
      [`providerInstances.${instanceId}.enabled`, '"yes"', "Invalid value"],
      [`providerInstances.${instanceId}.noSuchField`, "1", "Invalid value"],
    ] as const) {
      const refused = yield* Effect.flip(update(key, raw));
      assert.include(refused.message, message, key);
    }
    const driver = yield* Effect.flip(
      settingsChangeRequest(`providerInstances.${instanceId}.driver`, '"claudeAgent"'),
    );
    assert.include(driver.message, "driver cannot change");
  }),
);
