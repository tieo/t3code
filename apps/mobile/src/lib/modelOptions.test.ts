import { pickerFavorites } from "@t3tools/client-runtime/modelPickerSeats";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it, vi } from "vite-plus/test";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";

import {
  buildModelOptions,
  describeUnavailableModelSelection,
  groupByProvider,
  isModelSelectionUnavailable,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
  resolveSelectableModelSelection,
  type ModelOption,
} from "./modelOptions";

describe("mobile model options", () => {
  it("offers one model per driver within the selected seat group, including named singletons", () => {
    const seat = (instanceId: string, driver: string, seatGroup: string, ...slugs: string[]) => ({
      instanceId,
      driver,
      seatGroup,
      displayName: "Named " + instanceId,
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: slugs.map((slug) => ({
        slug,
        name: slug,
        aliases: [slug + "-old"],
        isCustom: false,
        capabilities: null,
      })),
    });
    const providers = [
      seat("office", "claudeAgent", "work", "opus", "internal"),
      seat("other", "claudeAgent", "personal", "opus", "extra"),
      seat("claudeAgent", "claudeAgent", "personal", "opus"),
      seat("antigravity", "antigravity", "personal", "opus"),
    ];
    const config = {
      providers,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(providers.map((p) => [p.instanceId, p])),
        defaultModelSelection: { instanceId: "claudeAgent", model: "opus" },
      },
    } as unknown as ServerConfig;
    const options = buildModelOptions(config, null, undefined, null);
    expect(groupByProvider(options).map((group) => group.providerLabel)).toEqual([
      "Claude",
      "Antigravity",
    ]);
    expect(options.map((o) => [o.selection.instanceId, o.slug]).sort()).toEqual([
      ["antigravity", "opus"],
      ["claudeAgent", "opus"],
      ["other", "extra"],
    ]);
    const personal = { provider: ProviderInstanceId.make("other"), model: "opus-old" };
    const work = { provider: ProviderInstanceId.make("office"), model: "opus" };
    const row = { provider: ProviderInstanceId.make("claudeAgent"), model: "opus" };
    const favorites = [personal, work, row];
    const stars = pickerFavorites(config.settings, config.providers, favorites);
    expect(pickerFavorites(config.settings, config.providers, [personal]).has(row)).toBe(true);
    expect(pickerFavorites(config.settings, config.providers, [work]).has(row)).toBe(false);
    expect(
      applyServerSettingsPatch(config.settings, {
        migrateModelPreferences: { favorites },
        setModelFavorites: stars.changes(row, false),
      }).favorites,
    ).toEqual([work]);
    const noPersonalClaude = {
      ...config,
      providers: config.providers.filter(
        (p) => p.driver !== "claudeAgent" || p.instanceId === "office",
      ),
    };
    expect(
      buildModelOptions(noPersonalClaude, null, undefined, null).map((o) => o.selection.instanceId),
    ).toEqual(["antigravity"]);
    for (const id of ["office", "other"]) {
      const current = { instanceId: ProviderInstanceId.make(id), model: "opus" };
      const picks = buildModelOptions(config, current, undefined, null);
      expect(
        picks
          .filter((o) => o.slug === "opus" && o.providerDriver === "claudeAgent")
          .map((o) => o.selection.instanceId),
      ).toEqual([id]);
      expect(picks.some((o) => o.slug === "internal")).toBe(id === "office");
    }
  });

  it.each(["unknown", "unauthenticated"] as const)(
    "uses sign-in state %s for a selected Codex model",
    (status) => {
      const instanceId = ProviderInstanceId.make("codex");
      const config = {
        providers: [
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            installed: true,
            enabled: true,
            status: "ready",
            auth: { status },
            models: [],
          },
        ],
      } as unknown as ServerConfig;
      expect(isModelSelectionUnavailable(config, { instanceId, model: "gpt-6" }, null)).toBe(
        status === "unauthenticated",
      );
    },
  );

  it("reuses options for the same config and rebuilds them for a pushed one", () => {
    const provider = {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "gpt-6", name: "GPT-6", isCustom: false, capabilities: null }],
    };
    const config = { providers: [provider] } as unknown as ServerConfig;
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };

    const options = buildModelOptions(config, selection, undefined, null);
    expect(buildModelOptions(config, { ...selection }, undefined, null)).toBe(options);
    expect(buildModelOptions(config, null, undefined, null)).not.toBe(options);

    using _clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-03T12:00:00Z"));
    const metered = {
      providers: [
        {
          ...provider,
          usageLimits: {
            checkedAt: "2026-09-03T12:00:00Z",
            windows: [{ id: "primary", usedPercent: 100, resetsAt: "2026-09-03T12:01:00Z" }],
          },
        },
      ],
    } as unknown as ServerConfig;
    expect(buildModelOptions(config, selection, undefined, null)[0]?.usage).toEqual({
      state: "unknown",
    });
    expect(buildModelOptions(metered, selection, undefined, null)[0]?.usage).toEqual({
      state: "full",
      resetsAt: "2026-09-03T12:01:00Z",
    });
    _clock.mockReturnValue(Date.parse("2026-09-03T12:01:00Z"));
    expect(buildModelOptions(metered, selection, undefined, null)[0]?.usage).toEqual({
      state: "unknown",
    });

    const pushed = {
      providers: [
        { ...provider, models: [{ ...provider.models[0], slug: "gpt-7", name: "GPT-7" }] },
      ],
    } as unknown as ServerConfig;
    expect(buildModelOptions(pushed, null, undefined, null).map((option) => option.label)).toEqual([
      "GPT-7",
    ]);
  });

  it("distinguishes same-name OpenCode models without changing their routing", () => {
    const sources = [
      { id: "anthropic", label: "Anthropic" },
      { id: "github-copilot", label: "GitHub Copilot" },
      { id: "opencode", label: "OpenCode Zen" },
    ];
    const config = {
      providers: [
        {
          instanceId: "opencode_work",
          driver: "opencode",
          displayName: "OpenCode Work",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: sources.map((source) => ({
            slug: `${source.id}/claude-fable-5`,
            name: "Claude Fable 5",
            subProvider: source.label,
            isCustom: false,
            capabilities: null,
          })),
        },
      ],
    } as unknown as ServerConfig;
    const selection = {
      instanceId: ProviderInstanceId.make("opencode_work"),
      model: "github-copilot/claude-fable-5",
    };

    const options = buildModelOptions(config, selection, undefined, null);

    expect(options).toMatchObject(
      sources.map((source) => ({
        key: `opencode_work:${source.id}/claude-fable-5`,
        label: "Claude Fable 5",
        subtitle: source.label,
        providerLabel: "OpenCode Work",
        selection: {
          instanceId: "opencode_work",
          model: `${source.id}/claude-fable-5`,
        },
      })),
    );
    expect(groupByProvider(options)).toEqual([
      { providerKey: "opencode_work", providerLabel: "OpenCode Work", models: options },
    ]);
  });

  it("limits existing threads to their provider while new tasks keep every provider", () => {
    const providers = ["codex", "claudeAgent"].map((instanceId) => ({
      instanceId,
      driver: instanceId,
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "test", name: instanceId, capabilities: null }],
    }));
    const config = { providers } as unknown as ServerConfig;
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };

    expect(
      buildModelOptions(config, selection, undefined, null).map((option) => option.providerKey),
    ).toEqual(["codex", "claudeAgent"]);
    expect(buildModelOptions(config, selection, selection.instanceId, null)).toEqual(
      buildModelOptions(config, selection, undefined, null).filter(
        (option) => option.providerKey === "codex",
      ),
    );
  });

  it("names two accounts of one provider apart when the server gives both the driver's name", () => {
    const config = {
      providers: ["antigravity", "antigravity_2"].map((instanceId) => ({
        instanceId,
        driver: "antigravity",
        displayName: "Antigravity",
        enabled: true,
        installed: true,
        availability: "available",
        auth: { status: "authenticated" },
        models: [{ slug: "gemini", name: "Gemini", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    const groups = groupByProvider(buildModelOptions(config, null, undefined, null));

    expect(groups.map((group) => group.providerLabel)).toEqual(["Antigravity", "Antigravity 2"]);
    expect(groups.map((group) => group.models[0]?.providerBadge?.showBadge)).toEqual([true, true]);
  });

  it("keeps accounts in the continuation group and excludes other providers", () => {
    const config = {
      providers: [
        { instanceId: "codex", driver: "codex", continuation: { groupKey: "shared" } },
        { instanceId: "codex_work", driver: "codex", continuation: { groupKey: "shared" } },
        { instanceId: "codex_other", driver: "codex", continuation: { groupKey: "other" } },
        { instanceId: "claude", driver: "claudeAgent", continuation: { groupKey: "shared" } },
      ].map((provider) => ({
        ...provider,
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test", name: "Test", capabilities: null }],
      })),
    } as unknown as ServerConfig;
    expect(
      buildModelOptions(config, null, ProviderInstanceId.make("codex"), null).map(
        (option) => option.providerKey,
      ),
    ).toEqual(["codex", "codex_work"]);
  });

  it.each(["disabled", "unavailable", "missing"] as const)(
    "retains the selected %s provider's fallback in a filtered catalog",
    (state) => {
      const selection = {
        instanceId: ProviderInstanceId.make("google_work"),
        model: "saved-model",
        options: [{ id: "native-option", value: "saved-choice" }],
      };
      const provider = {
        instanceId: selection.instanceId,
        driver: "antigravity",
        displayName: "Google Work",
        enabled: state !== "disabled",
        installed: true,
        availability: state === "unavailable" ? "unavailable" : "available",
        auth: { status: "authenticated" },
        models: [{ slug: selection.model, name: "Saved model", capabilities: null }],
      };
      const config = {
        providers: state === "missing" ? [] : [provider],
        settings: { providerInstances: { google_work: { driver: "antigravity" } } },
      } as unknown as ServerConfig;
      const options = buildModelOptions(config, selection, selection.instanceId, null);
      expect(options).toEqual(buildModelOptions(config, selection, undefined, null));
      expect(options).toHaveLength(1);
      expect(options[0]).toMatchObject({ selection, isUnavailable: true });
    },
  );

  it("rejects stored selections whose provider is not usable", () => {
    const config = {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [],
        },
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: false,
          installed: true,
          auth: { status: "authenticated" },
          models: [],
        },
      ],
    } as unknown as ServerConfig;

    const usable = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.6-sol",
    };
    const disabled = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5",
    };
    const removed = {
      instanceId: ProviderInstanceId.make("codex_personal"),
      model: "gpt-5.6-sol",
    };

    expect(resolveSelectableModelSelection(config, usable, null)).toBe(usable);
    expect(resolveSelectableModelSelection(config, disabled, null)).toBeNull();
    expect(resolveSelectableModelSelection(config, removed, null)).toBeNull();
    expect(isModelSelectionUnavailable(config, disabled, null)).toBe(true);
    expect(isModelSelectionUnavailable(config, removed, null)).toBe(false);
    expect(resolveSelectableModelSelection(null, disabled, null)).toBe(disabled);
  });

  it("keeps legacy models out of implicit defaults", () => {
    const config = {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "gpt-5.6-sol", name: "GPT-5.6 Sol", isCustom: false, capabilities: null },
            {
              slug: "gpt-5.4",
              name: "GPT-5.4",
              isCustom: false,
              isLegacy: true,
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;

    const current = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" };
    const legacy = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

    expect(resolveDefaultableModelSelection(config, current, null)).toBe(current);
    expect(resolveDefaultableModelSelection(config, legacy, null)).toBeNull();
    expect(resolveDefaultableModelSelection(null, legacy, null)).toBe(legacy);
  });

  it("resolves new tasks from draft, project, sticky, then provider defaults", () => {
    const draft = { instanceId: ProviderInstanceId.make("codex"), model: "draft" };
    const project = { instanceId: ProviderInstanceId.make("codex"), model: "project" };
    const sticky = { instanceId: ProviderInstanceId.make("codex"), model: "sticky" };
    const providerDefault = {
      selection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
      isDefault: true,
    } as ModelOption;
    const resolve = (
      draftSelection: ModelSelection | null,
      projectDefaultSelection: ModelSelection | null,
      stickySelection: ModelSelection | null,
    ) =>
      resolveNewTaskModelSelection({
        draftSelection,
        projectDefaultSelection,
        stickySelection,
        modelOptions: [providerDefault],
      });

    expect(resolve(draft, project, sticky)).toBe(draft);
    expect(resolve(null, project, sticky)).toBe(project);
    expect(resolve(null, null, sticky)).toBe(sticky);
    expect(resolve(null, null, null)).toBe(providerDefault.selection);

    const unavailable = { ...providerDefault, isUnavailable: true };
    expect(
      resolveNewTaskModelSelection({
        draftSelection: null,
        projectDefaultSelection: null,
        stickySelection: null,
        modelOptions: [unavailable],
      }),
    ).toBeNull();
  });

  describe("project-aware enablement", () => {
    const projectId = ProjectId.make("project-a");
    const instanceId = ProviderInstanceId.make("codex_work");

    function configWith(settings: ServerSettings): ServerConfig {
      return {
        providers: [
          {
            instanceId,
            driver: "codex",
            displayName: "Codex Work",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            models: [{ slug: "model-a", name: "Model A", isCustom: false, capabilities: null }],
          },
        ],
        settings,
      } as unknown as ServerConfig;
    }

    it("refuses to send a non-Antigravity model the project turned off", () => {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      };
      const selection = { instanceId, model: "model-a" };

      expect(isModelSelectionUnavailable(configWith(settings), selection, projectId)).toBe(true);
      expect(isModelSelectionUnavailable(configWith(settings), selection, null)).toBe(false);
    });

    it("hides an instance the project disables even though the machine enables it", () => {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      };

      expect(buildModelOptions(configWith(settings), null, undefined, projectId)).toEqual([]);
    });
  });
});

describe("synchronized mobile model visibility", () => {
  const provider = ProviderInstanceId.make("codex_work");
  const other = ProviderInstanceId.make("codex_personal");
  const models = [
    { slug: "hidden", name: "Hidden", isCustom: false, capabilities: null },
    { slug: "first", name: "First", isCustom: false, capabilities: null },
    { slug: "second", name: "Second", isCustom: false, capabilities: null },
    { slug: "custom", name: "Custom", isCustom: true, capabilities: null },
  ];
  const config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [provider]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [other]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      providerModelPreferences: {
        [provider]: {
          hiddenModels: ["hidden", "custom", "missing"],
          modelOrder: ["second", "first"],
        },
      },
    },
    providers: [provider, other].map((instanceId) => ({
      instanceId,
      continuation: { groupKey: instanceId },
      driver: "codex",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models,
    })),
  } as unknown as ServerConfig;

  it("applies server visibility and ordering independently to each provider instance", () => {
    const options = buildModelOptions(config, null, undefined, null);
    expect(
      options
        .filter((option) => option.providerKey === provider)
        .map((option) => option.selection.model),
    ).toEqual(["second", "first", "custom"]);
    expect(
      options
        .filter((option) => option.providerKey === other)
        .map((option) => option.selection.model),
    ).toEqual(["hidden", "first", "second", "custom"]);
  });

  it("keeps a hidden model out of implicit new-thread defaults", () => {
    const remembered = { instanceId: provider, model: "hidden" };
    const visible = { instanceId: provider, model: "first" };

    expect(resolveDefaultableModelSelection(config, visible, null)).toEqual(visible);
    expect(resolveDefaultableModelSelection(config, remembered, null)).toBeNull();
    expect(resolveSelectableModelSelection(config, remembered, null)).toBeNull();
  });

  it("keeps a saved default alias on its catalog row and hides that row by its slug", () => {
    const saved = {
      instanceId: provider,
      model: "antigravity-default",
      options: [{ id: "thought_level", value: "high" }],
    };
    const withHidden = (hiddenModels: ReadonlyArray<string>) =>
      ({
        ...config,
        settings: {
          ...config.settings,
          providerModelPreferences: { [provider]: { hiddenModels, modelOrder: [] } },
        },
        providers: config.providers.map((entry) => ({
          ...entry,
          driver: "antigravity",
          models: models.map((model) =>
            model.slug === "first" ? { ...model, isDefault: true, aliases: [saved.model] } : model,
          ),
        })),
      }) as unknown as ServerConfig;
    const slugs = (config: ServerConfig, includeHidden = false) =>
      buildModelOptions(config, saved, provider, null, includeHidden).map((row) => row.slug);

    const shown = withHidden([]);
    expect(isModelSelectionUnavailable(shown, saved, null)).toBe(false);
    expect(slugs(shown)).toEqual(["hidden", "first", "second", "custom"]);
    expect(buildModelOptions(shown, saved, provider, null)[1]).toMatchObject({
      isDefault: true,
      selection: saved,
    });

    const hidden = withHidden(["first"]);
    expect(slugs(hidden)).toEqual(["hidden", "second", "custom"]);
    expect(buildModelOptions(hidden, saved, provider, null, true)[1]).toMatchObject({
      slug: "first",
      isHidden: true,
      selection: saved,
    });
  });

  describe("managed provider policy", () => {
    const config = {
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [{ slug: "gpt-5.6-sol", name: "GPT", isCustom: false, capabilities: null }],
        },
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "claude-sonnet-5", name: "Sonnet", isCustom: false, capabilities: null },
          ],
        },
      ],
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
      },
    } as unknown as ServerConfig;
    const disallowed = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5",
    };

    it("leaves drivers the policy does not allow out of the picker", () => {
      expect(
        buildModelOptions(config, null, undefined, null).map((option) => option.providerKey),
      ).toEqual(["codex"]);
    });

    it("marks a thread's selection on a disallowed driver unavailable with the policy reason", () => {
      expect(
        buildModelOptions(config, disallowed, undefined, null).find(
          (option) => option.providerKey === "claudeAgent",
        )?.isUnavailable,
      ).toBe(true);
      expect(isModelSelectionUnavailable(config, disallowed, null)).toBe(true);
      expect(describeUnavailableModelSelection(config, disallowed, null)).toEqual({
        title: "Provider not allowed",
        detail: "Example Corp's policy does not allow the Claude provider. Choose another model.",
      });
    });

    it("names a disallowed driver from the shared display names, not its instance id", () => {
      const kiro = {
        instanceId: ProviderInstanceId.make("kiro-office"),
        model: "kiro-model",
      };
      const kiroConfig = {
        ...config,
        providers: [
          ...config.providers,
          {
            instanceId: "kiro-office",
            driver: "kiro",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            models: [
              { slug: "kiro-model", name: "Kiro Model", isCustom: false, capabilities: null },
            ],
          },
        ],
      } as unknown as ServerConfig;
      expect(describeUnavailableModelSelection(kiroConfig, kiro, null)).toEqual({
        title: "Provider not allowed",
        detail: "Example Corp's policy does not allow the Kiro provider. Choose another model.",
      });
    });
  });
});
