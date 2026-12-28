import { assert, it } from "@effect/vitest";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderReadout from "./ProviderReadout.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

const provider = (instanceId: string, driver: string) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    status: "ready",
    auth: { status: "authenticated" },
  }) as unknown as ServerProvider;

const instance = (instanceId: string, homePath?: string) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    ...(homePath === undefined ? {} : { homePath }),
  }) as unknown as ProviderInstance;

const deniedMessage = "Antigravity access is disabled for this account.";
const appeal = { label: "Submit Appeal", url: "https://antigravity.google.com/appeal" } as const;
let antigravity = {
  ...provider("antigravity", "antigravity"),
  status: "error",
  message: deniedMessage,
  accessRecovery: appeal,
} as ServerProvider;

it.effect("reports the home each instance really uses on this host beside the configured one", () =>
  Effect.gen(function* () {
    const readout = yield* ProviderReadout.ProviderReadout;
    const first = yield* readout.read({});
    const { providers, drivers } = first;
    assert.deepStrictEqual(
      Object.fromEntries(
        drivers?.map(({ driver, credentialScope, acceptsHome, nativeSignIn }) => [
          driver,
          { credentialScope, acceptsHome, nativeSignIn },
        ]) ?? [],
      ),
      {
        codex: { credentialScope: "per-home", acceptsHome: true, nativeSignIn: "supported" },
        claudeAgent: { credentialScope: "per-home", acceptsHome: true, nativeSignIn: "supported" },
        cursor: { credentialScope: "per-instance", acceptsHome: false, nativeSignIn: "supported" },
        fx: { credentialScope: "shared", acceptsHome: false, nativeSignIn: "unsupported" },
        githubCopilot: {
          credentialScope: "unknown",
          acceptsHome: false,
          nativeSignIn: "unsupported",
        },
        opencode: { credentialScope: "shared", acceptsHome: false, nativeSignIn: "unsupported" },
        antigravity: {
          credentialScope: "per-instance",
          acceptsHome: false,
          nativeSignIn: "supported",
        },
        kiro: { credentialScope: "unknown", acceptsHome: false, nativeSignIn: "unsupported" },
        pi: { credentialScope: "shared", acceptsHome: false, nativeSignIn: "unsupported" },
        muse: { credentialScope: "unknown", acceptsHome: false, nativeSignIn: "unsupported" },
        acpRegistry: {
          credentialScope: "unknown",
          acceptsHome: false,
          nativeSignIn: "requires-enabled",
        },
      },
    );
    const byId = new Map(providers.map((entry) => [entry.instanceId, entry]));
    // An error carries its reason and the way back; a ready status carries no stale message.
    assert.strictEqual(byId.get(ProviderInstanceId.make("antigravity"))?.message, deniedMessage);
    assert.deepEqual(byId.get(ProviderInstanceId.make("antigravity"))?.accessRecovery, appeal);
    assert.isFalse("message" in (byId.get(ProviderInstanceId.make("cursor")) ?? {}));
    // A changed reason is a changed readout, so a watch prints it.
    antigravity = { ...antigravity, message: "Antigravity could not refresh its token." };
    const second = yield* readout.read({});
    assert.notStrictEqual(second.revision, first.revision);
    // No home in settings: the configured one is null, the resolved one is the default it uses.
    assert.strictEqual(byId.get(ProviderInstanceId.make("claudeAgent"))?.homePath, null);
    assert.strictEqual(
      byId.get(ProviderInstanceId.make("claudeAgent"))?.resolvedHomePath,
      "/srv/t3/.claude",
    );
    assert.strictEqual(
      byId.get(ProviderInstanceId.make("seat-alex"))?.resolvedHomePath,
      "/srv/t3/.claude-alex",
    );
    // A driver without a home of its own per instance.
    assert.strictEqual(byId.get(ProviderInstanceId.make("cursor"))?.resolvedHomePath, null);
    // An instance that did not start: unknown, so left out rather than reported as no home.
    assert.isFalse("resolvedHomePath" in (byId.get(ProviderInstanceId.make("broken")) ?? {}));
  }).pipe(
    Effect.provide(
      ProviderReadout.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                provider("claudeAgent", "claudeAgent"),
                provider("seat-alex", "claudeAgent"),
                { ...provider("cursor", "cursor"), message: "Checked." } as ServerProvider,
                provider("broken", "claudeAgent"),
              ]).pipe(Effect.map((providers) => [...providers, antigravity])),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: (instanceId) =>
                Effect.succeed(
                  {
                    claudeAgent: instance("claudeAgent", "/srv/t3/.claude"),
                    "seat-alex": instance("seat-alex", "/srv/t3/.claude-alex"),
                    cursor: instance("cursor"),
                  }[instanceId as string],
                ),
            }),
            ServerSettings.ServerSettingsService.layerTest({
              providerInstances: {
                "seat-alex": {
                  driver: "claudeAgent",
                  config: { homePath: "/srv/t3/.claude-alex" },
                },
              } as never,
            }),
          ),
        ),
      ),
    ),
  ),
);

it.effect("exports cached workspace and machine catalogs without provider credentials", () => {
  const cwd = "/fixture/workspace";
  const checkedAt = "1970-01-01T00:00:00.000Z";
  const codex = {
    ...provider("test-codex", "codex"),
    checkedAt,
    skills: [{ name: "machine", enabled: true, path: "/fixture/provider/home/skill" }],
    slashCommands: [{ name: "compact" }],
    workspaceSnapshots: [
      {
        cwd,
        checkedAt,
        slashCommands: [{ name: "resume", description: "Do not export this description" }],
        skills: [
          { name: "catch", enabled: true, path: "/fixture/workspace/catch" },
          {
            name: "internal",
            enabled: true,
            path: "/fixture/workspace/internal",
            userInvocable: false,
          },
        ],
      },
    ],
  } satisfies ServerProvider;
  const disabled = { ...codex, instanceId: ProviderInstanceId.make("disabled"), enabled: false };
  const scoped = {
    ...instance(codex.instanceId, "/fixture/provider/home"),
    snapshotForCwd: () => Effect.die("catalog export must not run a workspace scan"),
  };
  const notObserved = instance("not-observed");
  return Effect.gen(function* () {
    const readout = yield* ProviderReadout.ProviderReadout;
    const result = yield* readout.catalog({ cwd });
    assert.deepEqual(result.expectedInstances, [
      codex.instanceId,
      disabled.instanceId,
      notObserved.instanceId,
    ]);
    assert.deepEqual(result.catalogs[0], {
      instanceId: codex.instanceId,
      driver: codex.driver,
      enabled: true,
      availability: "available",
      state: "ready",
      scope: "workspace",
      cwd,
      checkedAt,
      skills: [
        { name: "catch", enabled: true, userInvocable: true },
        { name: "internal", enabled: true, userInvocable: false },
      ],
      slashCommands: ["resume"],
    });
    assert.strictEqual(result.catalogs[1]?.state, "unavailable");
    const pending = yield* readout.catalog({ cwd: "/fixture/uncached" });
    assert.strictEqual(pending.catalogs[0]?.state, "pending");
    assert.strictEqual(pending.catalogs[0]?.scope, "machine");
    assert.isNull(pending.catalogs[0]?.cwd);
    const machine = yield* readout.catalog({});
    assert.strictEqual(machine.catalogs[0]?.state, "ready");
    assert.deepEqual(machine.catalogs[0]?.skills, [
      { name: "machine", enabled: true, userInvocable: true },
    ]);
  }).pipe(
    Effect.provide(
      ProviderReadout.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codex, disabled]),
              streamChanges: Stream.never,
            }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed([scoped, notObserved]),
            }),
            ServerSettings.ServerSettingsService.layerTest({}),
          ),
        ),
      ),
    ),
  );
});

it.effect("refreshes only pending and stale workspace skill catalogs", () => {
  const cwd = "/fixture/workspace";
  const scanCwd = "/fixture/project";
  const current = "1970-01-01T00:00:00.000Z";
  const stale = "1969-12-31T23:54:59.000Z";
  const snapshot = { cwd, checkedAt: current, slashCommands: [], skills: [] };
  const pending = { ...snapshot, slashCommandsPending: true };
  const providers = [
    { ...provider("pending", "antigravity"), workspaceSnapshots: [pending] },
    { ...provider("stale", "opencode"), workspaceSnapshots: [{ ...snapshot, checkedAt: stale }] },
    { ...provider("current", "codex"), workspaceSnapshots: [{ ...snapshot, modelsPending: true }] },
    { ...provider("disabled", "codex"), enabled: false },
    { ...provider("unavailable", "codex"), availability: "unavailable" as const },
    provider("machine-only", "muse"),
  ].map((entry) => ({ ...entry, checkedAt: current, skills: [], slashCommands: [] }));
  const instances = providers.map((entry) => ({
    ...instance(entry.instanceId),
    enabled: entry.enabled,
    ...(entry.instanceId === "machine-only"
      ? {}
      : { snapshotForCwd: () => Effect.die("the registry owns workspace discovery") }),
  }));
  const requests: Array<
    Parameters<ProviderRegistry.ProviderRegistry["Service"]["refreshWorkspaceSnapshot"]>[0]
  > = [];
  return Effect.gen(function* () {
    const readout = yield* ProviderReadout.ProviderReadout;
    yield* readout.catalog({ cwd });
    assert.isEmpty(requests);
    const result = yield* readout.refreshCatalog({ cwd, scanCwd });
    assert.deepEqual(requests.map(({ instanceId }) => instanceId).toSorted(), ["pending", "stale"]);
    for (const request of requests) {
      assert.deepEqual(request, {
        instanceId: request.instanceId,
        cwd,
        scanCwd,
        catalogOnly: true,
      });
    }
    assert.strictEqual(result.catalogs[0]?.state, "pending");
    assert.strictEqual(result.catalogs[4]?.availability, "unavailable");
  }).pipe(
    Effect.provide(
      ProviderReadout.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
              streamChanges: Stream.never,
              refreshWorkspaceSnapshot: (input) =>
                Effect.sync(() => {
                  requests.push(input);
                  return providers;
                }),
            }),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed(instances),
            }),
            ServerSettings.ServerSettingsService.layerTest({}),
          ),
        ),
      ),
    ),
  );
});
