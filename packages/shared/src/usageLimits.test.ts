import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ModelChainEntry } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import {
  type LimitAccount,
  collectExternalUsageLinks,
  collectLimitNotices,
  collectProviderUsageLimits,
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  elapsedShare,
  exhaustedUsageWindow,
  paceOf,
  paceRemainingPercent,
  usageLimitDisplayPercent,
  resolveNewThreadModelSelection,
  unshownFailedHubAccounts,
} from "./usageLimits.ts";
import {
  importedSessionStartSelection,
  limitedSendSelection,
  pinnedFullModelPickRoute,
  modelUsageState,
  seatModelRoom,
  usageReadingsShowFull,
  isUsageLimitFailureText,
} from "./usageLimits.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const limited = provider({
    usageLimits: {
      checkedAt: "2026-09-03T11:55:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const available = provider({
    instanceId: fallback.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
  });

  const defaults = {
    defaultSelection: selection,
    modelChain: [
      { ...selection, driver: ProviderDriverKind.make("codex") },
      { ...fallback, driver: ProviderDriverKind.make("claudeAgent") },
    ],
    providers: [limited, available],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [selection.instanceId]: { driver: ProviderDriverKind.make("codex") },
        [fallback.instanceId]: { driver: available.driver },
      },
    },
    now,
  };
  it.each([
    ["exhausted default", {}, fallback],
    ["explicit selection", { explicitSelection: selection }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });
  it.each([
    { enabled: false },
    { auth: { status: "unauthenticated" as const } },
    { usageLimits: limited.usageLimits },
  ])("rejects an unusable fallback: %j", (overrides) => {
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [limited, { ...available, ...overrides }],
      }).selection,
    ).toEqual(selection);
  });
  const monthlySpend = {
    id: "monthly_spend",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: 100,
  } as const;
  const spentSession = { ...window, usedPercent: 100 };
  it.each([
    [
      "with room in its plan windows",
      [
        { ...window, usedPercent: 18 },
        { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 4 },
        monthlySpend,
      ],
      undefined,
      null,
    ],
    [
      "with an exhausted session",
      [monthlySpend, spentSession],
      spentSession,
      spentSession.resetsAt,
    ],
    ["with only a monthly spend cap", [monthlySpend], monthlySpend, null],
  ] as const)("resolves a Claude default %s", (_name, windows, expectedWindow, resetsAt) => {
    const claude = {
      ...available,
      usageLimits: { checkedAt: "2026-09-03T11:55:00.000Z", windows },
    };
    const result = resolveNewThreadModelSelection({
      ...defaults,
      defaultSelection: fallback,
      modelChain: [
        { ...fallback, driver: ProviderDriverKind.make("claudeAgent") },
        { ...selection, driver: ProviderDriverKind.make("codex") },
      ],
      providers: [claude, provider({})],
      now,
    });
    expect(result).toEqual(
      expectedWindow
        ? { selection, fallback: { provider: claude, resetsAt }, moved: true }
        : { selection: fallback, fallback: null, moved: false },
    );
    expect(exhaustedUsageWindow(claude, now)).toEqual(expectedWindow);
  });
  it("keeps a full allowance usable when it can go over", () => {
    const windows = [{ ...window, usedPercent: 100, overageAllowed: true }];
    expect(
      exhaustedUsageWindow(
        provider({ usageLimits: { checkedAt: limited.checkedAt, windows } }),
        now,
      ),
    ).toBeUndefined();
  });
  it("never moves a thread to a seat that would clamp its runtime mode", () => {
    const clamps = {
      ...available,
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };
    const resolve = (runtimeMode: "auto-accept-edits" | "approval-required" | undefined) =>
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [
          limited,
          { ...clamps, supportedRuntimeModes: [...clamps.supportedRuntimeModes] },
        ],
        ...(runtimeMode === undefined ? {} : { runtimeMode }),
      }).selection;
    expect(resolve("auto-accept-edits")).toEqual(selection);
    expect(resolve("approval-required")).toEqual(fallback);
    expect(resolve(undefined)).toEqual(fallback);
  });
  it("treats an unknown reset as exhausted", () => {
    const exhausted = { ...window, usedPercent: 100, resetsAt: undefined };
    expect(
      exhaustedUsageWindow(
        provider({ usageLimits: { checkedAt: limited.checkedAt, windows: [exhausted] } }),
        now,
      ),
    ).toEqual(exhausted);
  });
  it.each([
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "gemini-4-carbon", false, undefined, undefined],
    ["antigravity", ["3p-5h"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "antigravity-default", false, undefined, undefined],
    ["antigravity", ["gemini-5h"], "antigravity-default", true, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    [
      "fx",
      ["gateway_token_pass"],
      "gateway:anthropic/claude-opus-5-5",
      false,
      undefined,
      undefined,
    ],
    ["fx", ["gateway_budget"], "gateway:anthropic/claude-opus-5-5", true, undefined, undefined],
    ["fx", ["gateway_budget"], "codex:gpt-5.5", false, undefined, undefined],
    ["fx", ["codex_codex_primary"], "codex:gpt-5.5", true, undefined, undefined],
    ["fx", ["codex_codex_cloud_tasks_primary"], "codex:gpt-5.5", false, undefined, undefined],
    ["fx", ["codex_code_review_primary"], "codex:gpt-5.5", false, undefined, undefined],
    [
      "fx",
      ["codex_codex_primary"],
      "gateway:anthropic/claude-opus-5-5",
      false,
      undefined,
      undefined,
    ],
    ["fx", ["grok_allowance"], "grok:grok-4.7", true, undefined, undefined],
    ["fx", ["grok_grok_build"], "grok:grok-4.7", true, undefined, undefined],
    ["fx", ["grok_chat"], "grok:grok-4.7", false, undefined, undefined],
    ["fx", ["grok_allowance"], "default", false, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              // Antigravity's saved default is an alias of the model the instance advertises.
              models: [
                {
                  slug: "gemini-4-carbon",
                  name: "Gemini 4 Carbon",
                  isCustom: false,
                  aliases: ["antigravity-default"],
                  capabilities: null,
                },
              ],
              usageLimits: {
                checkedAt: limited.usageLimits!.checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(modelIds === undefined ? {} : { modelIds }),
                  ...(providerIds === undefined ? {} : { providerIds }),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );

  describe("a message to a thread whose model reads full", () => {
    const replay = ProviderDriverKind.make("acpRegistry");
    const current = { instanceId: ProviderInstanceId.make("replay"), model: "usage-limit" };
    const seat = (usedPercent: number | null) =>
      provider({
        instanceId: current.instanceId,
        driver: replay,
        models: ["usage-limit", "showcase"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
        ...(usedPercent === null
          ? {}
          : {
              usageLimits: {
                checkedAt: "2026-09-03T11:55:00.000Z",
                windows: [
                  { ...window, id: "limit", usedPercent, modelIds: ["usage-limit"] },
                  { ...window, id: "room", usedPercent: 10, modelIds: ["showcase"] },
                ],
              },
            }),
      });
    const send = (overrides: Partial<Parameters<typeof limitedSendSelection>[0]> = {}) =>
      limitedSendSelection({
        current,
        requested: current,
        modelChain: [
          { driver: replay, model: "usage-limit", seatGroup: "personal" },
          { driver: replay, model: "showcase", seatGroup: "personal" },
        ],
        providers: [seat(100)],
        now,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          continueLimitedThreadsDownModelChain: true,
          providerInstances: { [current.instanceId]: { driver: replay, seatGroup: "personal" } },
        },
        projectId: null,
        ...overrides,
      });

    it("goes to the next entry with room", () => {
      expect(send()).toEqual({ instanceId: current.instanceId, model: "showcase" });
      expect(send({ requested: undefined })).toEqual({
        instanceId: current.instanceId,
        model: "showcase",
      });
    });

    // state:svc.capacity=quota-exhausted,room
    it("pauses an Astra thread instead of walking to the next entry", () => {
      const astra = { instanceId: current.instanceId, model: "gpt-6.3-astra" };
      const astraSeat = (astraUsedPercent: number) =>
        provider({
          instanceId: current.instanceId,
          driver: replay,
          models: ["gpt-6.3-astra", "showcase"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          })),
          usageLimits: {
            checkedAt: "2026-09-03T11:55:00.000Z",
            windows: [
              {
                ...window,
                id: "astra",
                usedPercent: astraUsedPercent,
                modelIds: ["gpt-6.3-astra"],
              },
              { ...window, id: "room", usedPercent: 10, modelIds: ["showcase"] },
            ],
          },
        });
      const astraChain = [
        { driver: replay, model: "gpt-6.3-astra", seatGroup: "personal" },
        { driver: replay, model: "showcase", seatGroup: "personal" },
      ];
      // Out of quota on Astra: no move to the entry with room; the send stays
      // on Astra and pauses there instead of falling back.
      expect(
        send({
          current: astra,
          requested: astra,
          modelChain: astraChain,
          providers: [astraSeat(100)],
        }),
      ).toBeNull();
      // Control: a working Astra seat (room) runs as before, also unmoved.
      expect(
        send({
          current: astra,
          requested: astra,
          modelChain: astraChain,
          providers: [astraSeat(40)],
        }),
      ).toBeNull();
    });

    it("leaves quota routing to the external recovery owner", () => {
      expect(
        send({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            continueLimitedThreadsDownModelChain: true,
            providerRecoveryOwner: "external",
            providerInstances: { [current.instanceId]: { driver: replay, seatGroup: "personal" } },
          },
        }),
      ).toBeNull();
    });

    it("keeps today's send with the setting off, an explicit other pick, or readings that cannot tell", () => {
      expect(
        send({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: { [current.instanceId]: { driver: replay, seatGroup: "personal" } },
          },
        }),
      ).toBeNull();
      expect(send({ requested: { instanceId: current.instanceId, model: "other" } })).toBeNull();
      expect(send({ providers: [seat(null)] })).toBeNull();
      expect(send({ providers: [seat(40)] })).toBeNull();
    });
  });

  describe("a pinned pick a cross-brand route left full", () => {
    const claudeAgent = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");
    const pinned = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-medium" };
    const routed = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-sol" };
    const claudeSeat = (usedPercent: number | null) =>
      provider({
        instanceId: pinned.instanceId,
        driver: claudeAgent,
        models: [pinned.model].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
        ...(usedPercent === null
          ? {}
          : {
              usageLimits: {
                checkedAt: "2026-09-03T11:55:00.000Z",
                windows: [{ ...window, usedPercent }],
              },
            }),
      });
    const codexSeat = provider({
      instanceId: routed.instanceId,
      driver: codex,
      models: [routed.model].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [{ ...window, usedPercent: 10 }],
      },
    });
    const route = (overrides: Partial<Parameters<typeof pinnedFullModelPickRoute>[0]> = {}) =>
      pinnedFullModelPickRoute({
        pick: pinned,
        current: routed,
        fullModelPick: pinned,
        routedSelection: routed,
        providers: [claudeSeat(100), codexSeat],
        now,
        ...overrides,
      });

    it("holds on the pinned seat while it reads full, on repeated dispatch too", () => {
      expect(route()).toEqual({ _tag: "hold", pinned });
      expect(route()).toEqual({ _tag: "hold", pinned });
      expect(route({ current: pinned })).toEqual({ _tag: "hold", pinned });
    });

    it("restores the pinned pick when its exact seat has room again", () => {
      expect(route({ providers: [claudeSeat(40), codexSeat] })).toEqual({
        _tag: "restore",
        pinned,
      });
      expect(route({ current: pinned, providers: [claudeSeat(40), codexSeat] })).toEqual({
        _tag: "restore",
        pinned,
      });
      expect(route({ providers: [claudeSeat(null), codexSeat] })).toEqual({
        _tag: "restore",
        pinned,
      });
      expect(
        route({
          providers: [claudeSeat(40), codexSeat],
          limited: [
            {
              instanceId: pinned.instanceId,
              model: pinned.model,
              resetAt: "2026-09-03T18:00:00.000Z",
            },
          ],
        }),
      ).toEqual({ _tag: "hold", pinned });
    });

    it("leaves a normal fallback turn alone", () => {
      expect(route({ pick: undefined })).toBeNull();
      expect(route({ pick: routed })).toBeNull();
      expect(route({ fullModelPick: undefined })).toBeNull();
      const codexPinned = { instanceId: routed.instanceId, model: "gpt-5.4" };
      expect(
        route({
          pick: codexPinned,
          fullModelPick: codexPinned,
          routedSelection: routed,
          providers: [claudeSeat(100), codexSeat],
        }),
      ).toBeNull();
      expect(route({ providers: [codexSeat] })).toBeNull();
      expect(route({ providers: [claudeSeat(100)] })).toBeNull();
    });
  });

  describe("the user's model list, with Gemini on Antigravity last", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const claudeAgent = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");
    const modelChain = [
      { driver: claudeAgent, model: "claude-opus", seatGroup: "personal" },
      { driver: antigravity, model: "claude-opus", seatGroup: "personal" },
      { driver: codex, model: "gpt-sol", seatGroup: "personal" },
      { driver: antigravity, model: "gemini-neon", seatGroup: "personal" },
    ];
    const seat = (
      instanceId: string,
      driver: ProviderDriverKind,
      usedPercent: number | null,
      models: ReadonlyArray<string>,
    ) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        driver,
        models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
        ...(usedPercent === null
          ? {}
          : {
              usageLimits: {
                checkedAt: "2026-09-03T11:55:00.000Z",
                windows: [{ ...window, usedPercent }],
              },
            }),
      });
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      continueLimitedThreadsDownModelChain: true,
      providerInstances: {
        claudeAgent: { driver: claudeAgent, seatGroup: "personal" },
        "seat-b": { driver: claudeAgent, seatGroup: "personal" },
        "claude-work": { driver: claudeAgent, seatGroup: "work" },
        antigravity: { driver: antigravity, seatGroup: "personal" },
        codex: { driver: codex, seatGroup: "personal" },
      },
    };
    const agyFull = seat("antigravity", antigravity, 100, ["claude-opus", "gemini-neon"]);
    const onGemini = { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-neon" };

    it("moves a send on the last, full entry up to the first entry with room", () => {
      expect(
        limitedSendSelection({
          current: onGemini,
          requested: undefined,
          modelChain,
          providers: [
            agyFull,
            seat("claudeAgent", claudeAgent, 100, ["claude-opus"]),
            seat("seat-b", claudeAgent, 30, ["claude-opus"]),
            seat("claude-work", claudeAgent, 0, ["claude-opus"]),
            seat("codex", codex, 10, ["gpt-sol"]),
          ],
          now,
          settings,
          projectId: null,
        }),
      ).toEqual({ instanceId: ProviderInstanceId.make("seat-b"), model: "claude-opus" });
    });

    it("never sends back to a model the thread hit its limit on whose readings went stale", () => {
      // Full on Claude, moved to Gemini, now full there too; Claude's readings are old.
      const staleClaude = {
        ...seat("claudeAgent", claudeAgent, 10, ["claude-opus"]),
        usageLimits: {
          checkedAt: "2026-09-03T10:00:00.000Z",
          windows: [{ ...window, usedPercent: 10 }],
        },
      };
      const send = (providers: ReadonlyArray<ServerProvider>) =>
        limitedSendSelection({
          current: onGemini,
          requested: undefined,
          modelChain,
          providers,
          now,
          settings,
          projectId: null,
          limited: [
            {
              instanceId: "claudeAgent",
              model: "claude-opus",
              resetAt: "2026-09-03T18:00:00.000Z",
            },
          ],
        });
      expect(send([agyFull, staleClaude])).toBeNull();
      expect(send([agyFull, staleClaude, seat("codex", codex, 40, ["gpt-sol"])])).toEqual({
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-sol",
      });
    });

    const start = (providers: ReadonlyArray<ServerProvider>, chain = modelChain) =>
      importedSessionStartSelection({
        own: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" },
        modelChain: chain,
        providers,
        now,
        settings,
        projectId: null,
      });

    it("starts an imported session on the first entry with room, skipping full ones", () => {
      expect(
        start([
          agyFull,
          seat("claudeAgent", claudeAgent, 100, ["claude-opus"]),
          seat("seat-b", claudeAgent, 30, ["claude-opus"]),
          seat("codex", codex, 10, ["gpt-sol"]),
        ]),
      ).toEqual({ instanceId: ProviderInstanceId.make("seat-b"), model: "claude-opus" });
      expect(
        start([
          agyFull,
          seat("claudeAgent", claudeAgent, 100, ["claude-opus"]),
          seat("codex", codex, 10, ["gpt-sol"]),
        ]),
      ).toEqual({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-sol" });
    });

    it("starts an imported session on a seat that cannot tell only when none shows room", () => {
      expect(
        start([
          agyFull,
          seat("claudeAgent", claudeAgent, null, ["claude-opus"]),
          seat("codex", codex, 100, ["gpt-sol"]),
        ]),
      ).toEqual({ instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" });
    });

    it("starts an imported session on its own seat when the list decides nothing", () => {
      const own = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" };
      expect(start([agyFull], [])).toEqual(own);
      expect(
        start([
          agyFull,
          seat("claudeAgent", claudeAgent, 100, ["claude-opus"]),
          seat("codex", codex, 100, ["gpt-sol"]),
        ]),
      ).toEqual(own);
    });
  });

  describe("new thread model chain", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const claudeAgent = ProviderDriverKind.make("claudeAgent");
    const seat = (
      instanceId: string,
      driver: ProviderDriverKind,
      usedPercent: number | null,
      models: ReadonlyArray<string>,
    ) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        driver,
        models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
        ...(usedPercent === null
          ? {}
          : {
              usageLimits: {
                checkedAt: "2026-09-03T11:55:00.000Z",
                windows: [{ ...window, usedPercent }],
              },
            }),
      });
    const chain = [
      { driver: antigravity, model: "gemini-neon", seatGroup: "personal" },
      { driver: antigravity, model: "claude-opus", seatGroup: "personal" },
      { driver: claudeAgent, model: "claude-opus", seatGroup: "personal" },
    ];
    const settings = (groups: Record<string, string>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: Object.fromEntries(
        Object.entries(groups).map(([instanceId, seatGroup]) => [
          instanceId,
          {
            driver: instanceId.startsWith("agy") ? antigravity : claudeAgent,
            enabled: true,
            seatGroup,
          },
        ]),
      ),
    });
    const start = (
      providers: ReadonlyArray<ServerProvider>,
      groups: Record<string, string> | undefined,
      modelChain: ReadonlyArray<ModelChainEntry> = chain,
    ) =>
      resolveNewThreadModelSelection({
        defaultSelection: { instanceId: ProviderInstanceId.make("agy-a"), model: "gemini-neon" },
        modelChain,
        providers,
        ...(groups === undefined ? {} : { settings: settings(groups) }),
        now,
      }).selection;
    const personal = {
      "agy-a": "personal",
      "agy-b": "personal",
      "claude-a": "personal",
      "claude-b": "personal",
      "claude-work": "work",
    };

    it("starts on the same model on another seat of the default's group first", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, 100, ["gemini-neon", "claude-opus"]),
            seat("agy-b", antigravity, 20, ["gemini-neon", "claude-opus"]),
          ],
          personal,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("agy-b"), model: "gemini-neon" });
    });

    it("skips full entries and crosses providers to the seat with the most room", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, 100, ["gemini-neon", "claude-opus"]),
            seat("claude-a", claudeAgent, 90, ["claude-opus"]),
            seat("claude-b", claudeAgent, 30, ["claude-opus"]),
            seat("claude-work", claudeAgent, 0, ["claude-opus"]),
          ],
          personal,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("claude-b"), model: "claude-opus" });
    });

    it("never starts on a seat that cannot run, whatever its readings say", () => {
      // Antigravity refusing a disabled account (status error, unavailable) while
      // its quota reads still show room.
      const refused = {
        status: "error" as const,
        availability: "unavailable" as const,
        unavailableReason: "Antigravity access is disabled for this account.",
      };
      expect(
        start(
          [
            { ...seat("agy-a", antigravity, 10, ["gemini-neon", "claude-opus"]), ...refused },
            { ...seat("agy-b", antigravity, 10, ["gemini-neon", "claude-opus"]), status: "error" },
            seat("claude-a", claudeAgent, 100, ["claude-opus"]),
            seat("claude-b", claudeAgent, 95, ["claude-opus"]),
          ],
          personal,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("claude-b"), model: "claude-opus" });
    });

    it("keeps the default when every seat of its group is full", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, 100, ["gemini-neon", "claude-opus"]),
            seat("claude-a", claudeAgent, 100, ["claude-opus"]),
            seat("claude-work", claudeAgent, 0, ["claude-opus"]),
          ],
          personal,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("agy-a"), model: "gemini-neon" });
    });
    it("takes a later entry whose readings show room before a seat whose readings are stale", () => {
      const stale = seat("agy-b", antigravity, 20, ["gemini-neon", "claude-opus"]);
      expect(
        start(
          [
            seat("agy-a", antigravity, 100, ["gemini-neon", "claude-opus"]),
            {
              ...stale,
              usageLimits: { ...stale.usageLimits!, checkedAt: "2026-09-03T11:00:00.000Z" },
            },
            seat("claude-a", claudeAgent, 50, ["claude-opus"]),
          ],
          personal,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("claude-a"), model: "claude-opus" });
    });

    it("takes a seat whose readings cannot tell once no seat shows room", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, 100, ["gemini-neon", "claude-opus"]),
            seat("claude-a", claudeAgent, null, ["claude-opus"]),
            seat("claude-b", claudeAgent, 100, ["claude-opus"]),
          ],
          personal,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("claude-a"), model: "claude-opus" });
    });

    it("starts the first entry on the seat of its group with the most room", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, 60, ["gemini-neon"]),
            seat("agy-b", antigravity, 10, ["gemini-neon"]),
          ],
          personal,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("agy-b"), model: "gemini-neon" });
    });

    it("starts the first entry on a seat added to its group after the list was saved", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, 100, ["gemini-neon"]),
            seat("agy-new", antigravity, 0, ["gemini-neon"]),
          ],
          { ...personal, "agy-new": "personal" },
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("agy-new"), model: "gemini-neon" });
    });

    it("starts the first entry on a seat whose readings show room before one that cannot tell", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, null, ["gemini-neon"]),
            seat("agy-b", antigravity, 20, ["gemini-neon"]),
          ],
          personal,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("agy-b"), model: "gemini-neon" });
    });

    it("keeps a first entry pinned to its seat there while that seat has room", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, 60, ["gemini-neon"]),
            seat("agy-b", antigravity, 10, ["gemini-neon"]),
          ],
          personal,
          [
            {
              driver: antigravity,
              model: "gemini-neon",
              instanceId: ProviderInstanceId.make("agy-a"),
            },
          ],
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("agy-a"), model: "gemini-neon" });
    });

    it("stays on the default without settings, where no seat's group is known", () => {
      expect(
        start(
          [
            seat("agy-a", antigravity, 100, ["gemini-neon", "claude-opus"]),
            seat("agy-b", antigravity, 20, ["gemini-neon", "claude-opus"]),
          ],
          undefined,
        ),
      ).toEqual({ instanceId: ProviderInstanceId.make("agy-a"), model: "gemini-neon" });
    });
  });

  describe("pace", () => {
    it("shows consumed quota and elapsed pace when used display is selected", () => {
      expect(usageLimitDisplayPercent(80, false)).toBe(80);
      expect(usageLimitDisplayPercent(80, true)).toBe(20);
      expect(usageLimitDisplayPercent(40, true)).toBe(60);
      expect(usageLimitDisplayPercent(100, true)).toBe(0);
      expect(usageLimitDisplayPercent(0, true)).toBe(100);
    });
    it("places the clock three fifths through a five-hour window with two hours left", () => {
      expect(elapsedShare(window, now)).toBeCloseTo(0.6);
      expect(paceRemainingPercent(window, now)).toBe(40);
      expect(paceOf(window, now)).toBe("under");
      expect(paceOf({ ...window, usedPercent: 62 }, now)).toBe("on");
      expect(paceOf({ ...window, usedPercent: 80 }, now)).toBe("ahead");
    });
  });

  describe("pools", () => {
    const checkedAt = "2026-09-03T11:00:00.000Z";
    const weekly = {
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      windowDurationMins: 7 * 24 * 60,
      resetsAt: "2026-09-06T12:00:00.000Z",
    } as const;
    const claude = ProviderDriverKind.make("claudeAgent");
    const source = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "hub",
      checkedAt,
    };
    const laptop = { entry: { target: { label: "Laptop" } } };

    it("merges one account reported natively on two environments and by a hub into one entry", () => {
      const native = provider({
        driver: claude,
        instanceId: ProviderInstanceId.make("claude"),
        displayName: "Claude",
        auth: { status: "authenticated", email: "Same@example.com" },
        usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
      });
      const input = new Map([
        [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: {
              providers: [
                {
                  ...native,
                  displayName: "Work",
                  usageLimits: {
                    checkedAt: "2026-09-03T11:30:00.000Z",
                    windows: [{ ...window, usedPercent: 55 }],
                  },
                },
              ],
              usageLimitSources: [
                {
                  ...source,
                  accounts: [
                    {
                      id: "claude-same@example.com.json",
                      driver: claude,
                      email: "same@example.com",
                      plan: "Claude Subscription",
                      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({
        key: "env-a:claude",
        displayName: "Work",
        namedBy: { environmentId: "env-b", instanceId: "claude" },
        sourceLabel: null,
        redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
        environments: [
          { environmentId: "env-a", label: "Laptop" },
          { environmentId: "env-b", label: "Desktop" },
        ],
      });
      expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(55);
    });

    it("merges OpenCode Go limits from machines with the same API key", () => {
      const go = provider({
        driver: ProviderDriverKind.make("opencode"),
        instanceId: ProviderInstanceId.make("opencode"),
        auth: { status: "authenticated" },
        usageLimits: {
          checkedAt,
          credentialFingerprint: "shared-go-key",
          windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
        },
      });
      const input = new Map([
        [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [go] } }],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: {
              providers: [
                {
                  ...go,
                  usageLimits: {
                    ...go.usageLimits!,
                    checkedAt: "2026-09-03T11:30:00.000Z",
                    windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                  },
                },
              ],
            },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.environments).toEqual([
        { environmentId: "env-a", label: "Laptop" },
        { environmentId: "env-b", label: "Desktop" },
      ]);
      expect(collectLimitPools(accounts, now)[0]?.windows[0]?.members).toHaveLength(1);
      expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);

      const differentKey = {
        ...go,
        usageLimits: { ...go.usageLimits!, credentialFingerprint: "other-go-key" },
      };
      input.set(EnvironmentId.make("env-b"), {
        entry: { target: { label: "Desktop" } },
        serverConfig: { providers: [differentKey] },
      });
      expect(collectLimitAccounts(input)).toHaveLength(2);

      input.set(EnvironmentId.make("env-a"), {
        ...laptop,
        serverConfig: {
          providers: [{ ...go, auth: { status: "authenticated", email: "same@example.com" } }],
        },
      });
      input.set(EnvironmentId.make("env-b"), {
        entry: { target: { label: "Desktop" } },
        serverConfig: {
          providers: [
            { ...differentKey, auth: { status: "authenticated", email: "SAME@example.com" } },
          ],
        },
      });
      expect(collectLimitAccounts(input)).toHaveLength(1);
    });

    it("takes windows from a fresher hub read but credits and redeem from the native instance", () => {
      const native = provider({
        driver: claude,
        instanceId: ProviderInstanceId.make("claude"),
        auth: { status: "authenticated", email: "same@example.com" },
        usageLimits: {
          checkedAt,
          windows: [{ ...window, usedPercent: 40 }],
          resetCredits: { availableCount: 2 },
        },
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [native],
              usageLimitSources: [
                {
                  ...source,
                  accounts: [
                    {
                      id: "claude-same@example.com.json",
                      driver: claude,
                      email: "same@example.com",
                      usageLimits: {
                        checkedAt: "2026-09-03T11:30:00.000Z",
                        windows: [{ ...window, usedPercent: 55 }],
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]);
      const [account] = collectLimitAccounts(input);
      expect(account?.limits.windows[0]?.usedPercent).toBe(55);
      expect(account?.limits.resetCredits?.availableCount).toBe(2);
      expect(account?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });
      expect(account?.environments).toEqual([{ environmentId: "env-a", label: "Laptop" }]);
    });

    it("redeems on the environment whose snapshot supplied the credits on show", () => {
      const stale = provider({
        auth: { status: "authenticated", email: "same@example.com" },
        usageLimits: {
          checkedAt,
          windows: [window],
          resetCredits: { availableCount: 0 },
        },
      });
      const fresh = {
        ...stale,
        usageLimits: {
          checkedAt: "2026-09-03T11:30:00.000Z",
          windows: [window],
          resetCredits: { availableCount: 2 },
        },
      };
      const input = new Map([
        [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [stale] } }],
        [
          EnvironmentId.make("env-b"),
          { entry: { target: { label: "Desktop" } }, serverConfig: { providers: [fresh] } },
        ],
      ]);
      const [account] = collectLimitAccounts(input);
      expect(account?.limits.resetCredits?.availableCount).toBe(2);
      expect(account?.redeem).toEqual({ environmentId: "env-b", input: { instanceId: "codex" } });
    });

    it("keeps one email in two workspaces apart while merging each workspace's duplicates", () => {
      const login = (instanceId: string, workspaceId: string, usedPercent: number) =>
        provider({
          instanceId: ProviderInstanceId.make(instanceId),
          auth: { status: "authenticated", email: "same@example.com", workspaceId },
          usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
        });
      const hubAccount = (id: string, workspaceId?: string) => ({
        id,
        driver: ProviderDriverKind.make("codex"),
        email: "same@example.com",
        ...(workspaceId ? { workspaceId } : {}),
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
              usageLimitSources: [
                { ...source, accounts: [hubAccount("plus.json", "ws-plus"), hubAccount("x.json")] },
              ],
            },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [login("personal", "ws-plus", 26)] },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts.map((account) => account.key)).toEqual([
        "env-a:business",
        "env-a:personal",
        "env-a:hub:x.json",
      ]);
      expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
      const withoutEmail = (id: string, workspaceId: string) => {
        const { email: _email, ...account } = hubAccount(id, workspaceId);
        return account;
      };
      const sameFile = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [],
              usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-1")] }],
            },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            ...laptop,
            serverConfig: {
              providers: [],
              usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-2")] }],
            },
          },
        ],
      ]);
      expect(collectLimitAccounts(sameFile).map((account) => account.key)).toEqual([
        "env-a:hub:a.json:ws-1",
        "env-b:hub:a.json:ws-2",
      ]);
      expect(accounts[1]?.environments.map((environment) => environment.label)).toEqual([
        "Laptop",
        "Desktop",
      ]);
    });

    it("joins a report without a workspace to the only workspace signed in with its email", () => {
      const native = provider({
        driver: claude,
        auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
        usageLimits: { checkedAt, windows: [window] },
      });
      const hubAccount = {
        id: "claude.json",
        driver: claude,
        email: "same@example.com",
        usageLimits: { checkedAt, windows: [window] },
      };
      const withOther = (other: ServerProvider) =>
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [native, other],
                usageLimitSources: [{ ...source, accounts: [hubAccount] }],
              },
            },
          ],
        ]);
      const unrelated = provider({ instanceId: ProviderInstanceId.make("codex-2") });
      expect(collectLimitAccounts(withOther(unrelated)).map((account) => account.key)).toEqual([
        "env-a:codex",
      ]);
      const unreadable = provider({
        ...native,
        instanceId: ProviderInstanceId.make("team"),
        auth: { ...native.auth, workspaceId: "org-b" },
        usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
      });
      expect(collectLimitAccounts(withOther(unreadable)).map((account) => account.key)).toEqual([
        "env-a:codex",
        "env-a:hub:claude.json",
      ]);
    });

    it.each([
      [
        "one remote hub under environment-local ids",
        "http://hub:8317",
        "laptop-hub",
        "http://hub:8317",
        1,
      ],
      ["two remote hubs under one id", "http://hub:8317", "hub", "http://hub-8317", 2],
      [
        "each machine's own localhost hub",
        "http://localhost:8317",
        "hub",
        "http://localhost:8317",
        2,
      ],
    ] as const)(
      "keeps email-less hub identity across environments: %s",
      (_, firstEndpoint, secondId, secondEndpoint, count) => {
        const seat = {
          id: "claude-team-seat.json",
          driver: claude,
          usageLimits: { checkedAt, windows: [window] },
        };
        const hubAt = (id: string, endpoint: string | undefined) => ({
          ...source,
          id: UsageLimitSourceId.make(id),
          ...(endpoint ? { origin: new URL(endpoint).origin, endpoint } : {}),
          accounts: [seat],
        });
        const input = new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: { providers: [], usageLimitSources: [hubAt("hub", firstEndpoint)] },
            },
          ],
          [
            EnvironmentId.make("env-b"),
            {
              entry: { target: { label: "Desktop" } },
              serverConfig: { providers: [], usageLimitSources: [hubAt(secondId, secondEndpoint)] },
            },
          ],
        ]);
        const accounts = collectLimitAccounts(input);
        expect(accounts).toHaveLength(count);
        expect(accounts[0]?.displayName).toBe("claude-team-seat");
      },
    );

    it.each([
      ["an anonymous remote quota source once", "http://100.64.0.1:8320/quota", ["Gateway"]],
      [
        "a loopback quota source with identical accounts once",
        "http://localhost:8320/quota",
        ["Gateway"],
      ],
    ] as const)("shows %s", (_, endpoint, labels) => {
      // state:svc.host=same-host,other-host
      const quota = (at: string) => ({
        ...source,
        kind: "http" as const,
        label: "Gateway",
        endpoint,
        checkedAt: at,
        accounts: [],
        quotaAccounts: [{ id: "a", label: at, windows: [window] }],
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          { ...laptop, serverConfig: { providers: [], usageLimitSources: [quota(checkedAt)] } },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [quota("2026-09-03T11:30:00.000Z")] },
          },
        ],
      ]);
      const sources = collectHttpQuotaSources(input);
      expect(sources.map((quotaSource) => quotaSource.label)).toEqual(labels);
      expect(sources.at(-1)?.quotaAccounts?.[0]?.label).toBe("2026-09-03T11:30:00.000Z");
    });

    it("merges distinct loopback seats and drops empty quota windows", () => {
      const staySeated = (
        at: string,
        quotaAccounts: readonly {
          readonly id: string;
          readonly label: string;
          readonly windows: readonly {
            readonly id: string;
            readonly kind: "session" | "weekly";
            readonly label: string;
            readonly usedPercent: number;
            readonly windowDurationMins?: number;
            readonly resetsAt?: string;
          }[];
        }[],
      ) => ({
        ...source,
        id: UsageLimitSourceId.make("stay-seated"),
        kind: "http" as const,
        label: "Stay Seated seats",
        endpoint: "http://127.0.0.1:8121/api/usage/quota",
        checkedAt: at,
        accounts: [],
        quotaAccounts,
      });
      const emptyWindow = { ...window, id: "fable", label: "Fable", usedPercent: Number.NaN };
      const input = new Map([
        [
          EnvironmentId.make("host-a"),
          {
            entry: { target: { label: "Host A" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                staySeated("2026-09-03T11:00:00.000Z", [
                  { id: "acct-a", label: "Account A", windows: [window] },
                ]),
              ],
            },
          },
        ],
        [
          EnvironmentId.make("host-b"),
          {
            entry: { target: { label: "Host B" } },
            serverConfig: {
              providers: [],
              usageLimitSources: [
                staySeated("2026-09-03T11:30:00.000Z", [
                  { id: "acct-a", label: "Account A", windows: [window] },
                  { id: "auto", label: "Auto seat", windows: [window, emptyWindow] },
                  { id: "blank-only", label: "Blank", windows: [emptyWindow] },
                ]),
              ],
            },
          },
        ],
      ]);
      const sources = collectHttpQuotaSources(input);
      expect(sources).toHaveLength(1);
      expect(sources[0]?.label).toBe("Stay Seated seats");
      expect(sources[0]?.quotaAccounts?.map((account) => account.id)).toEqual(["acct-a", "auto"]);
      expect(sources[0]?.quotaAccounts?.[1]?.windows.map((entry) => entry.id)).toEqual([window.id]);
    });

    it("names a failed account of a hub shared by two environments once", () => {
      const hub = {
        ...source,
        endpoint: "http://100.64.0.1:8317",
        accounts: [
          {
            id: "acct",
            driver: claude,
            email: "failed@example.com",
            usageLimits: {
              checkedAt,
              windows: [],
              unavailable: { reason: "probeFailed" as const },
            },
          },
        ],
      };
      const failed = unshownFailedHubAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            { ...laptop, serverConfig: { providers: [], usageLimitSources: [hub] } },
          ],
          [
            EnvironmentId.make("env-b"),
            {
              entry: { target: { label: "Desktop" } },
              serverConfig: { providers: [], usageLimitSources: [structuredClone(hub)] },
            },
          ],
        ]),
      );
      expect([...failed.values()]).toEqual(["failed@example.com"]);
    });

    it("pools Codex windows by kind, whichever slot reported them", () => {
      const codexAccount = (id: string, slots: readonly string[]) => ({
        id,
        driver: ProviderDriverKind.make("codex"),
        usageLimits: {
          checkedAt,
          windows: slots.map((slot) => ({ ...weekly, id: slot, usedPercent: 50 })),
        },
      });
      const pooled = (accounts: ReturnType<typeof codexAccount>[]) =>
        collectLimitPools(
          collectLimitAccounts(
            new Map([
              [
                EnvironmentId.make("env-a"),
                {
                  ...laptop,
                  serverConfig: { providers: [], usageLimitSources: [{ ...source, accounts }] },
                },
              ],
            ]),
          ),
          now,
        )[0]?.windows ?? [];
      for (const order of [
        [codexAccount("business", ["primary"]), codexAccount("plus", ["secondary"])],
        [codexAccount("plus", ["secondary"]), codexAccount("business", ["primary"])],
      ]) {
        const windows = pooled(order);
        expect(windows.map((window) => window.id)).toEqual(["weekly"]);
        expect(windows[0]?.members).toHaveLength(2);
      }
      expect(
        pooled([codexAccount("a", ["secondary"]), codexAccount("b", ["primary", "secondary"])]).map(
          (window) => window.id,
        ),
      ).toEqual(["weekly", "weekly:secondary"]);
    });

    it("keeps Codex monthly subscription usage separate from individual credit caps", () => {
      const monthly = {
        id: "primary",
        kind: "monthly",
        label: "Monthly",
        usedPercent: 20,
        windowDurationMins: 30 * 24 * 60,
      } as const;
      const individual = {
        id: "individual",
        kind: "monthly",
        label: "Monthly credit limit",
        usedPercent: 100,
      } as const;
      const account = (id: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
        key: id,
        driver: ProviderDriverKind.make("codex"),
        displayName: id,
        email: undefined,
        plan: undefined,
        accentColor: undefined,
        environments: [],
        sourceLabel: null,
        redeem: null,
        limits: { checkedAt, windows },
      });

      for (const accounts of [
        [account("a", [monthly]), account("b", [individual])],
        [account("a", [individual]), account("b", [monthly])],
        [account("a", [monthly, individual]), account("b", [individual])],
        [account("a", [individual, monthly]), account("b", [monthly])],
      ]) {
        const [pool] = collectLimitPools(accounts, now);
        const rows = new Map(pool?.windows.map((row) => [row.id, row]));
        expect(rows.size).toBe(2);
        const subscription = rows.get("monthly");
        const credits = rows.get("monthly:individual");
        expect(subscription).toMatchObject({ label: "Monthly", remainingPercent: 80 });
        expect(credits).toMatchObject({ label: "Monthly credit limit", remainingPercent: 0 });
        expect(subscription?.members.every((member) => member.window.id === "primary")).toBe(true);
        expect(credits?.members.every((member) => member.window.id === "individual")).toBe(true);
      }
    });

    it("weights pooled Codex quota and resets by each account's plan capacity", () => {
      const [pool] = collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: {
                  providers: [],
                  usageLimitSources: [
                    {
                      ...source,
                      accounts: [
                        ["pro", "ChatGPT Pro 200 Subscription", 100],
                        ["plus", "ChatGPT Plus Subscription", 0],
                      ].map(([id, plan, usedPercent]) => ({
                        id: String(id),
                        email: `${id}@example.com`,
                        driver: ProviderDriverKind.make("codex"),
                        plan: String(plan),
                        usageLimits: {
                          checkedAt,
                          windows: [
                            { ...weekly, id: "secondary", usedPercent: Number(usedPercent) },
                          ],
                        },
                      })),
                    },
                  ],
                },
              },
            ],
          ]),
        ),
        now,
      );
      const [pooledWeekly] = pool?.windows ?? [];
      // Pro 20x holds 20 of the pool's 21 capacity parts.
      expect(pooledWeekly?.remainingPercent).toBe(5);
      expect(
        pooledWeekly?.resets.map(({ member, restoresPercent }) => [
          member.account.email,
          restoresPercent,
        ]),
      ).toContainEqual(["pro@example.com", 95]);
    });

    it("weights pooled Claude sessions by the plan label the server reports", () => {
      const [pool] = collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: {
                  providers: [
                    ["ultra", "Claude Ultra Subscription", 100],
                    ["pro", "Claude Pro Subscription", 0],
                  ].map(([id, label, usedPercent]) =>
                    provider({
                      driver: claude,
                      instanceId: ProviderInstanceId.make(String(id)),
                      auth: {
                        status: "authenticated",
                        email: `${id}@example.com`,
                        label: String(label),
                      },
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...window, usedPercent: Number(usedPercent) }],
                      },
                    }),
                  ),
                },
              },
            ],
          ]),
        ),
        now,
      );
      // Ultra 20x holds 20 of the pool's 21 capacity parts.
      expect(pool?.windows[0]?.remainingPercent).toBe(5);
    });

    it("pools windows by id across accounts and orders resets by when they land", () => {
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [],
              usageLimitSources: [
                {
                  ...source,
                  accounts: [
                    {
                      id: "a",
                      driver: claude,
                      usageLimits: {
                        checkedAt,
                        windows: [
                          { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
                          { ...weekly, usedPercent: 20 },
                        ],
                      },
                    },
                    {
                      id: "b",
                      driver: claude,
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...window, usedPercent: 40 }],
                      },
                    },
                    {
                      id: "c",
                      driver: ProviderDriverKind.make("codex"),
                      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
                    },
                    {
                      id: "unsupported",
                      driver: claude,
                      usageLimits: {
                        checkedAt,
                        windows: [],
                        unavailable: { reason: "unsupported" as const },
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]);
      const pools = collectLimitPools(collectLimitAccounts(input), now);
      expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
        ["claudeAgent", 2],
        ["codex", 1],
      ]);
      const [session, week] = pools[0]!.windows;
      const untimed = collectLimitPools(
        collectLimitAccounts(input).map((account) =>
          account.key === "env-a:hub:b"
            ? {
                ...account,
                limits: {
                  ...account.limits,
                  windows: account.limits.windows.map((w) => ({ ...w, resetsAt: undefined })),
                },
              }
            : account,
        ),
        now,
      );
      expect(untimed[0]?.windows[0]?.pace).toBe("on");
      expect(session).toMatchObject({
        id: "five_hour",
        remainingPercent: 40,
        usedPercent: 60,
        pace: "under",
        paceRemainingPercent: 30,
      });
      expect(
        session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
      ).toEqual([
        ["env-a:hub:a", 40],
        ["env-a:hub:b", 20],
      ]);
      expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80, members: [{}] });
      // Codex reports `primary` for both its five-hour and (on Go) monthly window.
      const mixed = collectLimitPools(
        [
          ...collectLimitAccounts(input),
          {
            key: "go",
            driver: claude,
            displayName: "Go",
            email: undefined,
            plan: undefined,
            accentColor: undefined,
            environments: [],
            sourceLabel: null,
            redeem: null,
            limits: {
              checkedAt,
              windows: [
                {
                  id: "five_hour",
                  kind: "monthly",
                  label: "Monthly",
                  usedPercent: 82,
                  windowDurationMins: 30 * 24 * 60,
                  resetsAt: "2026-09-14T12:00:00.000Z",
                },
              ],
            },
          },
        ],
        now,
      );
      expect(mixed[0]?.windows.map((window) => [window.kind, window.members.length])).toEqual([
        ["session", 2],
        ["weekly", 1],
        ["monthly", 1],
      ]);
      expect(session?.members.map((member) => member.account.key)).toEqual([
        "env-a:hub:a",
        "env-a:hub:b",
      ]);
      expect(pools[0]?.accounts.map((account) => account.key)).toEqual([
        "env-a:hub:a",
        "env-a:hub:b",
      ]);

      // Changing reset order must preserve the rounded percentages for the same readings.
      for (const { readings, used, left } of [
        { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
        { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
      ]) {
        const resetTimes = readings.map((_, index) => `2026-09-03T1${3 + index}:00:00.000Z`);
        for (const order of [resetTimes, [...resetTimes].reverse()]) {
          const [pooled] = collectLimitPools(
            readings.map((usedPercent, index) => ({
              key: `pooled-${index}`,
              driver: claude,
              displayName: `Pooled ${index}`,
              email: undefined,
              plan: undefined,
              accentColor: undefined,
              environments: [],
              sourceLabel: null,
              redeem: null,
              limits: { checkedAt, windows: [{ ...window, usedPercent, resetsAt: order[index] }] },
            })),
            now,
          );
          expect(pooled?.windows[0]).toMatchObject({ usedPercent: used, remainingPercent: left });
        }
      }
    });
  });

  describe("pooled account columns", () => {
    const weekly = {
      ...window,
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      windowDurationMins: 7 * 24 * 60,
    } as const;
    const account = (key: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
      key,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: key,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [],
      sourceLabel: "Hub",
      redeem: null,
      limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
    });

    // regression: #20349 sessions stay visible while the weekly quota is exhausted
    it.each([
      ["claudeAgent", "13:00", 40, "14:00", 100],
      ["claudeAgent", "15:00", 100, "15:00", 100],
      ["codex", "15:00", 40, "14:00", 60],
    ] as const)(
      "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
      (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
        const at = (time: string) => `2026-09-03T${time}:00.000Z`;
        const a = {
          ...account("a", [
            {
              ...window,
              id: driver === "codex" ? "primary" : window.id,
              usedPercent,
              resetsAt: at(sessionReset),
            },
            {
              ...weekly,
              id: driver === "codex" ? "secondary" : weekly.id,
              usedPercent: 100,
              resetsAt: at("14:00"),
            },
          ]),
          driver: ProviderDriverKind.make(driver),
        };
        const [session] = collectLimitPools([a], now)[0]!.windows;
        expect.soft(session?.remainingPercent).toBe(0);
        expect(session?.resets[0]).toMatchObject({
          at: Date.parse(at(usableAt)),
          restoresPercent,
        });
      },
    );

    it("excludes weekly-blocked sessions from the pool without changing snapshots or model allowances", () => {
      const blocked = account("blocked", [
        window,
        { ...weekly, usedPercent: 100 },
        { ...weekly, id: "seven_day_fable", usedPercent: 20 },
      ]);
      const accounts = [
        blocked,
        account("available", [
          { ...window, usedPercent: 20 },
          { ...weekly, usedPercent: 99 },
          { ...weekly, id: "seven_day_fable", usedPercent: 40 },
        ]),
        { ...blocked, key: "cursor", driver: ProviderDriverKind.make("cursor") },
      ];
      const snapshot = structuredClone(accounts);
      const [claude, cursor] = collectLimitPools(accounts, now);
      expect.soft(claude?.windows.map((row) => row.remainingPercent)).toEqual([40, 1, 70]);
      expect.soft(cursor?.windows.map((row) => row.remainingPercent)).toEqual([60, 0, 80]);
      expect(accounts).toEqual(snapshot);
    });

    it.each([false, true])("groups Antigravity model families (unnamed: %s)", (unnamed) => {
      const firstId = unnamed ? "alpha" : "zeta";
      const firstLabel = unnamed ? "Antigravity" : "Gemini Models";
      const secondId = "beta";
      const secondLabel = unnamed ? "Antigravity" : "Claude and GPT models";
      const antigravity = ProviderDriverKind.make("antigravity");
      const interleaved = [
        {
          id: `${firstId}-weekly`,
          kind: "weekly" as const,
          label: unnamed ? "Antigravity weekly" : "Weekly",
          usedPercent: 55,
          windowDurationMins: 10_080,
        },
        {
          id: `${secondId}-5h`,
          kind: "session" as const,
          label: `${secondLabel} · 5-hour`,
          usedPercent: 10,
          windowDurationMins: 300,
        },
        {
          id: `${firstId}-5h`,
          kind: "session" as const,
          label: `${firstLabel} · 5-hour`,
          usedPercent: 80,
          windowDurationMins: 300,
        },
        {
          id: `${secondId}-weekly`,
          kind: "weekly" as const,
          label: unnamed ? "Antigravity weekly" : "Claude and GPT weekly",
          usedPercent: 25,
          windowDurationMins: 10_080,
        },
      ];
      const [pool] = collectLimitPools(
        [
          {
            key: "antigravity:a@example.com",
            driver: antigravity,
            displayName: "Antigravity",
            email: "a@example.com",
            plan: undefined,
            accentColor: undefined,
            environments: [{ environmentId: EnvironmentId.make("env-a"), label: "Laptop" }],
            sourceLabel: null,
            redeem: null,
            limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
          },
        ],
        now,
      );
      expect(pool?.windows.map((row) => row.id)).toEqual([
        `${firstId}-5h`,
        `${firstId}-weekly`,
        `${secondId}-5h`,
        `${secondId}-weekly`,
      ]);

      const agyInstance = provider({
        driver: antigravity,
        instanceId: ProviderInstanceId.make("antigravity"),
        usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
      });
      const report = collectProviderUsageLimits(agyInstance.instanceId, [agyInstance], [], now);
      expect(report?.accounts[0]?.limits.windows.map((row) => row.id)).toEqual([
        `${firstId}-5h`,
        `${firstId}-weekly`,
        `${secondId}-5h`,
        `${secondId}-weekly`,
      ]);
    });
  });

  describe("/usage-limits", () => {
    const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
    const selected = provider({
      usageLimits: limits,
      auth: { status: "authenticated", email: "same@example.com" },
    });
    const sources = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        origin: "http://hub:8317",
        checkedAt: limits.checkedAt,
        accounts: [
          {
            id: "duplicate",
            driver: selected.driver,
            email: "SAME@example.com",
            usageLimits: limits,
          },
          { id: "oss", driver: selected.driver, plan: "Codex OSS", usageLimits: limits },
          { id: "other-provider", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
        ],
      },
    ];

    it("uses hub credit balances and redemption targets in the composer, including native duplicates", () => {
      const hubs = sources.map((source) => ({
        ...source,
        accounts: source.accounts.map((account) => ({
          ...account,
          usageLimits: {
            ...account.usageLimits,
            resetCredits: { availableCount: 2, nextCreditId: `${account.id}-credit` },
          },
        })),
      }));
      const report = collectProviderUsageLimits(selected.instanceId, [selected], hubs, now);
      expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
      expect(report?.accounts[0]?.resetCreditInput).toEqual({
        sourceId: "hub",
        accountId: "duplicate",
        creditId: "duplicate-credit",
      });
      expect(
        report?.accounts.find((account) => account.id === "hub:oss")?.resetCreditInput,
      ).toEqual({
        sourceId: "hub",
        accountId: "oss",
        creditId: "oss-credit",
      });
    });

    it("keeps unidentified custom instances separate, filtering by driver", () => {
      const report = collectProviderUsageLimits(
        selected.instanceId,
        [
          selected,
          provider({
            instanceId: ProviderInstanceId.make("codex-work"),
            displayName: "Work",
            usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
          }),
          provider({
            driver: ProviderDriverKind.make("claude"),
            instanceId: ProviderInstanceId.make("claude"),
            usageLimits: limits,
          }),
        ],
        sources,
        now,
      );
      expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
      expect(report?.accounts.map((account) => account.id)).toEqual([
        "codex",
        "codex-work",
        "hub:oss",
      ]);
      expect(report?.accounts[0]).toMatchObject({
        instanceId: selected.instanceId,
        email: selected.auth.email,
      });
      expect(report?.accounts[1]).toMatchObject({
        displayName: "Work",
        limits: { resetCredits: { availableCount: 2 } },
      });
      expect(report?.accounts[2]).toMatchObject({
        label: "Accounts · oss",
        sourceLabel: "CLI Proxy",
        plan: "Codex OSS",
      });
      expect(report?.notices).toEqual([]);
    });

    it("supports a source-only provider and keeps duplicates when the native probe failed", () => {
      expect(
        collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
          (account) => account.id,
        ),
      ).toEqual(["hub:duplicate", "hub:oss"]);
      const failed = provider({
        usageLimits: { ...limits, unavailable: { reason: "probeFailed" } },
      });
      expect(
        collectProviderUsageLimits(selected.instanceId, [failed], sources, now)?.accounts.map(
          (account) => account.id,
        ),
      ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
      expect(collectProviderUsageLimits(selected.instanceId, [provider({})], [], now)).toBeNull();
      expect(
        collectProviderUsageLimits(
          selected.instanceId,
          [provider({ enabled: false, usageLimits: limits })],
          [],
          now,
        ),
      ).toBeNull();
    });

    it("advertises global and workspace commands only for providers present in Limits", () => {
      const withWorkspace = provider({
        workspaceSnapshots: [
          { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
        ],
      });
      const [supported] = withUsageLimitsCommands([withWorkspace], sources);
      expect(supported?.slashCommands.map((command) => command.name)).toEqual(["usage-limits"]);
      expect(
        supported?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name),
      ).toEqual(["usage-limits"]);
      expect(withUsageLimitsCommands([withWorkspace], [])[0]?.slashCommands).toEqual([]);
      const ownCommand = provider({
        slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
      });
      expect(withUsageLimitsCommands([ownCommand], [])[0]?.slashCommands).toEqual([
        { name: "usage-limits", description: "Provider's own" },
      ]);
      const unreadable = { ...sources[0]!, accounts: [], error: "token expired" };
      expect(
        withUsageLimitsCommands([withWorkspace], [unreadable])[0]?.slashCommands.map(
          (command) => command.name,
        ),
      ).toEqual(["usage-limits"]);
      expect(
        withUsageLimitsCommands([selected], [])[0]?.slashCommands.map((command) => command.name),
      ).toEqual(["usage-limits"]);
      const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
      const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
      const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled], []);
      expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
        ["usage-limits"],
        ["usage-limits"],
        [],
        [],
      ]);
      expect(mixed[2]).toBe(unrelated);
      expect(mixed[3]).toBe(disabled);
    });
  });

  describe("sameUsageLimitCommandCoverage", () => {
    const codexAccount = {
      id: "a",
      driver: ProviderDriverKind.make("codex"),
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [] },
    };
    const base = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Accounts",
      checkedAt: "2026-09-03T11:00:00.000Z",
    };
    it("ignores quota movement but not the drivers offered the command", () => {
      const withCodex = [{ ...base, accounts: [codexAccount] }];
      const withCodexLater = [
        {
          ...base,
          accounts: [
            {
              ...codexAccount,
              usageLimits: { ...codexAccount.usageLimits, checkedAt: "2026-09-03T12:00:00.000Z" },
            },
          ],
        },
      ];
      expect(sameUsageLimitCommandCoverage(withCodex, withCodexLater)).toBe(true);
      expect(sameUsageLimitCommandCoverage(withCodex, [{ ...base, accounts: [] }])).toBe(false);
    });
  });

  describe("isUsageLimitFailureText", () => {
    it.each([
      [
        "You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 12th, 2026 3:42 PM.",
        true,
      ],
      ["Claude AI usage limit reached|1765400400", true],
      ["5-hour limit reached \u2219 resets 3pm", true],
      ["You've hit your session limit \u00b7 resets 3pm", true],
      ["Rate limit exceeded, retry after 20s", true],
      ["The output did not match the schema.", false],
      ["Codex CLI exited with code 1.", false],
    ])("%j is a usage limit: %s", (text, expected) => {
      expect(isUsageLimitFailureText(text)).toBe(expected);
    });
  });

  describe("one model's usage state", () => {
    const antigravity = provider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        { slug: "gemini-neon", name: "Gemini", isCustom: false, capabilities: null },
        { slug: "claude-opus", name: "Claude", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [
          {
            ...window,
            id: "gemini-weekly",
            usedPercent: 100,
            resetsAt: "2026-09-07T00:34:00.000Z",
          },
          { ...window, id: "3p-weekly", usedPercent: 30, resetsAt: "2026-09-07T00:34:00.000Z" },
        ],
      },
    });

    it("names the reset of a full model, and room for a model of another bucket", () => {
      expect(modelUsageState(antigravity, "gemini-neon", now)).toEqual({
        state: "full",
        resetsAt: "2026-09-07T00:34:00.000Z",
      });
      expect(modelUsageState(antigravity, "claude-opus", now)).toEqual({ state: "room" });
    });

    it("reads a Claude model's room from its own bucket when no window names its models", () => {
      const live = {
        ...antigravity,
        models: [
          { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
          { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
        ],
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [
            { ...window, id: "3p-weekly", usedPercent: 78.5, resetsAt: "2026-09-08T16:26:41.000Z" },
            {
              ...window,
              id: "gemini-weekly",
              usedPercent: 100,
              resetsAt: "2026-09-07T00:34:56.000Z",
            },
          ],
        },
      };
      expect(
        modelUsageState({ ...live, availability: "unavailable" }, "claude-opus-5-5", now),
      ).toEqual({ state: "unknown" });
      expect(seatModelRoom(live, "claude-opus-5-5", now)).toEqual({
        _tag: "room",
        percentLeft: 21.5,
      });
      expect(modelUsageState(live, "gemini-4-neon", now)).toEqual({
        state: "full",
        resetsAt: "2026-09-07T00:34:56.000Z",
      });
    });

    it("says unknown for readings too old to tell, never full or room", () => {
      const stale = {
        ...antigravity,
        usageLimits: { ...antigravity.usageLimits!, checkedAt: "2026-09-03T10:00:00.000Z" },
      };
      expect(modelUsageState(stale, "gemini-neon", now)).toEqual({ state: "unknown" });
      expect(modelUsageState(provider({}), "gpt-sol", now)).toEqual({ state: "unknown" });
    });
  });

  it("applies the same pool, alias and freshness rules to picker badges and seat moves", () => {
    const seat = provider({
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini",
          aliases: ["default"],
          isCustom: false,
          capabilities: null,
        },
      ],
      usageLimits: {
        checkedAt: "2026-09-03T12:00:00.000Z",
        windows: [
          {
            ...window,
            id: "gemini-5h",
            usedPercent: 100,
            resetsAt: "2026-09-03T12:00:01.000Z",
          },
          { ...window, id: "3p-weekly", usedPercent: 100 },
        ],
      },
    });
    expect(usageReadingsShowFull(seat, "default", now)).toBe(true);
    expect(usageReadingsShowFull(seat, "default", now + 1000)).toBe(false);
    expect(usageReadingsShowFull(seat, "claude-opus-5-5", now + 1000)).toBe(true);
    expect(usageReadingsShowFull(seat, "claude-opus-5-5", now + 3600000)).toBe(false);
  });

  it("keeps Gemini available when only the Antigravity third party week is full", () => {
    const checkedAt = "2026-12-14T12:14:46.616Z";
    const at = Date.parse(checkedAt);
    const windows = [
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini Models · 5-hour",
        usedPercent: 0,
        resetsAt: "2026-12-14T17:14:48.000Z",
        windowDurationMins: 300,
      },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini Models · Weekly",
        usedPercent: 0.05061626434326172,
        resetsAt: "2026-12-21T00:34:56.000Z",
        windowDurationMins: 10080,
      },
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude and GPT models · 5-hour",
        usedPercent: 0,
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude and GPT models · Weekly",
        usedPercent: 100,
        resetsAt: "2026-12-15T16:26:41.000Z",
        windowDurationMins: 10080,
      },
    ] as const;
    const seat = (includeThirdParty: boolean) =>
      provider({
        driver: ProviderDriverKind.make("antigravity"),
        usageLimits: {
          checkedAt,
          windows: includeThirdParty
            ? windows
            : windows.filter((entry) => !entry.id.startsWith("3p-")),
        },
      });
    expect(usageReadingsShowFull(seat(false), "gemini-4-neon", at)).toBe(false);
    expect(usageReadingsShowFull(seat(true), "gemini-4-neon", at)).toBe(false);
    expect(usageReadingsShowFull(seat(true), "claude-opus-5-5", at)).toBe(true);
    expect(usageReadingsShowFull(seat(false), "claude-opus-5-5", at)).toBe(false);
  });
});

describe("external usage links", () => {
  const managed = (auth: ServerProvider["auth"]) =>
    new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              provider({
                auth,
                usageLimits: {
                  checkedAt: "2026-09-03T11:00:00.000Z",
                  windows: [],
                  unavailable: { reason: "unsupported", message: "Ask your administrator." },
                  externalUsage: { label: "Quota", url: "https://example.com/quota" },
                },
              }),
            ],
          },
        },
      ],
    ]);

  it.each([
    ["authenticated", 1, 0],
    ["unknown", 1, 0],
    ["unauthenticated", 0, 1],
  ] as const)("shows a %s account's guidance exactly once", (status, links, notices) => {
    const presentations = managed({ status });
    expect(collectExternalUsageLinks(presentations)).toHaveLength(links);
    expect(collectLimitNotices(presentations)).toHaveLength(notices);
  });
});
