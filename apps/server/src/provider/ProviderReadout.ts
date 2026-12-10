// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest inside the pure readout mapping.
import * as NodeCrypto from "node:crypto";

import {
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
  type ProviderReadout as ProviderReadoutEntry,
  type ProvidersReadout,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

/** How long a read that names a seen revision waits for a change before it answers anyway. */
const CHANGE_WAIT = Duration.seconds(25);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The home an instance's settings name, which drivers that keep one read as `config.homePath`. */
const configuredHome = (
  instances: ProviderInstanceConfigMap | undefined,
  instanceId: ProviderInstanceId,
) => {
  if (instances === undefined) return {};
  const config: unknown = instances[instanceId]?.config;
  const home =
    typeof config === "object" && config !== null && "homePath" in config
      ? config.homePath
      : undefined;
  return { homePath: typeof home === "string" && home.trim().length > 0 ? home.trim() : null };
};

function providersReadout(
  providers: ReadonlyArray<ServerProvider>,
  instances: ProviderInstanceConfigMap | undefined,
  resolvedHomes: ReadonlyMap<string, string | null>,
): ProvidersReadout {
  const entries = providers.map((provider): ProviderReadoutEntry => ({
    instanceId: provider.instanceId,
    driver: provider.driver,
    enabled: provider.enabled,
    ...configuredHome(instances, provider.instanceId),
    ...(resolvedHomes.has(provider.instanceId)
      ? { resolvedHomePath: resolvedHomes.get(provider.instanceId) ?? null }
      : {}),
    status: provider.status,
    auth: {
      status: provider.auth.status,
      email: provider.auth.email ?? null,
      ...(provider.auth.email === undefined && provider.auth.emailUnavailable !== undefined
        ? { emailUnavailable: provider.auth.emailUnavailable }
        : {}),
    },
    usageLimits: provider.usageLimits ?? null,
  }));
  // A re-read that found the same limits changes only checkedAt, which is no change to report.
  const compared = entries.map(({ usageLimits, ...entry }) => {
    if (usageLimits === null) return entry;
    const { checkedAt: _checkedAt, ...limits } = usageLimits;
    return { ...entry, usageLimits: limits };
  });
  const revision = NodeCrypto.createHash("sha256")
    .update(encodeJson(compared))
    .digest("hex")
    .slice(0, 16);
  return { revision, providers: entries };
}

export class ProviderReadout extends Context.Service<
  ProviderReadout,
  {
    /**
     * The current readout, or with `after` the first one whose revision differs from it. A wait
     * that sees no change answers with the current readout after `CHANGE_WAIT`, so a caller can
     * ask again without the request outliving proxies.
     */
    readonly read: (input: { readonly after?: string }) => Effect.Effect<ProvidersReadout>;
  }
>()("t3/provider/ProviderReadout") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  // Unreadable settings leave `homePath` out, which reads as unknown rather than the default home.
  const instances = settings.getSettings.pipe(
    Effect.map((current): ProviderInstanceConfigMap | undefined => current.providerInstances),
    Effect.tapError((error) =>
      Effect.logWarning("provider readout could not read instance homes", { error: error.message }),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const instanceRegistry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  // Only an instance that started knows its home; one that did not is left out as unknown.
  const resolvedHomes = (providers: ReadonlyArray<ServerProvider>) =>
    Effect.forEach(providers, (provider) =>
      Effect.map(instanceRegistry.getInstance(provider.instanceId), (instance) =>
        instance === undefined
          ? undefined
          : ([provider.instanceId, instance.homePath ?? null] as const),
      ),
    ).pipe(
      Effect.map(
        (entries) =>
          new Map(entries.filter((entry): entry is NonNullable<typeof entry> => !!entry)),
      ),
    );
  const readout = (providers: ReadonlyArray<ServerProvider>) =>
    Effect.zipWith(instances, resolvedHomes(providers), (configs, homes) =>
      providersReadout(providers, configs, homes),
    );
  const current = Effect.flatMap(registry.getProviders, readout);

  const read = Effect.fn("ProviderReadout.read")(function* (input: { readonly after?: string }) {
    const now = yield* current;
    if (input.after === undefined || now.revision !== input.after) return now;
    // A change between the read above and the subscription is answered by the timeout's re-read.
    const changed = yield* registry.streamChanges.pipe(
      Stream.mapEffect(readout),
      Stream.filter((next) => next.revision !== input.after),
      Stream.runHead,
      Effect.timeoutOption(CHANGE_WAIT),
      Effect.map(Option.flatten),
    );
    return Option.isSome(changed) ? changed.value : yield* current;
  });

  return ProviderReadout.of({ read });
});

export const layer = Layer.effect(ProviderReadout, make);
