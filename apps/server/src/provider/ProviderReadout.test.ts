import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderReadout from "./ProviderReadout.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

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

it.effect("reports the home each instance really uses on this host beside the configured one", () =>
  Effect.gen(function* () {
    const readout = yield* ProviderReadout.ProviderReadout;
    const { providers } = yield* readout.read({});
    const byId = new Map(providers.map((entry) => [entry.instanceId, entry]));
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
                provider("cursor", "cursor"),
                provider("broken", "claudeAgent"),
              ]),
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
